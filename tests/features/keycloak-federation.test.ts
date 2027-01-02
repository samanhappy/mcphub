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
import { registerKeycloakRfc8693Strategy } from '../../src/features/identityFederation/strategies/rfc8693.js';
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
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));

const realKeycloak = process.env.MCPHUB_EE_KC_URL;
const realSecret = process.env.MCPHUB_EE_KC_SECRET;
const realPassword = process.env.MCPHUB_EE_KC_PASSWORD;
const realAdminUser = process.env.MCPHUB_EE_KC_ADMIN_USER || 'admin';
const realAdminPass = process.env.MCPHUB_EE_KC_ADMIN_PASS;

const inboundScope = 'mcp:invoke';
const targetScope = 'tools:read';
const fullScope = `${inboundScope} ${targetScope}`;
let issuer = 'https://keycloak.example.test/realms/mcphub-test';
const hubAudience = 'mcphub';
const targetAudience = 'protected-tools';
const targetId = 'd2aa7a71-91db-4dec-a7d3-5695601d440d';
const adminKey = randomUUID();
const exchangeGrant = 'urn:ietf:params:oauth:grant-type:token-exchange';
const accessTokenType = 'urn:ietf:params:oauth:token-type:access_token';

const listeners: HttpServer[] = [];
const originalPath = process.env.MCPHUB_SETTING_PATH;
const originalUseDb = process.env.USE_DB;

let directory: string;
let signingKey: CryptoKey;
let hubUrl: string;
let tokenUrl: URL;
let orchestrator: EeFederationOrchestrator;
let store: JsonEeFederationStore;
let providerId: string;
let enabled = true;
let rejectExchange = false;
let returnToolError = false;
let pendingExchange: ((res: express.Response) => void) | undefined;
let exchangeCount = 0;
let lastAuthHeader: string | undefined;

const discoverTokens = new Set<string>();
const privateToolBySubject = new Map<string, string>();
const forwardedTenantHeaders: string[] = [];
const calls: Array<{ user: string; tokenHash: string; actor: boolean }> = [];

async function kcToken(params: Record<string, string>): Promise<string> {
  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const result = (await response.json()) as { access_token?: string; error?: string };
  if (!response.ok || typeof result.access_token !== 'string') {
    throw new Error(
      `Keycloak grant ${params.grant_type} failed (${response.status}, ${result.error || 'unknown'})`,
    );
  }
  return result.access_token;
}

async function agentToken(
  user: string,
  scope = fullScope,
  audience = hubAudience,
  clientId = 'agent',
): Promise<string> {
  if (!realKeycloak) return issueToken(user, audience, scope, '5m', clientId);
  const client = { client_id: clientId, client_secret: `${realSecret}-${clientId}` };
  const initial = await kcToken({
    ...client,
    grant_type: 'password',
    username: user,
    password: realPassword!,
    scope,
  });
  if (audience === 'direct') return initial;
  return kcToken({
    ...client,
    grant_type: exchangeGrant,
    subject_token: initial,
    subject_token_type: accessTokenType,
    audience,
    scope,
  });
}

async function listen(app: express.Express): Promise<string> {
  return new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => {
      listeners.push(listener);
      resolve(`http://127.0.0.1:${(listener.address() as { port: number }).port}`);
    });
  });
}

