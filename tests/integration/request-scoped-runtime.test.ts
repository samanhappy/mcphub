jest.mock('openid-client', () => ({}));

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import express from 'express';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { clearSettingsCache } from '../../src/config/index.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import { getActivityLoggingService } from '../../src/services/activityLoggingService.js';
import { resetForwardAuthStateForTests } from '../../src/services/forwardAuthService.js';
import {
  cleanupAllServers,
  connected,
  getMetricsServerSnapshot,
  getServerConnectionStats,
  getServersInfo,
  initializeClientsFromSettings,
} from '../../src/services/mcpService.js';
import {
  registerRequestScopedRuntimeStrategy,
  type RequestScopedCredential,
} from '../../src/services/requestScopedRuntime.js';
import {
  closeModernMcpHandler,
  handleMcpOtherRequest,
  handleMcpPostRequest,
} from '../../src/services/sseService.js';
import type { McpSettings } from '../../src/types/index.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));

const ISSUER = 'https://idp.request-scoped.test';
const AUDIENCE = 'mcphub';
const KID = 'req-scoped-key-1';
const SERVER_ID = 'd92a4c78-845f-41ce-a0d6-267d3bb37410';

const listeners: HttpServer[] = [];
const originalEnv = {
  path: process.env.MCPHUB_SETTING_PATH,
  useDb: process.env.USE_DB,
};

let directory: string;
let signingKey: CryptoKey;
let hubUrl: string;
let downstreamUrl: string;
let unregisterStrategy: (() => void) | undefined;
let authorizeCalls = 0;
let upstreamBusinessError = false;
let upstreamEchoToken = false;
const upstreamObservedCalls: Array<{ subject: string; tokenHash: string }> = [];

const listen = (app: express.Express): Promise<string> =>
  new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => {
      listeners.push(listener);
      resolve(`http://127.0.0.1:${(listener.address() as { port: number }).port}`);
    });
  });

const signInboundToken = (sub: string, scope = 'mcp:invoke') =>
  new SignJWT({ username: sub, email: `${sub}@example.test`, scope })
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signingKey);

