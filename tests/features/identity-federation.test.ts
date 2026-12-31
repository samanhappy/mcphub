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
import { registerCasdoorPoc } from '../../src/features/identityFederation/casdoorPoc.js';
import { clearSettingsCache } from '../../src/config/index.js';
import { getServerDao, JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import { resetForwardAuthStateForTests } from '../../src/services/forwardAuthService.js';
import { getActivityLoggingService } from '../../src/services/activityLoggingService.js';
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

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));

const realCasdoor = process.env.MCPHUB_EE_CASDOOR_URL;
const realSecret = process.env.MCPHUB_EE_CASDOOR_SECRET;
const realPassword = process.env.MCPHUB_EE_CASDOOR_PASSWORD;
const inboundScope = realCasdoor ? 'openid' : 'mcp:invoke';
const targetScope = realCasdoor ? 'profile' : 'tools:read';
const fullScope = `${inboundScope} ${targetScope}`;
let issuer = 'https://casdoor.example.test';
const hubAudience = 'mcphub';
const targetAudience = 'protected-tools';
const targetId = 'b0885859-79b9-4bca-85b1-34734e9b22fb';
const adminKey = randomUUID();
const listeners: HttpServer[] = [];
const originalPath = process.env.MCPHUB_SETTING_PATH;
const originalUseDb = process.env.USE_DB;
let directory: string;
let signingKey: CryptoKey;
let hubUrl: string;
let unregister: (() => void) | undefined;
let enabled = true;
let rejectExchange = false;
let returnToolError = false;
let pendingExchange: ((res: express.Response) => void) | undefined;
let tokenUrl: URL;
let exchangeCount = 0;
const discoverTokens = new Set<string>();
const privateToolBySubject = new Map<string, string>();
const forwardedTenantHeaders: string[] = [];
const calls: Array<{ user: string; tokenHash: string; actor: boolean }> = [];
const exchangeGrant = 'urn:ietf:params:oauth:grant-type:token-exchange';
const accessTokenType = 'urn:ietf:params:oauth:token-type:access_token';

async function casdoorToken(params: Record<string, string>) {
  const response = await fetch(tokenUrl, { method: 'POST', body: new URLSearchParams(params) });
  const result = await response.json();
  if (!response.ok || typeof result.access_token !== 'string') {
    throw new Error(
      `Casdoor grant ${params.grant_type} failed (${response.status}, ${result.error || 'unknown error'})`,
    );
  }
  return result.access_token as string;
}

async function agentToken(user: string, scope = fullScope, audience = hubAudience) {
  if (!realCasdoor) return issueToken(user, audience, scope);
  const client = { client_id: 'agent', client_secret: `${realSecret}-agent` };
  const initial = await casdoorToken({
    ...client,
    grant_type: 'password',
    username: user,
    password: realPassword!,
    scope,
  });
  if (audience === 'agent') return initial;
  return casdoorToken({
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
  return new SignJWT({ username: sub, azp, scope, tokenType: 'access-token', nbf: notBefore })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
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
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256' };
  const idp = express();
  idp.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
  idp.use(express.urlencoded({ extended: false }));
  idp.get('/jwks', (_req, res) => res.json({ keys: [jwk] }));
  idp.post('/exchange', async (req, res) => {
    exchangeCount++;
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
          'tools:read',
          '5m',
          hubAudience,
        ),
        token_type: 'Bearer',
      });
    } catch {
      res.sendStatus(400);
    }
  });
  const idpUrl = await listen(idp);
  let jwksUrl = new URL(`${idpUrl}/jwks`);
  tokenUrl = new URL(`${idpUrl}/exchange`);
  if (realCasdoor) {
    if (!realSecret || !realPassword) throw new Error('Missing isolated Casdoor seed credentials');
    const response = await fetch(`${realCasdoor}/.well-known/openid-configuration`);
    if (!response.ok) throw new Error('Casdoor discovery failed');
    const discovery = await response.json();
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
        requiredClaims: ['sub', 'exp'],
      });
      if (
        payload.scope !== targetScope ||
        payload.azp !== hubAudience ||
        payload.tokenType !== 'access-token'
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
  directory = mkdtempSync(join(tmpdir(), 'mcphub-ee-federation-'));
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
          usernameClaim: realCasdoor ? 'name' : 'username',
          jwks: { uri: jwksUrl.href, issuer, audience: hubAudience, algorithms: ['RS256'] },
        },
      },
    },
  };
  writeFileSync(process.env.MCPHUB_SETTING_PATH, JSON.stringify(settings));
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  unregister = registerCasdoorPoc({
    serverId: targetId,
    issuer,
    audience: hubAudience,
    caller: 'agent',
    inboundScope,
    jwksUrl,
    tokenUrl,
    clientSecret: realCasdoor ? `${realSecret}-${hubAudience}` : 'fixture',
    target: { url: `${downstreamUrl}/mcp`, audience: targetAudience, scope: targetScope },
    enabled: () => enabled,
  });
  await initializeClientsFromSettings(true);

  const hub = express();
  hub.use(express.json());
  hub.post('/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
  hub.delete('/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpOtherRequest);
  hubUrl = await listen(hub);
});