function issueToken(
  sub: string,
  audience: string,
  scope: string,
  expiry = '5m',
  azp = 'agent',
  notBefore?: number,
) {
  return new SignJWT({
    preferred_username: sub,
    azp,
    scope,
    typ: 'Bearer',
    ...(notBefore !== undefined ? { nbf: notBefore } : {}),
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'kc-test-key', typ: 'JWT' })
    .setIssuer(issuer)
    .setSubject(sub)
    .setAudience(audience)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(expiry)
    .sign(signingKey);
}

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  signingKey = privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: 'kc-test-key', alg: 'RS256' };

  const idp = express();
  idp.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
  idp.use(express.urlencoded({ extended: false }));
  idp.get('/certs', (_req, res) => res.json({ keys: [jwk] }));
  idp.post('/token', async (req, res) => {
    exchangeCount++;
    lastAuthHeader = req.get('authorization');
    if (pendingExchange) {
      pendingExchange(res);
      return;
    }
    if (rejectExchange) {
      res.sendStatus(503);
      return;
    }
    try {
      const { payload } = await jwtVerify(req.body.subject_token, publicKey, {
        issuer,
        audience: hubAudience,
      });
      if (req.body.audience !== targetAudience || req.body.scope !== targetScope) {
        res.sendStatus(400);
        return;
      }
      res.json({
        access_token: await issueToken(
          payload.sub!,
          targetAudience,
          targetScope,
          '5m',
          hubAudience,
        ),
        token_type: 'Bearer',
        issued_token_type: accessTokenType,
        scope: targetScope,
      });
    } catch {
      res.sendStatus(400);
    }
  });

  const idpUrl = await listen(idp);
  let jwksUrl = new URL(`${idpUrl}/certs`);
  tokenUrl = new URL(`${idpUrl}/token`);
  if (!realKeycloak) {
    issuer = idpUrl;
  } else {
    if (!realSecret || !realPassword || !realAdminPass) {
      throw new Error('Missing isolated Keycloak seed credentials');
    }
    const response = await fetch(`${realKeycloak}/realms/mcphub-test/.well-known/openid-configuration`);
    if (!response.ok) throw new Error('Keycloak discovery failed');
    const discovery = (await response.json()) as {
      issuer: string;
      jwks_uri: string;
      token_endpoint: string;
    };
    issuer = discovery.issuer;
    jwksUrl = new URL(discovery.jwks_uri);
    tokenUrl = new URL(discovery.token_endpoint);
  }
  const keys = createRemoteJWKSet(jwksUrl);

  const downstream = express();
  downstream.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
  downstream.use(express.json());
  downstream.post('/mcp', async (req, res) => {
    const tenant = req.get('x-tenant');
    if (tenant) forwardedTenantHeaders.push(tenant);
    let sub: string;
    try {
      const token = req.get('authorization')?.slice(7) || '';
      const { payload } = await jwtVerify(token, keys, {
        issuer,
        audience: targetAudience,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp'],
      });
      if (
        payload.scope !== targetScope ||
        payload.azp !== hubAudience ||
        payload.typ !== 'Bearer'
      ) {
        throw new Error('Scope or token use denied');
      }
      sub = payload.sub!;
      const tokenHash = createHash('sha256').update(token).digest('hex');
      const method = req.get('mcp-method');
      if (method === 'server/discover') discoverTokens.add(tokenHash);
      if (method === 'tools/call') {
        calls.push({ user: sub, tokenHash, actor: payload.act !== undefined });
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
        ...(privateToolBySubject.has(sub) ? [privateToolBySubject.get(sub)!] : []),
      ].map((name) => ({ name, inputSchema: { type: 'object' } })),
    }));
    server.setRequestHandler('tools/call', async () =>
      returnToolError
        ? { isError: true, content: [{ type: 'text', text: 'private upstream diagnostic' }] }
        : { content: [{ type: 'text', text: sub }] },
    );
    const handler = createMcpHandler(() => server, { legacy: 'reject' });
    try {
      await toNodeHandler(handler)(req, res, req.body);
    } finally {
      await handler.close();
    }
  });
  const downstreamUrl = await listen(downstream);

  directory = mkdtempSync(join(tmpdir(), 'mcphub-ee-kc-fed-'));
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
    name: 'keycloak-ref',
    protocol: 'keycloak_rfc8693',
    enabled: true,
    issuer,
    jwksUri: jwksUrl.href,
    tokenEndpoint: tokenUrl.href,
    clientId: hubAudience,
    clientAuthMethod: 'client_secret_post',
    clientSecretRef: 'env:MCPHUB_EE_FED_KC_TEST_SECRET',
    hubAudience,
    allowedCallers: ['agent'],
    inboundScopes: [inboundScope, targetScope],
    allowedAlgorithms: ['RS256'],
  });
  providerId = provider.id;
  await store.upsertTarget({
    serverId: targetId,
    providerId,
    enabled: true,
    expectedUrl: `${downstreamUrl}/mcp`,
    targetAudience,
    targetScopes: [targetScope],
    requireExactDownstreamScopes: true,
  });

  orchestrator = new EeFederationOrchestrator({
    store,
    enabled: () => enabled,
    env: {
      MCPHUB_EE_FED_KC_TEST_SECRET: realKeycloak ? `${realSecret}-${hubAudience}` : 'fixture-secret',
    },
  });
  await orchestrator.reload();
  registerKeycloakRfc8693Strategy(orchestrator);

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