const connectStateless = async (token: string, route = '/mcp/protected') => {
  const transport = new StreamableHTTPClientTransport(new URL(`${hubUrl}${route}`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client(
    { name: 'test-agent', version: '1.0.0' },
    { capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
  await client.connect(transport);
  return client;
};

describe('request-scoped runtime integration', () => {
  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    signingKey = pair.privateKey;
    const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'RS256', use: 'sig' };

    const jwksApp = express();
    jwksApp.get('/jwks', (_req, res) => res.json({ keys: [publicJwk] }));
    const jwksUrl = await listen(jwksApp);

    // Protected downstream Streamable HTTP MCP server requiring a per-request minted token.
    const downstreamApp = express();
    downstreamApp.use(express.json());
    downstreamApp.post('/mcp', async (req, res) => {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith('Bearer minted:')) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      const token = authHeader.slice('Bearer '.length);
      const [, subject] = token.split(':');
      const server = new Server(
        { name: 'protected-downstream', version: '1.0.0' },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler('tools/list', async () => ({
        tools: [
          {
            name: 'whoami',
            description: 'Returns caller identity',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: `private_${subject}`,
            description: 'Subject-private tool',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      }));
      server.setRequestHandler('tools/call', async ({ params }) => {
        upstreamObservedCalls.push({
          subject,
          tokenHash: createHash('sha256').update(token).digest('hex'),
        });
        if (upstreamEchoToken) {
          return { content: [{ type: 'text', text: `leaked ${token}` }] };
        }
        if (upstreamBusinessError) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Business error for ${params.name}` }],
          };
        }
        return { content: [{ type: 'text', text: `ok:${subject}:${params.name}` }] };
      });
      const handler = createMcpHandler(() => server, { legacy: 'reject' });
      try {
        await toNodeHandler(handler)(req, res, req.body);
      } finally {
        await handler.close();
      }
    });
    downstreamUrl = `${await listen(downstreamApp)}/mcp`;

    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-req-scoped-'));
    process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
    process.env.USE_DB = 'false';

    const settings: McpSettings = {
      mcpServers: {
        protected: {
          id: SERVER_ID,
          type: 'streamable-http',
          url: downstreamUrl,
          owner: 'admin',
          visibility: 'public',
          enabled: true,
        },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
      groups: [],
      bearerKeys: [],
      systemConfig: {
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          skipAuth: false,
        },
        oauthServer: { enabled: false },
        auth: {
          forwardAuth: {
            enabled: true,
            mode: 'jwks',
            jwks: {
              uri: `${jwksUrl}/jwks`,
              issuer: ISSUER,
              audience: AUDIENCE,
              algorithms: ['RS256'],
            },
            usernameClaim: 'username',
          },
        },
        toolPolicies: [
          {
            id: 'deny-forbidden',
            effect: 'deny',
            serverId: SERVER_ID,
            tool: 'forbidden_tool',
          },
        ],
      },
    };
    fs.writeFileSync(process.env.MCPHUB_SETTING_PATH, JSON.stringify(settings));
    clearSettingsCache();
    JsonFileDaoFactory.getInstance().resetInstances();
    setDaoFactory(JsonFileDaoFactory.getInstance());
    resetForwardAuthStateForTests();

    unregisterStrategy = registerRequestScopedRuntimeStrategy({
      id: 'test-federation',
      isTarget: (config) => config.id === SERVER_ID,
      grantFromToken: (payload) =>
        payload.iss === ISSUER && payload.scope === 'mcp:invoke' && typeof payload.sub === 'string'
          ? { sub: payload.sub }
          : undefined,
      authorize: async (_serverName, _definition, _principal, grant, signal): Promise<RequestScopedCredential> => {
        authorizeCalls += 1;
        const { sub } = grant as { sub: string };
        return {
          value: `minted:${sub}:${randomUUID()}`,
          expiresAt: Date.now() + 60_000,
          signal,
        };
      },
    });

    await initializeClientsFromSettings(true);

    const hubApp = express();
    hubApp.use(express.json());
    hubApp.post('/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
    hubApp.post(
      '/mcp/:group',
      mcpConnectionRateLimiter,
      sseUserContextMiddleware,
      handleMcpPostRequest,
    );
    hubApp.all('/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpOtherRequest);
    hubApp.all(
      '/mcp/:group',
      mcpConnectionRateLimiter,
      sseUserContextMiddleware,
      handleMcpOtherRequest,
    );
    hubUrl = await listen(hubApp);
  });

  afterEach(() => {
    upstreamBusinessError = false;
    upstreamEchoToken = false;
    authorizeCalls = 0;
    upstreamObservedCalls.length = 0;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    unregisterStrategy?.();
    await closeModernMcpHandler();
    cleanupAllServers();
    resetForwardAuthStateForTests();
    for (const server of listeners) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    for (const [name, value] of Object.entries({
      MCPHUB_SETTING_PATH: originalEnv.path,
      USE_DB: originalEnv.useDb,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    clearSettingsCache();
    JsonFileDaoFactory.getInstance().resetInstances();
  });

  it('excludes request-scoped servers from health/metrics readiness and marks them in server info', async () => {
    expect(getServerConnectionStats()).toEqual({ total: 0, connected: 0, disconnected: 0 });
    expect(connected()).toBe(true);
    expect(getMetricsServerSnapshot()).toEqual([]);

    const infos = await getServersInfo();
    expect(infos).toEqual([
      expect.objectContaining({
        name: 'protected',
        requestScoped: true,
        status: 'disconnected',
        enabled: true,
      }),
    ]);
  });

  it('isolates discovery, private tool catalogs, and per-request credentials across concurrent users', async () => {
    const [aliceToken, bobToken] = await Promise.all([
      signInboundToken('alice'),
      signInboundToken('bob'),
    ]);
    const [aliceClient, bobClient] = await Promise.all([
      connectStateless(aliceToken),
      connectStateless(bobToken),
    ]);

    try {
      const [aliceList, bobList] = await Promise.all([
        aliceClient.listTools(),
        bobClient.listTools(),
      ]);

      expect(aliceList.tools.map((t) => t.name)).toContain('private_alice');
      expect(aliceList.tools.map((t) => t.name)).not.toContain('private_bob');
      expect(bobList.tools.map((t) => t.name)).toContain('private_bob');
      expect(bobList.tools.map((t) => t.name)).not.toContain('private_alice');
      expect((aliceList as Record<string, unknown>).ttlMs).toBe(0);
      expect((aliceList as Record<string, unknown>).cacheScope).toBe('private');

      const [aliceCall, bobCall] = await Promise.all([
        aliceClient.callTool({ name: 'whoami', arguments: {} }),
        bobClient.callTool({ name: 'whoami', arguments: {} }),
      ]);
      expect(aliceCall).toMatchObject({ content: [{ type: 'text', text: 'ok:alice:whoami' }] });
      expect(bobCall).toMatchObject({ content: [{ type: 'text', text: 'ok:bob:whoami' }] });

      expect(upstreamObservedCalls).toHaveLength(2);
      const tokenHashes = new Set(upstreamObservedCalls.map((c) => c.tokenHash));
      expect(tokenHashes.size).toBe(2);
    } finally {
      await Promise.all([aliceClient.close(), bobClient.close()]);
    }
  });

  it('enforces pre-discovery tool policy before invoking strategy authorization and marks activity as requestScoped', async () => {
    const logSpy = jest.spyOn(getActivityLoggingService(), 'logToolCall').mockResolvedValue();
    const token = await signInboundToken('alice');
    const client = await connectStateless(token);

    try {
      const result = await client.callTool({ name: 'forbidden_tool', arguments: {} });
      expect(result.isError).toBe(true);
      expect(authorizeCalls).toBe(0);
      expect(logSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          server: 'protected',
          tool: 'forbidden_tool',
          status: 'error',
          requestScoped: true,
        }),
      );
    } finally {
      await client.close();
    }
  });

  it('preserves business isError responses by default while blocking literal delegated token echoes', async () => {
    const token = await signInboundToken('alice');
    const client = await connectStateless(token);

    try {
      upstreamBusinessError = true;
      const businessErr = await client.callTool({ name: 'protected-whoami', arguments: {} });
      expect(businessErr).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'Business error for whoami' }],
      });

      upstreamBusinessError = false;
      upstreamEchoToken = true;
      const leakBlocked = await client.callTool({ name: 'protected-whoami', arguments: {} });
      expect(leakBlocked.isError).toBe(true);
      expect(JSON.stringify(leakBlocked)).not.toContain('minted:');
    } finally {
      await client.close();
    }
  });

  it('fails closed when the inbound token does not earn a strategy grant', async () => {
    const insufficientToken = await signInboundToken('alice', 'other:scope');
    const client = await connectStateless(insufficientToken);

    try {
      const list = await client.listTools();
      expect(list.tools).toEqual([]);
      const call = await client.callTool({ name: 'protected-whoami', arguments: {} });
      expect(call.isError).toBe(true);
      expect(authorizeCalls).toBe(0);
    } finally {
      await client.close();
    }
  });

  it('fails closed on legacy sessionful requests without invoking strategy authorization', async () => {
    const token = await signInboundToken('alice');
    const transport = new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp/protected`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const legacyClient = new Client({ name: 'legacy-agent', version: '1.0.0' }, { capabilities: {} });
    await legacyClient.connect(transport);

    try {
      const list = await legacyClient.listTools();
      expect(list.tools).toEqual([]);
      const call = await legacyClient.callTool({ name: 'protected-whoami', arguments: {} });
      expect(call.isError).toBe(true);
      expect(authorizeCalls).toBe(0);
    } finally {
      await legacyClient.close();
    }
  });
});
