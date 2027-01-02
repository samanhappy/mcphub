jest.mock('openid-client', () => ({}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { SignJWT } from 'jose';
import {
  getSystemConfigDao,
  getUserDao,
  JsonFileDaoFactory,
  setDaoFactory,
} from '../../src/dao/DaoFactory.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import { handleMcpPostRequest, transports } from '../../src/services/sseService.js';
import {
  hasRegisteredInboundIdentityStrategies,
  INBOUND_IDENTITY_SSO_PREFIX,
} from '../../src/services/inboundIdentity.js';
import {
  initializeEeInboundConnectors,
  resolveOpenWebUIConnectorConfig,
  shutdownEeInboundConnectors,
} from '../../src/features/inboundConnectors/index.js';
import { clearSettingsCache } from '../../src/config/index.js';
import type { McpSettings } from '../../src/types/index.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));

const USER_JWT_SECRET = 'ee-openwebui-test-secret-key-32-bytes-long';
const SESSION_SECRET = 'ee-openwebui-session-secret-32-bytes-long';
const STATIC_BEARER_KEY = 'mcphub-static-test-key';

const signHs256 = async (
  payload: Record<string, unknown>,
  secret: string,
  expiresIn: string | number = '5m',
): Promise<string> =>
  new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(new TextEncoder().encode(secret));

const initializeBody = () => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'open-webui-test', version: '0.14.0' },
  },
});

