jest.mock('openid-client', () => ({}));

import { createHash, randomUUID } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import express from 'express';
import {
  createRemoteJWKSet,
  decodeJwt,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  SignJWT,
  type CryptoKey,
} from 'jose';
import { clearSettingsCache } from '../../src/config/index.js';
import { getServerDao, JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { EeFederationOrchestrator } from '../../src/features/identityFederation/orchestrator.js';
import { JsonEeFederationStore } from '../../src/features/identityFederation/store.js';
import {
  classifyEntraOboError,
  extractExpectedEntraScp,
  registerEntraOboStrategy,
} from '../../src/features/identityFederation/strategies/entraObo.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { getActivityLoggingService } from '../../src/services/activityLoggingService.js';
import { resetForwardAuthStateForTests } from '../../src/services/forwardAuthService.js';
import {
  cleanupAllServers,
  getServersInfo,
  initializeClientsFromSettings,
} from '../../src/services/mcpService.js';
import {
  closeModernMcpHandler,
  handleMcpOtherRequest,
  handleMcpPostRequest,
} from '../../src/services/sseService.js';
import type { McpSettings } from '../../src/types/index.js';
import logger from '../../src/utils/logger.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));

const tenantId = '11111111-2222-3333-4444-555555555555';
const hubAudience = 'api://mcphub-enterprise';
const hubClientId = 'mcphub-app-id';
const agentAppId = 'agent-app-id';
const targetAudience = 'api://protected-tools';
const inboundScope = 'MCP.Invoke';
const targetScopeUri = `${targetAudience}/Tools.Read`;
const targetShortScp = 'Tools.Read';
const targetId = 'e3bb8b82-a2ec-4efd-b8e4-67a6712e551e';
const adminKey = randomUUID();

const listeners: HttpServer[] = [];
const originalPath = process.env.MCPHUB_SETTING_PATH;
const originalUseDb = process.env.USE_DB;

let directory: string;
let signingKey: CryptoKey;
let issuer: string;
let hubUrl: string;
let orchestrator: EeFederationOrchestrator;
let store: JsonEeFederationStore;
let providerId: string;
let enabled = true;
let returnToolError = false;
let oboErrorResponse: { status: number; body: Record<string, unknown> } | undefined;
let swapDownstreamOid: string | undefined;
let swapDownstreamTid: string | undefined;
let pendingExchange: ((res: express.Response) => void) | undefined;
let exchangeCount = 0;
let lastAuthHeader: string | undefined;

const privateToolByOid = new Map<string, string>();
const forwardedTenantHeaders: string[] = [];
const calls: Array<{ oid: string; sub: string; tokenHash: string }> = [];

async function listen(app: express.Express): Promise<string> {
  return new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => {
      listeners.push(listener);
      resolve(`http://127.0.0.1:${(listener.address() as { port: number }).port}`);
    });
  });
}