function callAs(token: string, privateTool?: string) {
  return withClient(token, async (client) => {
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual(
      [tool.name, ...(privateTool ? [`protected-${privateTool}`] : [])].sort(),
    );
    return client.callTool(tool);
  });
}

test('reports federated servers as request-scoped in the dashboard list', async () => {
  const servers = await getServersInfo(undefined, undefined, undefined, undefined, {
    preferIdleCatalog: true,
  });
  expect(servers).toEqual([
    expect.objectContaining({ name: 'protected', enabled: true, requestScoped: true, tools: [] }),
  ]);
});

test('concurrent discovery and invocation isolate two users with distinct downstream tokens', async () => {
  const tokenA = await agentToken('alice');
  const tokenB = await agentToken('bob');
  const subjects = [tokenA, tokenB].map((t) => decodeJwt(t).sub);
  expect(new Set(subjects).size).toBe(2);
  privateToolBySubject.set(subjects[0]!, 'alice-only');
  privateToolBySubject.set(subjects[1]!, 'bob-only');
  try {
    const [alice, bob] = await Promise.all([
      callAs(tokenA, 'alice-only'),
      callAs(tokenB, 'bob-only'),
    ]);
    expect(alice.content).toEqual([{ type: 'text', text: subjects[0] }]);
    expect(bob.content).toEqual([{ type: 'text', text: subjects[1] }]);

    const before = calls.length;
    await withClient(tokenA, async (client) => {
      const result = await client.callTool({ ...tool, name: 'protected-bob-only' });
      expect(result.isError).toBe(true);
    });
    expect(calls).toHaveLength(before);
  } finally {
    privateToolBySubject.clear();
  }
  expect(forwardedTenantHeaders).toEqual([]);
  expect(new Set(calls.map(({ tokenHash }) => tokenHash)).size).toBe(calls.length);
  expect(calls.every(({ actor }) => !actor)).toBe(true);
});

