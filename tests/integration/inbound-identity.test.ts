jest.mock('openid-client', () => ({}));
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  getSystemConfigDao,
  getUserDao,
  JsonFileDaoFactory,
  setDaoFactory,
} from '../../src/dao/DaoFactory.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import { handleMcpPostRequest, transports, validateBearerAuth } from '../../src/services/sseService.js';
import {
  INBOUND_IDENTITY_SSO_PREFIX,
  registerInboundIdentityStrategy,
  type InboundIdentityStrategy,
} from '../../src/services/inboundIdentity.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { clearSettingsCache } from '../../src/config/index.js';
import type { McpSettings } from '../../src/types/index.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));
jest.mock('../../src/utils/oauthBearer.js', () => {
  const actual = jest.requireActual('../../src/utils/oauthBearer.js');
  const token = 'oauth-token-local-user';
  const user = { username: 'local.user', password: '', isAdmin: false };
  return {
    ...actual,
    resolveOAuthUserFromToken: jest.fn(async (presented?: string) =>
      presented === token ? user : actual.resolveOAuthUserFromToken(presented),
    ),
    resolveOAuthUserFromHeaders: jest.fn(
      async (headers: Record<string, unknown>, config: unknown) =>
        headers.authorization === `Bearer ${token}`
          ? user
          : actual.resolveOAuthUserFromHeaders(headers, config),
    ),
  };
});

const ISSUER = 'https://gateway.example.test';
const STATIC_BEARER_KEY = 'valid-static-bearer-key';

let directory: string;
let app: express.Express;
const cleanups: Array<() => void> = [];
const originalEnv = {
  path: process.env.MCPHUB_SETTING_PATH,
  useDb: process.env.USE_DB,
};

const writeSettings = async (enableBearerAuth = true): Promise<void> => {
  const settings: McpSettings = {
    mcpServers: {},
    users: [
      {
        username: 'local.user',
        password: 'pw',
        isAdmin: false,
      },
    ],
    bearerKeys: [
      {
        id: 'key-1',
        name: 'static-key',
        token: STATIC_BEARER_KEY,
        enabled: true,
        accessType: 'all',
        kind: 'system',
      },
    ],
    systemConfig: {
      routing: {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth,
      },
    },
  };
  fs.writeFileSync(path.join(directory, 'mcp_settings.json'), JSON.stringify(settings, null, 2));
  clearSettingsCache();
  await getSystemConfigDao().get();
};

const makeGatewayStrategy = (
  id = 'test-gateway',
  overrides?: Partial<InboundIdentityStrategy>,
): InboundIdentityStrategy => ({
  id,
  matches: (req) => typeof req.headers['x-gateway-assertion'] === 'string',
  verify: async (req) => {
    const raw = String(req.headers['x-gateway-assertion'] ?? '');
    if (raw === 'invalid') {
      return { status: 'rejected', reason: 'invalid gateway assertion' };
    }
    const [subject, username] = raw.split(':');
    return {
      status: 'authenticated',
      identity: {
        issuer: ISSUER,
        subject,
        username,
        email: `${username}@example.test`,
        credentialFingerprint: `fp:${raw}`,
        actor: { type: 'oidc_client', id: 'gateway-client' },
      },
    };
  },
  ...overrides,
});

const initializeBody = (protocolVersion = '2025-03-26') => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'integration-test', version: '1.0.0' },
  },
});