function issueEntraToken(options: {
  username: string;
  oid: string;
  tid?: string;
  audience: string;
  azp: string;
  scp?: string;
  roles?: string[];
  ver?: string;
  expiry?: string;
  notBefore?: number;
}) {
  // Entra ID emits pairwise `sub` per application audience.
  const pairwiseSub = createHash('sha256')
    .update(`${options.oid}:${options.audience}`)
    .digest('base64url')
    .slice(0, 32);

  return new SignJWT({
    preferred_username: options.username,
    oid: options.oid,
    tid: options.tid ?? tenantId,
    azp: options.azp,
    ver: options.ver ?? '2.0',
    ...(options.scp !== undefined ? { scp: options.scp } : {}),
    ...(options.roles !== undefined ? { roles: options.roles } : {}),
    ...(options.notBefore !== undefined ? { nbf: options.notBefore } : {}),
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'entra-test-key', typ: 'JWT' })
    .setIssuer(issuer)
    .setSubject(pairwiseSub)
    .setAudience(options.audience)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(options.expiry ?? '5m')
    .sign(signingKey);
}

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  signingKey = privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: 'entra-test-key', alg: 'RS256' };

  const idp = express();
  idp.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
  idp.use(express.urlencoded({ extended: false }));
  idp.get(`/${tenantId}/discovery/v2.0/keys`, (_req, res) => res.json({ keys: [jwk] }));
  idp.post(`/${tenantId}/oauth2/v2.0/token`, async (req, res) => {
    exchangeCount++;
    lastAuthHeader = req.get('authorization');
    if (pendingExchange) {
      pendingExchange(res);
      return;
    }
    if (oboErrorResponse) {
      res.status(oboErrorResponse.status).json(oboErrorResponse.body);
      return;
    }
    try {
      if (
        req.body.grant_type !== 'urn:ietf:params:oauth:grant-type:jwt-bearer' ||
        req.body.requested_token_use !== 'on_behalf_of' ||
        req.body.scope !== targetScopeUri
      ) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }
      const { payload } = await jwtVerify(req.body.assertion, publicKey, {
        issuer,
        audience: hubAudience,
      });
      // Entra OBO commonly returns a fresh 1h token (longer than the inbound assertion).
      const downstreamToken = await issueEntraToken({
        username: String(payload.preferred_username),
        oid: swapDownstreamOid ?? String(payload.oid),
        tid: swapDownstreamTid ?? String(payload.tid),
        audience: targetAudience,
        azp: hubClientId,
        scp: targetShortScp,
        expiry: '1h',
      });
      res.json({
        access_token: downstreamToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: targetShortScp,
      });
    } catch {
      res.status(400).json({
        error: 'invalid_grant',
        error_codes: [50013],
        error_description: 'AADSTS50013: Assertion failed signature validation.',
      });
    }
  });

  const idpUrl = await listen(idp);
  issuer = `${idpUrl}/${tenantId}/v2.0`;
  const jwksUrl = new URL(`${idpUrl}/${tenantId}/discovery/v2.0/keys`);
  const tokenUrl = new URL(`${idpUrl}/${tenantId}/oauth2/v2.0/token`);
  const keys = createRemoteJWKSet(jwksUrl);

  const downstream = express();
  downstream.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
  downstream.use(express.json());
  downstream.post('/mcp', async (req, res) => {
    const tenant = req.get('x-tenant');
    if (tenant) forwardedTenantHeaders.push(tenant);
    let oid: string;
    try {
      const token = req.get('authorization')?.slice(7) || '';
      const { payload } = await jwtVerify(token, keys, {
        issuer,
        audience: targetAudience,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp'],
      });
      if (
        payload.ver !== '2.0' ||
        payload.tid !== tenantId ||
        typeof payload.oid !== 'string' ||
        payload.azp !== hubClientId ||
        payload.scp !== targetShortScp
      ) {
        throw new Error('Downstream Entra OBO policy rejected');
      }
      oid = payload.oid;
      const tokenHash = createHash('sha256').update(token).digest('hex');
      if (req.get('mcp-method') === 'tools/call') {
        calls.push({ oid, sub: payload.sub!, tokenHash });
      }
    } catch {
      res.sendStatus(401);
      return;
    }
    const server = new Server(
      { name: 'protected-tools', version: '1' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler('tools/list', async () => ({
      tools: [
        'identity',
        ...(privateToolByOid.has(oid) ? [privateToolByOid.get(oid)!] : []),
      ].map((name) => ({ name, inputSchema: { type: 'object' } })),
    }));
    server.setRequestHandler('tools/call', async () =>
      returnToolError
        ? { isError: true, content: [{ type: 'text', text: 'private upstream diagnostic' }] }
        : { content: [{ type: 'text', text: oid }] },
    );
    const handler = createMcpHandler(() => server, { legacy: 'reject' });
    try {
      await toNodeHandler(handler)(req, res, req.body);
    } finally {
      await handler.close();
    }
  });
  const downstreamUrl = await listen(downstream);

  directory = mkdtempSync(join(tmpdir(), 'mcphub-ee-entra-obo-'));
  process.env.MCPHUB_SETTING_PATH = join(directory, 'settings.json');
  process.env.USE_DB = 'false';

  const settings: McpSettings = {
    mcpServers: {
      protected: {
        id: targetId,
        type: 'streamable-http',
        url: `${downstreamUrl}/mcp`,
        owner: 'admin',
        visibility: 'public',
        passthroughHeaders: ['X-Tenant'],
      },
    },
    users: [{ username: 'admin', password: 'unused', isAdmin: true }],
    groups: [],
    bearerKeys: [
      {
        id: 'admin-key',
        name: 'admin-key',
        kind: 'user',
        owner: 'admin',
        tokenHash: createHash('sha256').update(adminKey).digest('hex'),
        enabled: true,
        accessType: 'all',
      },
    ],
    systemConfig: {
      oauthServer: { enabled: false },
      auth: {
        forwardAuth: {
          enabled: true,
          usernameClaim: 'preferred_username',
          jwks: { uri: jwksUrl.href, issuer, audience: hubAudience, algorithms: ['RS256'] },
        },
      },
    },
  };
  writeFileSync(process.env.MCPHUB_SETTING_PATH, JSON.stringify(settings));
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());

  store = new JsonEeFederationStore(join(directory, 'federation.json'), {
    allowLoopbackHttp: true,
  });
  const provider = await store.upsertProvider({
    name: 'entra-ref',
    protocol: 'entra_obo',
    enabled: true,
    issuer,
    jwksUri: jwksUrl.href,
    tokenEndpoint: tokenUrl.href,
    tenantId,
    clientId: hubClientId,
    clientAuthMethod: 'client_secret_post',
    clientSecretRef: 'env:MCPHUB_EE_FED_ENTRA_TEST_SECRET',
    hubAudience,
    allowedCallers: [agentAppId],
    inboundScopes: [inboundScope],
    allowedAlgorithms: ['RS256'],
  });
  providerId = provider.id;
  await store.upsertTarget({
    serverId: targetId,
    providerId,
    enabled: true,
    expectedUrl: `${downstreamUrl}/mcp`,
    targetAudience,
    targetScopes: [targetScopeUri],
    requireExactDownstreamScopes: true,
  });

  orchestrator = new EeFederationOrchestrator({
    store,
    enabled: () => enabled,
    env: { MCPHUB_EE_FED_ENTRA_TEST_SECRET: 'entra-fixture-secret' },
  });
  await orchestrator.reload();
  registerEntraOboStrategy(orchestrator);

  await initializeClientsFromSettings(true);

  const hub = express();
  hub.use(express.json());
  hub.post('/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
  hub.delete('/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpOtherRequest);
  hubUrl = await listen(hub);
});

afterAll(async () => {
  orchestrator?.shutdown();
  await closeModernMcpHandler();
  cleanupAllServers();
  for (const listener of listeners.reverse()) {
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
  if (directory) rmSync(directory, { recursive: true, force: true });
  if (originalPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = originalPath;
  if (originalUseDb === undefined) delete process.env.USE_DB;
  else process.env.USE_DB = originalUseDb;
  resetForwardAuthStateForTests();
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
});

async function withClient<T>(
  token: string,
  run: (client: Client) => Promise<T>,
  legacy = false,
): Promise<T> {
  const client = new Client(
    { name: 'agent', version: '1' },
    { versionNegotiation: { mode: legacy ? 'legacy' : 'auto' } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}`, 'x-tenant': 'caller-tenant' } },
  });
  try {
    await client.connect(transport);
    expect(client.getProtocolEra()).toBe(legacy ? 'legacy' : 'modern');
    return await run(client);
  } finally {
    try {
      if (legacy) await transport.terminateSession();
    } finally {
      await client.close();
    }
  }
}

const tool = { name: 'protected-identity', arguments: {} };

describe('Entra OBO helper utilities', () => {
  test('extractExpectedEntraScp normalizes scope URIs and detects .default', () => {
    expect(extractExpectedEntraScp(['api://app/Tools.Read', 'User.Read'])).toEqual([
      'Tools.Read',
      'User.Read',
    ]);
    expect(extractExpectedEntraScp(['https://graph.microsoft.com/.default'])).toBeNull();
  });

  test('classifyEntraOboError maps AADSTS codes to non-sensitive structured reasons', () => {
    expect(classifyEntraOboError({ error_codes: [65001] })).toBe('entra_consent_required');
    expect(classifyEntraOboError({ error_codes: [50076] })).toBe('entra_claims_challenge_required');
    expect(classifyEntraOboError({ error_description: 'AADSTS50013: Invalid assertion' })).toBe(
      'entra_invalid_assertion',
    );
    expect(classifyEntraOboError({ error_codes: [7000215] })).toBe('entra_invalid_client_secret');
    expect(classifyEntraOboError({})).toBe('exchange_http_error');
  });
});

test('reports federated servers as request-scoped in the dashboard list', async () => {
  const servers = await getServersInfo(undefined, undefined, undefined, undefined, {
    preferIdleCatalog: true,
  });
  expect(servers).toEqual([
    expect.objectContaining({ name: 'protected', enabled: true, requestScoped: true, tools: [] }),
  ]);
});

test('concurrent two-user OBO isolates users via oid+tid even with pairwise sub differences', async () => {
  const aliceOid = 'aaaaaaaa-0000-0000-0000-000000000001';
  const bobOid = 'bbbbbbbb-0000-0000-0000-000000000002';
  const tokenA = await issueEntraToken({
    username: 'alice',
    oid: aliceOid,
    audience: hubAudience,
    azp: agentAppId,
    scp: inboundScope,
  });
  const tokenB = await issueEntraToken({
    username: 'bob',
    oid: bobOid,
    audience: hubAudience,
    azp: agentAppId,
    scp: inboundScope,
  });

  privateToolByOid.set(aliceOid, 'alice-only');
  privateToolByOid.set(bobOid, 'bob-only');
  try {
    const [alice, bob] = await Promise.all([
      withClient(tokenA, async (c) => {
        const { tools } = await c.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual(['protected-alice-only', 'protected-identity']);
        return c.callTool(tool);
      }),
      withClient(tokenB, async (c) => {
        const { tools } = await c.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual(['protected-bob-only', 'protected-identity']);
        return c.callTool(tool);
      }),
    ]);
    expect(alice.content).toEqual([{ type: 'text', text: aliceOid }]);
    expect(bob.content).toEqual([{ type: 'text', text: bobOid }]);

    // Verify pairwise `sub` actually differed across hops while `oid` matched!
    const aliceInboundSub = decodeJwt(tokenA).sub;
    const aliceCall = calls.find((c) => c.oid === aliceOid);
    expect(aliceCall).toBeDefined();
    expect(aliceCall!.sub).not.toBe(aliceInboundSub);

    // Cross-user tool access denied without invoking downstream
    const before = calls.length;
    await withClient(tokenA, async (c) => {
      expect((await c.callTool({ name: 'protected-bob-only', arguments: {} })).isError).toBe(true);
    });
    expect(calls).toHaveLength(before);
  } finally {
    privateToolByOid.clear();
  }
  expect(forwardedTenantHeaders).toEqual([]);
  expect(new Set(calls.map((c) => c.tokenHash)).size).toBe(calls.length);
});

test('rejects app-only token, wrong tid, wrong ver, wrong azp, and insufficient scp with zero OBO calls', async () => {
  const baseline = exchangeCount;

  // App-only token (roles only, no scp)
  const appOnly = await issueEntraToken({
    username: 'svc-app',
    oid: 'cccccccc-0000-0000-0000-000000000003',
    audience: hubAudience,
    azp: agentAppId,
    roles: ['MCP.Invoke'],
  });
  await withClient(appOnly, async (c) => {
    expect((await c.listTools()).tools).toEqual([]);
  });

  // Cross-tenant token (different tid)
  const wrongTenant = await issueEntraToken({
    username: 'alice',
    oid: 'aaaaaaaa-0000-0000-0000-000000000001',
    tid: '99999999-9999-9999-9999-999999999999',
    audience: hubAudience,
    azp: agentAppId,
    scp: inboundScope,
  });
  await withClient(wrongTenant, async (c) => {
    expect((await c.listTools()).tools).toEqual([]);
  });

  // v1.0 token
  const v1Token = await issueEntraToken({
    username: 'alice',
    oid: 'aaaaaaaa-0000-0000-0000-000000000001',
    audience: hubAudience,
    azp: agentAppId,
    scp: inboundScope,
    ver: '1.0',
  });
  await withClient(v1Token, async (c) => {
    expect((await c.listTools()).tools).toEqual([]);
  });

  // Unauthorized calling application
  const otherApp = await issueEntraToken({
    username: 'alice',
    oid: 'aaaaaaaa-0000-0000-0000-000000000001',
    audience: hubAudience,
    azp: 'untrusted-app-id',
    scp: inboundScope,
  });
  await withClient(otherApp, async (c) => {
    expect((await c.listTools()).tools).toEqual([]);
  });

  // Insufficient scp
  const wrongScp = await issueEntraToken({
    username: 'alice',
    oid: 'aaaaaaaa-0000-0000-0000-000000000001',
    audience: hubAudience,
    azp: agentAppId,
    scp: 'Other.Scope',
  });
  await withClient(wrongScp, async (c) => {
    expect((await c.listTools()).tools).toEqual([]);
  });

  expect(exchangeCount).toBe(baseline);
});

test('rejects downstream oid or tid mismatch and classifies AADSTS consent/MFA errors safely', async () => {
  const token = await issueEntraToken({
    username: 'alice',
    oid: 'aaaaaaaa-0000-0000-0000-000000000001',
    audience: hubAudience,
    azp: agentAppId,
    scp: inboundScope,
  });

  const beforeCalls = calls.length;
  swapDownstreamOid = 'ffffffff-0000-0000-0000-000000000099';
  try {
    await withClient(token, async (c) => {
      expect((await c.listTools()).tools).toEqual([]);
      expect((await c.callTool(tool)).isError).toBe(true);
    });
  } finally {
    swapDownstreamOid = undefined;
  }

  swapDownstreamTid = '88888888-8888-8888-8888-888888888888';
  try {
    await withClient(token, async (c) => {
      expect((await c.listTools()).tools).toEqual([]);
    });
  } finally {
    swapDownstreamTid = undefined;
  }

  const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
  oboErrorResponse = {
    status: 400,
    body: {
      error: 'invalid_grant',
      error_codes: [65001],
      error_description: 'AADSTS65001: The user or administrator has not consented.',
    },
  };
  try {
    await withClient(token, async (c) => {
      const res = await c.callTool(tool);
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res)).not.toContain('AADSTS65001');
    });
    expect(
      warnSpy.mock.calls.some(
        ([, meta]) => (meta as { reason?: string } | undefined)?.reason === 'entra_consent_required',
      ),
    ).toBe(true);
  } finally {
    oboErrorResponse = undefined;
    warnSpy.mockRestore();
  }

  expect(calls).toHaveLength(beforeCalls);
});

test('supports client_secret_basic, policy drift, error suppression, no fallback, and cancellation', async () => {
  const current = (await store.getProvider(providerId))!;
  await store.upsertProvider({ ...current, clientAuthMethod: 'client_secret_basic' });
  await orchestrator.reload();
  const token = await issueEntraToken({
    username: 'alice',
    oid: 'aaaaaaaa-0000-0000-0000-000000000001',
    audience: hubAudience,
    azp: agentAppId,
    scp: inboundScope,
  });
  try {
    const res = await withClient(token, (c) => c.callTool(tool));
    expect(res.isError).not.toBe(true);
    expect(lastAuthHeader).toMatch(/^Basic /);
  } finally {
    await store.upsertProvider({ ...current, clientAuthMethod: 'client_secret_post' });
    await orchestrator.reload();
  }

  const def = await getServerDao().findById('protected');
  await getServerDao().update('protected', { url: `${def!.url}/hijacked` });
  try {
    await withClient(token, async (c) => {
      expect((await c.callTool(tool)).isError).toBe(true);
    });
  } finally {
    await getServerDao().update('protected', { url: def!.url });
  }

  enabled = false;
  try {
    await withClient(token, async (c) => {
      expect((await c.listTools()).tools).toEqual([]);
      expect((await c.callTool(tool)).isError).toBe(true);
    });
  } finally {
    enabled = true;
  }

  const audit = jest.spyOn(getActivityLoggingService(), 'logToolCall');
  returnToolError = true;
  try {
    const res = await withClient(token, (c) => c.callTool(tool));
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).not.toContain('private upstream diagnostic');
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ requestScoped: true }));
  } finally {
    returnToolError = false;
    audit.mockRestore();
  }

  const baseline = exchangeCount;
  const [admin, legacy] = await Promise.all([
    withClient(adminKey, (c) => c.listTools()),
    withClient(token, (c) => c.listTools(), true),
  ]);
  expect(admin.tools).toEqual([]);
  expect(legacy.tools).toEqual([]);
  expect(exchangeCount).toBe(baseline);

  // In-flight cancellation
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  pendingExchange = (res) => {
    res.once('close', closed.resolve);
    started.resolve();
  };
  try {
    await withClient(token, async (c) => {
      const listing = c.listTools({}, { signal: controller.signal });
      await started.promise;
      controller.abort();
      await expect(listing).rejects.toThrow();
      await closed.promise;
    });
  } finally {
    pendingExchange = undefined;
    controller.abort();
  }
});