test('denies wrong audience, wrong issuer, insufficient scope (no upscoping), and unauthorized caller', async () => {
  const baseline = exchangeCount;
  const wrongAud = await agentToken('alice', realKeycloak ? 'other:read' : fullScope, 'direct');
  const wrongAudRes = await fetch(`${hubUrl}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${wrongAud}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  expect(wrongAudRes.status).toBe(401);

  const { privateKey: foreignKey } = await generateKeyPair('RS256');
  const foreignJwt = await new SignJWT({
    preferred_username: 'alice',
    azp: 'agent',
    scope: fullScope,
    typ: 'Bearer',
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'foreign' })
    .setIssuer('https://evil.example.test/realms/fake')
    .setSubject('alice-sub')
    .setAudience(hubAudience)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(foreignKey);
  const foreignRes = await fetch(`${hubUrl}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${foreignJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  expect(foreignRes.status).toBe(401);

  const narrow = await agentToken('alice', inboundScope, hubAudience);
  await withClient(narrow, async (client) => {
    expect((await client.listTools()).tools).toEqual([]);
    expect((await client.callTool(tool)).isError).toBe(true);
  });

  const otherCaller = await agentToken('alice', fullScope, hubAudience, 'other-agent');
  await withClient(otherCaller, async (client) => {
    expect((await client.listTools()).tools).toEqual([]);
    expect((await client.callTool(tool)).isError).toBe(true);
  });

  expect(exchangeCount).toBe(baseline);
});

test('enforces Server policy drift, disabled federation, error suppression, and no privileged fallback', async () => {
  const token = await agentToken('alice');
  await withClient(token, async (client) => {
    const baseline = exchangeCount;
    await getServerDao().update('protected', { visibility: 'private' });
    try {
      expect((await client.listTools()).tools).toEqual([]);
      expect((await client.callTool(tool)).isError).toBe(true);
      expect(exchangeCount).toBe(baseline);
    } finally {
      await getServerDao().update('protected', { visibility: 'public' });
    }
    const def = await getServerDao().findById('protected');
    await getServerDao().update('protected', { url: `${def!.url}/different` });
    try {
      expect((await client.callTool(tool)).isError).toBe(true);
      expect(exchangeCount).toBe(baseline);
    } finally {
      await getServerDao().update('protected', { url: def!.url });
    }
    enabled = false;
    try {
      expect((await client.listTools()).tools).toEqual([]);
      expect((await client.callTool(tool)).isError).toBe(true);
    } finally {
      enabled = true;
    }
  });

  const audit = jest.spyOn(getActivityLoggingService(), 'logToolCall');
  returnToolError = true;
  try {
    const result = await callAs(token);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('private upstream diagnostic');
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
});

test('supports client_secret_basic authentication method', async () => {
  const current = (await store.getProvider(providerId))!;
  await store.upsertProvider({ ...current, clientAuthMethod: 'client_secret_basic' });
  await orchestrator.reload();
  try {
    const token = await agentToken('alice');
    const result = await callAs(token);
    expect(result.isError).not.toBe(true);
    if (!realKeycloak) {
      expect(lastAuthHeader).toMatch(/^Basic /);
    }
  } finally {
    await store.upsertProvider({ ...current, clientAuthMethod: 'client_secret_post' });
    await orchestrator.reload();
  }
});

(realKeycloak ? test.skip : test)('withholds grants before nbf, cancels in-flight exchange, and denies expired/failed exchange', async () => {
  const futureNbf = await issueToken(
    'alice',
    hubAudience,
    fullScope,
    '5m',
    'agent',
    Math.floor(Date.now() / 1000) + 20,
  );
  const baseline = exchangeCount;
  await withClient(futureNbf, async (client) => {
    expect((await client.listTools()).tools).toEqual([]);
  });
  expect(exchangeCount).toBe(baseline);

  const expiredRes = await fetch(`${hubUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${await issueToken('alice', hubAudience, fullScope, '1h ago')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  expect(expiredRes.status).toBe(401);

  const valid = await agentToken('alice');
  rejectExchange = true;
  const beforeCalls = calls.length;
  try {
    await withClient(valid, async (client) => {
      expect((await client.listTools()).tools).toEqual([]);
      expect((await client.callTool(tool)).isError).toBe(true);
    });
    expect(calls).toHaveLength(beforeCalls);
  } finally {
    rejectExchange = false;
  }

  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  pendingExchange = (res) => {
    res.once('close', closed.resolve);
    started.resolve();
  };
  try {
    await withClient(valid, async (client) => {
      const listing = client.listTools({}, { signal: controller.signal });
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

(realKeycloak ? test : test.skip)(
  'revocation: user logout immediately blocks alice exchange while bob continues',
  async () => {
    const tokenAlice = await agentToken('alice');
    const tokenBob = await agentToken('bob');
    const subAlice = decodeJwt(tokenAlice).sub!;

    const adminRes = await fetch(`${realKeycloak}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'admin-cli',
        username: realAdminUser,
        password: realAdminPass!,
      }),
    });
    const adminJson = (await adminRes.json()) as { access_token: string };
    const logoutRes = await fetch(
      `${realKeycloak}/admin/realms/mcphub-test/users/${subAlice}/logout`,
      { method: 'POST', headers: { authorization: `Bearer ${adminJson.access_token}` } },
    );
    expect(logoutRes.status).toBe(204);

    const beforeCalls = calls.length;
    await withClient(tokenAlice, async (client) => {
      expect((await client.listTools()).tools).toEqual([]);
      expect((await client.callTool(tool)).isError).toBe(true);
    });
    expect(calls).toHaveLength(beforeCalls);

    const bobRes = await callAs(tokenBob);
    expect(bobRes.content).toEqual([{ type: 'text', text: decodeJwt(tokenBob).sub }]);
  },
);