afterAll(async () => {
  unregister?.();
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

test('reports federated servers as request-scoped in the dashboard list', async () => {
  const servers = await getServersInfo(undefined, undefined, undefined, undefined, {
    preferIdleCatalog: true,
  });
  expect(servers).toEqual([
    expect.objectContaining({ name: 'protected', enabled: true, requestScoped: true, tools: [] }),
  ]);
});

function callAs(token: string, privateTool?: string) {
  return withClient(token, async (client) => {
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual(
      [tool.name, ...(privateTool ? [`protected-${privateTool}`] : [])].sort(),
    );
    return client.callTool(tool);
  });
}

// Obtain the initial tokens serially to keep the setup independent of SQLite write contention.
test('discovery and invocation preserve both users without reusing granted tokens', async () => {
  const tokenA = await agentToken('alice');
  const tokenB = await agentToken('bob');
  const subjects = [tokenA, tokenB].map((token) => decodeJwt(token).sub);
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
    await callAs(tokenA, 'alice-only');
    expect(discoverTokens.size).toBe(6);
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
  expect(calls.filter(({ user }) => user === subjects[0])).toHaveLength(2);
  expect(calls.every(({ tokenHash }) => discoverTokens.has(tokenHash))).toBe(true);
  if (realCasdoor) {
    expect([tokenA, tokenB].every((token) => decodeJwt(token).act === undefined)).toBe(true);
    expect(calls.every(({ actor }) => !actor)).toBe(true);
  }
});

test('denies the wrong audience and leaves an insufficient grant without tools', async () => {
  const wrongAudience = await agentToken('alice', fullScope, 'agent');
  const response = await fetch(`${hubUrl}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${wrongAudience}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  expect(response.status).toBe(401);
  const insufficient = await agentToken('alice', inboundScope);
  await withClient(insufficient, async (client) => {
    expect((await client.listTools()).tools).toEqual([]);
    expect((await client.callTool(tool)).isError).toBe(true);
  });
});

test('applies current Server policy and keeps the enrolled target offline when disabled', async () => {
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
    const definition = await getServerDao().findById('protected');
    await getServerDao().update('protected', { url: `${definition!.url}/different-resource` });
    try {
      expect((await client.callTool(tool)).isError).toBe(true);
      expect(exchangeCount).toBe(baseline);
    } finally {
      await getServerDao().update('protected', { url: definition!.url });
    }
    enabled = false;
    try {
      expect((await client.listTools()).tools).toEqual([]);
      expect((await client.callTool(tool)).isError).toBe(true);
    } finally {
      enabled = true;
    }
    expect((await client.callTool(tool)).isError).not.toBe(true);
  });
});

test('keeps upstream error details out of responses and marks audit payloads as sensitive', async () => {
  const audit = jest.spyOn(getActivityLoggingService(), 'logToolCall');
  try {
    const token = await agentToken('alice');
    await callAs(token);
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ requestScoped: true }));
    returnToolError = true;
    const result = await callAs(token);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('private upstream diagnostic');
  } finally {
    returnToolError = false;
    audit.mockRestore();
  }
});

test('does not exchange for an administrator key or a legacy client', async () => {
  const baseline = exchangeCount;
  const [admin, legacy] = await Promise.all([
    withClient(adminKey, (client) => client.listTools()),
    withClient(await agentToken('alice'), (client) => client.listTools(), true),
  ]);
  expect(admin.tools).toEqual([]);
  expect(legacy.tools).toEqual([]);
  expect(exchangeCount).toBe(baseline);
});

(realCasdoor ? test.skip : test)('withholds grants until the signed not-before time', async () => {
  const notBefore = Math.floor(Date.now() / 1000) + 20;
  const token = await issueToken('alice', hubAudience, fullScope, '5m', 'agent', notBefore);
  const baseline = exchangeCount;
  await withClient(token, async (client) => {
    expect((await client.listTools()).tools).toEqual([]);
    expect((await client.callTool(tool)).isError).toBe(true);
  });
  expect(exchangeCount).toBe(baseline);
});

(realCasdoor ? test.skip : test)(
  'cancels an in-flight exchange when the client cancels discovery',
  async () => {
    const token = await agentToken('alice');
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    pendingExchange = (res) => {
      res.once('close', closed.resolve);
      started.resolve();
    };
    try {
      await withClient(token, async (client) => {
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
  },
  3_000,
);

(realCasdoor ? test.skip : test)(
  'denies a signed grant from another calling application',
  async () => {
    const token = await issueToken('alice', hubAudience, fullScope, '5m', 'other-agent');
    const baseline = exchangeCount;
    await withClient(token, async (client) => {
      expect((await client.listTools()).tools).toEqual([]);
      expect((await client.callTool(tool)).isError).toBe(true);
    });
    expect(exchangeCount).toBe(baseline);
  },
);

(realCasdoor ? test.skip : test)(
  'denies expired tokens and an unavailable exchange without a fallback',
  async () => {
    const response = await fetch(`${hubUrl}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await issueToken('alice', hubAudience, fullScope, '1h ago')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(401);
    const token = await agentToken('alice');
    rejectExchange = true;
    const before = calls.length;
    try {
      await withClient(token, async (client) => {
        expect((await client.listTools()).tools).toEqual([]);
        expect((await client.callTool(tool)).isError).toBe(true);
      });
      expect(calls).toHaveLength(before);
    } finally {
      rejectExchange = false;
    }
  },
);