describe('EE Open WebUI inbound identity connector', () => {
  let directory: string;
  let app: express.Express;
  const originalEnv = {
    path: process.env.MCPHUB_SETTING_PATH,
    useDb: process.env.USE_DB,
  };

  const writeSettings = async (): Promise<void> => {
    const settings: McpSettings = {
      mcpServers: {},
      users: [{ username: 'admin', password: 'pw', isAdmin: true }],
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
          enableBearerAuth: true,
        },
      },
    };
    fs.writeFileSync(path.join(directory, 'mcp_settings.json'), JSON.stringify(settings, null, 2));
    clearSettingsCache();
    await getSystemConfigDao().get();
  };

  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphubx-ee-inbound-'));
    process.env.MCPHUB_SETTING_PATH = path.join(directory, 'mcp_settings.json');
    process.env.USE_DB = 'false';
    setDaoFactory(new JsonFileDaoFactory());

    app = express();
    app.use(express.json());
    app.post('/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, (req, res) => {
      void handleMcpPostRequest(req, res);
    });
  });

  beforeEach(async () => {
    shutdownEeInboundConnectors();
    await writeSettings();
    for (const key of Object.keys(transports)) {
      delete transports[key];
    }
  });

  afterEach(() => {
    shutdownEeInboundConnectors();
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

  it('validates opt-in configuration and stays disabled on missing or unsafe settings', () => {
    expect(resolveOpenWebUIConnectorConfig({}).enabled).toBe(false);
    expect(
      resolveOpenWebUIConnectorConfig({ EE_OPENWEBUI_CONNECTOR_ENABLED: 'true' }).enabled,
    ).toBe(false);
    expect(
      resolveOpenWebUIConnectorConfig({
        EE_OPENWEBUI_CONNECTOR_ENABLED: 'true',
        EE_OPENWEBUI_BASE_URL: 'http://openwebui.internal:8080',
      }).enabled,
    ).toBe(false);
    expect(
      resolveOpenWebUIConnectorConfig({
        EE_OPENWEBUI_CONNECTOR_ENABLED: 'true',
        EE_OPENWEBUI_BASE_URL: 'http://openwebui.internal:8080',
        EE_OPENWEBUI_ALLOW_INTERNAL_HTTP: 'true',
      }).enabled,
    ).toBe(true);
    expect(
      resolveOpenWebUIConnectorConfig({
        EE_OPENWEBUI_CONNECTOR_ENABLED: 'true',
        EE_OPENWEBUI_USER_JWT_SECRET: USER_JWT_SECRET,
        EE_OPENWEBUI_USER_JWT_HEADER: 'Invalid Header:',
      }).enabled,
    ).toBe(false);
    expect(
      resolveOpenWebUIConnectorConfig({
        EE_OPENWEBUI_CONNECTOR_ENABLED: 'true',
        EE_OPENWEBUI_USER_JWT_SECRET: USER_JWT_SECRET,
        EE_OPENWEBUI_USERNAME_PREFIX: ' owui_',
      }).enabled,
    ).toBe(false);
  });

  it('authenticates two Open WebUI users via X-OpenWebUI-User-Jwt, isolates sessions, and rejects forged/expired tokens without fallback', async () => {
    initializeEeInboundConnectors({
      EE_OPENWEBUI_CONNECTOR_ENABLED: 'true',
      EE_OPENWEBUI_USER_JWT_SECRET: USER_JWT_SECRET,
      EE_OPENWEBUI_ISSUER: 'open-webui',
    });
    expect(hasRegisteredInboundIdentityStrategies()).toBe(true);

    const aliceJwt = await signHs256(
      {
        sub: 'owui-user-alice',
        email: 'alice@example.test',
        name: 'Alice Chen',
        role: 'user',
        iss: 'open-webui',
      },
      USER_JWT_SECRET,
    );
    const bobJwt = await signHs256(
      {
        sub: 'owui-user-bob',
        email: 'bob@example.test',
        name: 'Bob Wang',
        role: 'user',
        iss: 'open-webui',
      },
      USER_JWT_SECRET,
    );

    const aliceInit = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('X-OpenWebUI-User-Jwt', aliceJwt)
      .send(initializeBody());
    expect(aliceInit.status).toBe(200);
    const aliceSid = aliceInit.headers['mcp-session-id'];
    expect(typeof aliceSid).toBe('string');

    const bobInit = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('X-OpenWebUI-User-Jwt', bobJwt)
      .send(initializeBody());
    expect(bobInit.status).toBe(200);
    const bobSid = bobInit.headers['mcp-session-id'];
    expect(typeof bobSid).toBe('string');
    expect(bobSid).not.toBe(aliceSid);

    // Cross-user Mcp-Session-Id reuse is rejected with 403
    const hijack = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('X-OpenWebUI-User-Jwt', bobJwt)
      .set('Mcp-Session-Id', aliceSid)
      .send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(hijack.status).toBe(403);

    // Auto-provisioned users are non-admin and stored under forward-auth:ext:
    const allUsers = await getUserDao().findAll();
    const provisioned = allUsers.filter((u) => u.ssoUserId?.startsWith(INBOUND_IDENTITY_SSO_PREFIX));
    expect(provisioned).toHaveLength(2);
    expect(provisioned.every((u) => u.isAdmin === false && u.username.startsWith('owui_'))).toBe(
      true,
    );

    // Forged JWT fails closed (401) even when a valid static bearer key is also sent
    const forgedJwt = await signHs256(
      { sub: 'owui-user-alice', iss: 'open-webui' },
      'wrong-secret-key-000000000000000000000000',
    );
    const forgedRes = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${STATIC_BEARER_KEY}`)
      .set('X-OpenWebUI-User-Jwt', forgedJwt)
      .send(initializeBody());
    expect(forgedRes.status).toBe(401);

    // Expired JWT fails closed
    const expiredJwt = await signHs256(
      { sub: 'owui-user-alice', iss: 'open-webui' },
      USER_JWT_SECRET,
      Math.floor(Date.now() / 1000) - 120,
    );
    const expiredRes = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('X-OpenWebUI-User-Jwt', expiredJwt)
      .send(initializeBody());
    expect(expiredRes.status).toBe(401);

    // Unapproved (pending) or role-less user-info JWT is rejected without provisioning
    const pendingJwt = await signHs256(
      { sub: 'owui-user-pending', email: 'pending@example.test', role: 'pending', iss: 'open-webui' },
      USER_JWT_SECRET,
    );
    const pendingRes = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('X-OpenWebUI-User-Jwt', pendingJwt)
      .send(initializeBody());
    expect(pendingRes.status).toBe(401);

    const missingRoleJwt = await signHs256(
      { sub: 'owui-user-norole', email: 'norole@example.test', iss: 'open-webui' },
      USER_JWT_SECRET,
    );
    const missingRoleRes = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('X-OpenWebUI-User-Jwt', missingRoleJwt)
      .send(initializeBody());
    expect(missingRoleRes.status).toBe(401);

    // Plaintext X-OpenWebUI-User-* headers alone are never trusted
    const plaintextRes = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('X-OpenWebUI-User-Id', 'owui-user-alice')
      .set('X-OpenWebUI-User-Email', 'alice@example.test')
      .send(initializeBody());
    expect(plaintextRes.status).toBe(401);
  });

  it('supports online Open WebUI session introspection without interfering with static bearer keys', async () => {
    const mockFetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('http://127.0.0.1:3080/api/v1/auths/');
      expect(init?.redirect).toBe('error');
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
      if (auth?.includes(revokedSessionJwt)) {
        return new Response(JSON.stringify({ detail: 'Invalid token' }), { status: 401 });
      }
      if (auth?.includes(pendingSessionJwt)) {
        return new Response(
          JSON.stringify({
            id: 'owui-session-pending',
            email: 'pending.session@example.test',
            name: 'Pending User',
            role: 'pending',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'owui-session-uid-1',
          email: 'session.user@example.test',
          name: 'Session User',
          role: 'user',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const activeSessionJwt = await signHs256(
      { id: 'owui-session-uid-1', jti: 'jti-1', typ: 'session' },
      SESSION_SECRET,
    );
    const revokedSessionJwt = await signHs256(
      { id: 'owui-session-uid-2', jti: 'jti-2', typ: 'session' },
      SESSION_SECRET,
    );
    const pendingSessionJwt = await signHs256(
      { id: 'owui-session-pending', jti: 'jti-3', typ: 'session' },
      SESSION_SECRET,
    );

    initializeEeInboundConnectors(
      {
        EE_OPENWEBUI_CONNECTOR_ENABLED: 'true',
        EE_OPENWEBUI_BASE_URL: 'http://127.0.0.1:3080',
        EE_OPENWEBUI_SESSION_INTROSPECT_CACHE_MS: '10000',
      },
      mockFetch,
    );

    // Valid Open WebUI session token succeeds via introspection and hits cache on repeat call
    const first = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${activeSessionJwt}`)
      .send(initializeBody());
    expect(first.status).toBe(200);

    const second = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${activeSessionJwt}`)
      .send(initializeBody());
    expect(second.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Revoked session token is rejected (401)
    const revoked = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${revokedSessionJwt}`)
      .send(initializeBody());
    expect(revoked.status).toBe(401);

    // Unapproved (pending) Open WebUI account is rejected before caching or provisioning
    const pendingSession = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${pendingSessionJwt}`)
      .send(initializeBody());
    expect(pendingSession.status).toBe(401);
    const provisionedAfterPending = (await getUserDao().findAll()).filter((u) =>
      u.ssoUserId?.startsWith(INBOUND_IDENTITY_SSO_PREFIX),
    );
    expect(provisionedAfterPending).toHaveLength(1);

    // Existing MCPHub static bearer key is not claimed by Open WebUI connector and still works
    const staticKeyRes = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${STATIC_BEARER_KEY}`)
      .send(initializeBody());
    expect(staticKeyRes.status).toBe(200);

    // Shutdown cleanly unregisters strategy
    shutdownEeInboundConnectors();
    expect(hasRegisteredInboundIdentityStrategies()).toBe(false);
  });
});