describe('InboundIdentityStrategy MCP transport integration', () => {
  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-inbound-identity-'));
    process.env.MCPHUB_SETTING_PATH = path.join(directory, 'mcp_settings.json');
    process.env.USE_DB = 'false';
    setDaoFactory(new JsonFileDaoFactory());

    app = express();
    app.use(express.json());
    app.post('/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, (req, res) => {
      void handleMcpPostRequest(req, res);
    });
    app.post('/:user/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, (req, res) => {
      void handleMcpPostRequest(req, res);
    });
    app.post('/inspect-auth', mcpConnectionRateLimiter, sseUserContextMiddleware, async (req, res) => {
      const result = await validateBearerAuth(req, undefined, { stateless: true });
      if (!result.valid) {
        res.status(result.reason === 'forbidden' ? 403 : 401).json({ error: result.reason });
        return;
      }
      res.status(200).json({
        username: result.user?.username,
        authMethod: result.authMethod,
        actor: result.verifiedActor,
        credentialFingerprint: result.credentialFingerprint,
      });
    });
  });

  beforeEach(async () => {
    await writeSettings(true);
    for (const key of Object.keys(transports)) {
      delete transports[key];
    }
  });

  afterEach(() => {
    while (cleanups.length) {
      cleanups.pop()?.();
    }
    jest.restoreAllMocks();
  });

  afterAll(() => {
    if (originalEnv.path === undefined) delete process.env.MCPHUB_SETTING_PATH;
    else process.env.MCPHUB_SETTING_PATH = originalEnv.path;
    if (originalEnv.useDb === undefined) delete process.env.USE_DB;
    else process.env.USE_DB = originalEnv.useDb;
    clearSettingsCache();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('authenticates two distinct users via MCP transport, auto-provisions non-admin users, and isolates sessions', async () => {
    cleanups.push(registerInboundIdentityStrategy(makeGatewayStrategy()));

    const aliceInit = await request(app)
      .post('/mcp')
      .set('accept', 'application/json, text/event-stream')
      .set('x-gateway-assertion', 'sub-alice:gw_alice')
      .send(initializeBody());
    expect(aliceInit.status).toBe(200);
    const aliceSid = aliceInit.headers['mcp-session-id'];
    expect(typeof aliceSid).toBe('string');

    const bobInit = await request(app)
      .post('/mcp')
      .set('accept', 'application/json, text/event-stream')
      .set('x-gateway-assertion', 'sub-bob:gw_bob')
      .send(initializeBody());
    expect(bobInit.status).toBe(200);
    const bobSid = bobInit.headers['mcp-session-id'];
    expect(typeof bobSid).toBe('string');
    expect(bobSid).not.toBe(aliceSid);

    // Cross-user session reuse is rejected with 403
    const hijack = await request(app)
      .post('/mcp')
      .set('accept', 'application/json, text/event-stream')
      .set('x-gateway-assertion', 'sub-bob:gw_bob')
      .set('mcp-session-id', aliceSid)
      .send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(hijack.status).toBe(403);

    const userDao = getUserDao();
    const alice = await userDao.findByUsername('gw_alice');
    const bob = await userDao.findByUsername('gw_bob');
    expect(alice?.isAdmin).toBe(false);
    expect(bob?.isAdmin).toBe(false);
    expect(alice?.ssoUserId?.startsWith(INBOUND_IDENTITY_SSO_PREFIX)).toBe(true);
    expect(bob?.ssoUserId?.startsWith(INBOUND_IDENTITY_SSO_PREFIX)).toBe(true);
    expect(alice?.ssoUserId).not.toBe(bob?.ssoUserId);
  });

  it('enforces user-scoped MCP routes without letting OAuth pre-empt a claimed inbound request', async () => {
    cleanups.push(registerInboundIdentityStrategy(makeGatewayStrategy()));

    // Matching user succeeds even when an OAuth header for another user is also present
    const matching = await request(app)
      .post('/gw_alice/mcp')
      .set('accept', 'application/json, text/event-stream')
      .set('authorization', 'Bearer oauth-token-local-user')
      .set('x-gateway-assertion', 'sub-alice:gw_alice')
      .send(initializeBody());
    expect(matching.status).toBe(200);

    // Mismatched :user route is rejected with 403
    const mismatched = await request(app)
      .post('/local.user/mcp')
      .set('accept', 'application/json, text/event-stream')
      .set('authorization', 'Bearer oauth-token-local-user')
      .set('x-gateway-assertion', 'sub-alice:gw_alice')
      .send(initializeBody());
    expect(mismatched.status).toBe(403);
  });

  it('rejects failed or ambiguous inbound claims with 401 and never falls back to bearer keys or OAuth', async () => {
    cleanups.push(registerInboundIdentityStrategy(makeGatewayStrategy()));

    // Rejected assertion never falls back to valid static bearer key or OAuth token
    const rejectedWithKey = await request(app)
      .post('/inspect-auth')
      .set('authorization', `Bearer ${STATIC_BEARER_KEY}`)
      .set('x-gateway-assertion', 'invalid');
    expect(rejectedWithKey.status).toBe(401);

    const rejectedWithOAuth = await request(app)
      .post('/inspect-auth')
      .set('authorization', 'Bearer oauth-token-local-user')
      .set('x-gateway-assertion', 'invalid');
    expect(rejectedWithOAuth.status).toBe(401);

    // Ambiguous second matching strategy fails closed without fallback
    cleanups.push(registerInboundIdentityStrategy(makeGatewayStrategy('test-gateway-2')));
    const ambiguous = await request(app)
      .post('/inspect-auth')
      .set('authorization', `Bearer ${STATIC_BEARER_KEY}`)
      .set('x-gateway-assertion', 'sub-alice:gw_alice');
    expect(ambiguous.status).toBe(401);
  });

  it('establishes stateless clientStateScope from verified credentialFingerprint even when enableBearerAuth is false', async () => {
    await writeSettings(false);
    cleanups.push(registerInboundIdentityStrategy(makeGatewayStrategy()));

    let observedScope: string | undefined;
    const origRunWithRequestContext = RequestContextService.prototype.runWithRequestContext;
    jest
      .spyOn(RequestContextService.prototype, 'runWithRequestContext')
      .mockImplementation(function (this: RequestContextService, req, fn) {
        return origRunWithRequestContext.call(this, req, async () => {
          const result = await fn();
          observedScope = this.getRequestContext()?.clientStateScope;
          return result;
        });
      });

    const resp = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('MCP-Protocol-Version', '2026-07-28')
      .set('Mcp-Method', 'tools/list')
      .set('x-gateway-assertion', 'sub-stateless:gw_stateless')
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      });

    expect(resp.status).toBe(200);
    const expectedScope = createHash('sha256')
      .update(JSON.stringify(['fp:sub-stateless:gw_stateless', 'gw_stateless', '']))
      .digest('hex');
    expect(observedScope).toBe(expectedScope);
  });
});
