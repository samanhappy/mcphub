jest.mock('openid-client', () => ({}));
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import request from 'supertest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { CryptoKey } from 'jose';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  getSystemConfigDao,
  getUserDao,
  JsonFileDaoFactory,
  setDaoFactory,
} from '../../src/dao/DaoFactory.js';
import { auth } from '../../src/middlewares/auth.js';
import { getBetterAuthUser } from '../../src/controllers/betterAuthController.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import { handleMcpPostRequest, transports } from '../../src/services/sseService.js';
import { cleanupAllServers, initializeClientsFromSettings } from '../../src/services/mcpService.js';
import {
  authenticateForwardAuthToken,
  buildForwardAuthSsoUserId,
  resetForwardAuthStateForTests,
} from '../../src/services/forwardAuthService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { initMiddlewares } from '../../src/middlewares/index.js';
import { initRoutes } from '../../src/routes/index.js';
import { flushPendingBearerKeyUsage } from '../../src/utils/bearerKeyUsage.js';
import { clearSettingsCache } from '../../src/config/index.js';
import { logger } from '../../src/utils/logger.js';
import { createUserToken } from '../utils/testHelpers.js';
import type { McpSettings } from '../../src/types/index.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));
// One fixed OAuth access token resolves to local.user; everything else is real.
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
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  ...jest.requireActual('../../src/services/betterAuthConfig.js'),
  getBetterAuthRuntimeConfig: jest.fn(async () => ({ enabled: false, basePath: '/better-auth' })),
}));

const ISSUER = 'https://idp.example.test/';
const AUDIENCE = 'mcphub';
const KID = 'test-key-1';

let directory: string;
let jwksServer: HttpServer;
let hubServer: HttpServer;
let hubUrl: string;
let app: express.Express;
let signingKey: CryptoKey;
let attackerKey: CryptoKey;
const clients: Client[] = [];
const originalEnv = {
  path: process.env.MCPHUB_SETTING_PATH,
  useDb: process.env.USE_DB,
};

const listen = (server: express.Express) =>
  new Promise<HttpServer>((resolve) => {
    const listener = server.listen(0, '127.0.0.1', () => resolve(listener));
  });

interface TokenOptions {
  sub?: string;
  claims?: Record<string, unknown>;
  issuer?: string;
  audience?: string;
  expiresIn?: string | number;
  key?: CryptoKey;
}

const signToken = async ({
  sub = 'gateway-sub-1',
  claims = { username: 'gateway.user', email: 'gateway.user@example.test' },
  issuer = ISSUER,
  audience = AUDIENCE,
  expiresIn = '5m',
  key,
}: TokenOptions = {}) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key || signingKey);

const whoami = (headers: Record<string, string>) => {
  let req = request(app).get('/api/whoami');
  for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
  return req;
};

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  attackerKey = (await generateKeyPair('RS256')).privateKey;
  const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'RS256', use: 'sig' };

  const jwksApp = express();
  jwksApp.get('/jwks', (_req, res) => {
    res.json({ keys: [publicJwk] });
  });
  jwksServer = await listen(jwksApp);
  const jwksPort = (jwksServer.address() as { port: number }).port;

  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-forward-auth-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  process.env.USE_DB = 'false';
  const settings: McpSettings = {
    mcpServers: {},
    users: [
      { username: 'admin', password: 'unused', isAdmin: true },
      {
        username: 'local.user',
        password: 'unused',
        isAdmin: false,
        email: 'local.user@example.test',
      },
    ],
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
            uri: `http://127.0.0.1:${jwksPort}/jwks`,
            issuer: ISSUER,
            audience: AUDIENCE,
            algorithms: ['RS256'],
          },
          usernameClaim: 'username',
        },
      },
    },
  };
  fs.writeFileSync(process.env.MCPHUB_SETTING_PATH, JSON.stringify(settings));
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  resetForwardAuthStateForTests();
  await initializeClientsFromSettings(true);

  app = express();
  app.use(express.json());
  app.get('/api/whoami', auth, (req, res) => {
    res.json({ user: (req as any).user });
  });
  app.get('/api/better-auth/user', auth, getBetterAuthUser);
  app.post('/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
  app.post('/:user/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
  hubServer = await listen(app);
  hubUrl = `http://127.0.0.1:${(hubServer.address() as { port: number }).port}`;
});

afterAll(async () => {
  for (const client of clients) await client.close();
  for (const entry of Object.values(transports)) await entry.transport.close();
  cleanupAllServers();
  for (const server of [hubServer, jwksServer]) {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  for (const [name, value] of Object.entries({
    MCPHUB_SETTING_PATH: originalEnv.path,
    USE_DB: originalEnv.useDb,
  })) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  delete process.env.FORWARD_AUTH_AUTO_CREATE;
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
});

test('only passes verified and mapped claims to an optional request consumer', async () => {
  const config = await getSystemConfigDao().get();
  const consume = jest.fn();
  const claims = { username: 'verified.context', email: 'verified.context@example.test' };
  const valid = await signToken({ sub: 'verified-context', claims });
  const invalid = await signToken({ sub: 'verified-context', claims, audience: 'other' });

  expect((await authenticateForwardAuthToken(invalid, config, consume)).status).toBe('rejected');
  expect(consume).not.toHaveBeenCalled();
  expect((await authenticateForwardAuthToken(valid, config, consume)).status).toBe('authenticated');
  expect(consume).toHaveBeenCalledWith(expect.objectContaining({ sub: 'verified-context' }), valid);

  const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
  const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    const throwingResult = await authenticateForwardAuthToken(valid, config, (_payload, token) => {
      throw new Error(`strategy failed with raw token ${token}`);
    });
    expect(throwingResult).toEqual({
      status: 'rejected',
      reason: 'verified token consumer failed',
    });
    expect(errorSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(valid);
  } finally {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  }
});

describe('forward auth (JWKS) on the dashboard API', () => {
  it('creates a non-admin user bound to the namespaced identity on first sight', async () => {
    const res = await whoami({ Authorization: `Bearer ${await signToken()}` });

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ username: 'gateway.user', isAdmin: false });

    const stored = await getUserDao().findByUsername('gateway.user');
    expect(stored?.isAdmin).toBe(false);
    expect(stored?.email).toBe('gateway.user@example.test');
    expect(stored?.ssoUserId).toMatch(/^forward-auth:[0-9a-f]{64}$/);
  });

  it('resolves the same sub to the same user and keeps the local username', async () => {
    const token = await signToken({ claims: { username: 'renamed.at.idp' } });
    const res = await whoami({ Authorization: `Bearer ${token}` });

    expect(res.status).toBe(200);
    expect(res.body.user.username).toBe('gateway.user');
    expect(await getUserDao().findByUsername('renamed.at.idp')).toBeNull();
  });

  it.each([
    ['a bad signature', () => signToken({ key: attackerKey })],
    ['an expired token', () => signToken({ expiresIn: Math.floor(Date.now() / 1000) - 3600 })],
    ['a wrong audience', () => signToken({ audience: 'someone-else' })],
  ])('rejects %s from the configured issuer', async (_label, makeToken) => {
    const res = await whoami({ Authorization: `Bearer ${await makeToken()}` });
    expect(res.status).toBe(401);
  });

  it('rejects an HS256 token from the configured issuer', async () => {
    const hsToken = await new SignJWT({ username: 'gateway.user' })
      .setProtectedHeader({ alg: 'HS256', kid: KID })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject('gateway-sub-1')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('a-shared-secret-of-sufficient-length'));

    const res = await whoami({ Authorization: `Bearer ${hsToken}` });
    expect(res.status).toBe(401);
  });

  it('does not fall back to another method when a configured-issuer token is invalid', async () => {
    const res = await whoami({
      Authorization: `Bearer ${await signToken({ key: attackerKey })}`,
      'x-auth-token': createUserToken('admin', true),
    });
    expect(res.status).toBe(401);
  });

  it('lets tokens from other issuers fall through to the existing methods', async () => {
    const res = await whoami({
      Authorization: `Bearer ${await signToken({ issuer: 'https://other.example.test/' })}`,
      'x-auth-token': createUserToken('admin', true),
    });
    expect(res.status).toBe(200);
    expect(res.body.user.username).toBe('admin');
  });

  it.each([
    ['an admin username', { username: 'admin' }],
    ['an existing local username', { username: 'local.user' }],
    ['an existing email', { username: 'fresh.name', email: 'local.user@example.test' }],
  ])('never links an existing account by %s', async (_label, claims) => {
    const res = await whoami({
      Authorization: `Bearer ${await signToken({ sub: `collide-${claims.username}`, claims })}`,
    });

    expect(res.status).toBe(401);
    expect((await getUserDao().findByUsername('admin'))?.ssoUserId).toBeFalsy();
    expect((await getUserDao().findByUsername('local.user'))?.ssoUserId).toBeFalsy();
    expect(await getUserDao().findByUsername('fresh.name')).toBeNull();
  });

  it('rejects unbound identities when autoCreate is turned off by env override', async () => {
    process.env.FORWARD_AUTH_AUTO_CREATE = 'false';
    try {
      const unbound = await whoami({
        Authorization: `Bearer ${await signToken({ sub: 'new-sub', claims: { username: 'new.user' } })}`,
      });
      expect(unbound.status).toBe(401);
      expect(await getUserDao().findByUsername('new.user')).toBeNull();

      const bound = await whoami({ Authorization: `Bearer ${await signToken()}` });
      expect(bound.status).toBe(200);
      expect(bound.body.user.username).toBe('gateway.user');
    } finally {
      delete process.env.FORWARD_AUTH_AUTO_CREATE;
    }
  });
});

describe('forward auth identity isolation', () => {
  it('binds a contested username to exactly one identity under concurrent first logins', async () => {
    const tokens = await Promise.all(
      ['race-sub-a', 'race-sub-b', 'race-sub-c'].map((sub) =>
        signToken({ sub, claims: { username: 'race.user' } }),
      ),
    );

    const responses = await Promise.all(
      tokens.map((token) => whoami({ Authorization: `Bearer ${token}` })),
    );

    expect(responses.filter((res) => res.status === 200)).toHaveLength(1);
    expect(responses.filter((res) => res.status === 401)).toHaveLength(2);
    const users = await getUserDao().findAll();
    expect(users.filter((user) => user.username === 'race.user')).toHaveLength(1);
  });

  it('keeps whitespace-distinct subjects as separate identities', async () => {
    const plain = await whoami({
      Authorization: `Bearer ${await signToken({ sub: 'ws-sub', claims: { username: 'ws.one' } })}`,
    });
    const padded = await whoami({
      Authorization: `Bearer ${await signToken({ sub: ' ws-sub ', claims: { username: 'ws.two' } })}`,
    });

    expect(plain.body.user.username).toBe('ws.one');
    expect(padded.body.user.username).toBe('ws.two');
    const one = await getUserDao().findByUsername('ws.one');
    const two = await getUserDao().findByUsername('ws.two');
    expect(one?.ssoUserId).not.toBe(two?.ssoUserId);
  });

  it('stores username and email claims exactly as issued', async () => {
    const res = await whoami({
      Authorization: `Bearer ${await signToken({
        sub: 'verbatim-sub',
        claims: { username: 'Verbatim.User', email: 'Verbatim@Example.test' },
      })}`,
    });

    expect(res.status).toBe(200);
    expect(res.body.user.username).toBe('Verbatim.User');
    const stored = await getUserDao().findByUsername('Verbatim.User');
    expect(stored?.email).toBe('Verbatim@Example.test');
  });

  it.each([
    ['a padded username claim', { username: ' local.user ' }],
    ['a padded email fallback', { email: ' local.user ' }],
  ])('rejects %s instead of letting it alias an existing owner', async (_label, claims) => {
    const res = await whoami({
      Authorization: `Bearer ${await signToken({ sub: `padded-${_label}`, claims })}`,
    });

    expect(res.status).toBe(401);
    expect(await getUserDao().findByUsername(' local.user ')).toBeNull();
  });

  it('rejects a padded sub when it becomes the username', async () => {
    const res = await whoami({
      Authorization: `Bearer ${await signToken({ sub: ' local.user ', claims: {} })}`,
    });
    expect(res.status).toBe(401);
    expect(await getUserDao().findByUsername(' local.user ')).toBeNull();
  });

  it('rejects a blank subject', async () => {
    const res = await whoami({
      Authorization: `Bearer ${await signToken({ sub: '   ', claims: { username: 'blank.sub' } })}`,
    });
    expect(res.status).toBe(401);
    expect(await getUserDao().findByUsername('blank.sub')).toBeNull();
  });
});

describe('forward auth dashboard bootstrap', () => {
  it('returns the gateway-authenticated user from the dashboard bootstrap endpoint', async () => {
    const res = await request(app)
      .get('/api/better-auth/user')
      .set('Authorization', `Bearer ${await signToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ username: 'gateway.user', isAdmin: false });
  });

  it('still rejects the bootstrap endpoint without any credentials', async () => {
    const res = await request(app).get('/api/better-auth/user');
    expect(res.status).toBe(401);
  });
});

describe('forward auth (JWKS) on MCP transport routes', () => {
  it('authenticates an MCP client with a valid token', async () => {
    const client = new Client({ name: 'forward-auth-e2e', version: '1' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${await signToken()}` } },
      }),
    );
    expect(client.getServerVersion()).toBeDefined();
  });

  const initialize = (url: string, token: string) =>
    request(app)
      .post(url)
      .set('Authorization', `Bearer ${token}`)
      .set('Accept', 'application/json, text/event-stream')
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'forward-auth-e2e', version: '1' },
        },
      });

  it('rejects an invalid configured-issuer token with a bearer challenge', async () => {
    const res = await initialize('/mcp', await signToken({ key: attackerKey }));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('invalid_token');
  });

  it('forbids user-scoped routes for a different user', async () => {
    const res = await initialize('/local.user/mcp', await signToken());
    expect(res.status).toBe(403);
  });
});

describe('forward auth repository preview', () => {
  const previewPath = '/api/skills/import/repository/preview';
  const illegalUrl = 'https://gitlab.com/test/repo';
  let previewApp: express.Express;
  let originalSettings: Buffer;
  const originalDataDir = process.env.MCPHUB_DATA_DIR;

  const settingsPath = () => process.env.MCPHUB_SETTING_PATH as string;
  const settingsBytes = () => fs.readFileSync(settingsPath());
  const fetchHref = (input: unknown) =>
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : String((input as { url?: string }).url ?? input);

  const allowLocalJwks = () => {
    const realFetch = global.fetch.bind(global);
    const jwksUri = JSON.parse(settingsBytes().toString('utf8')).systemConfig.auth.forwardAuth.jwks
      .uri as string;
    return jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const href = fetchHref(input);
      if (href === jwksUri) return realFetch(input as RequestInfo, init);
      throw new Error(`Unexpected network request: ${href}`);
    });
  };

  const preview = (token: string) =>
    request(previewApp)
      .post(previewPath)
      .set('Authorization', `Bearer ${token}`)
      .send({ url: illegalUrl });

  beforeAll(async () => {
    originalSettings = settingsBytes();
    process.env.MCPHUB_DATA_DIR = directory;
    const settings = JSON.parse(originalSettings.toString('utf8'));
    settings.systemConfig.auth.forwardAuth.autoCreate = true;
    const admin = settings.users.find((user: { username: string }) => user.username === 'admin');
    admin.ssoUserId = buildForwardAuthSsoUserId(ISSUER, 'admin-sub');
    settings.users.push({
      username: 'disabled.preview',
      password: 'unused',
      isAdmin: true,
      disabled: true,
      ssoUserId: buildForwardAuthSsoUserId(ISSUER, 'disabled-sub'),
    });
    fs.writeFileSync(settingsPath(), JSON.stringify(settings));
    clearSettingsCache();
    JsonFileDaoFactory.getInstance().resetInstances();
    previewApp = express();
    initMiddlewares(previewApp);
    await initRoutes(previewApp);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    fs.writeFileSync(settingsPath(), originalSettings);
    if (originalDataDir === undefined) delete process.env.MCPHUB_DATA_DIR;
    else process.env.MCPHUB_DATA_DIR = originalDataDir;
    clearSettingsCache();
    JsonFileDaoFactory.getInstance().resetInstances();
  });

  it('keeps a valid unbound preview at 403 without creating a user or writing settings', async () => {
    const fetchSpy = allowLocalJwks();
    const before = settingsBytes();
    const res = await preview(
      await signToken({
        sub: 'preview-unbound-sub',
        claims: { username: 'preview.unbound', email: 'preview.unbound@example.test' },
      }),
    );
    await flushPendingBearerKeyUsage();

    expect(res.status).toBe(403);
    expect(await getUserDao().findByUsername('preview.unbound')).toBeNull();
    expect(settingsBytes().equals(before)).toBe(true);
    expect(
      fetchSpy.mock.calls
        .map(([target]) => fetchHref(target))
        .some((href) => href.includes('github')),
    ).toBe(false);
  });

  it('lets a bound admin reach preview validation', async () => {
    const fetchSpy = allowLocalJwks();
    const before = settingsBytes();
    const res = await preview(await signToken({ sub: 'admin-sub', claims: { username: 'admin' } }));
    await flushPendingBearerKeyUsage();

    expect(res.status).toBe(400);
    expect(settingsBytes().equals(before)).toBe(true);
    expect(
      fetchSpy.mock.calls
        .map(([target]) => fetchHref(target))
        .some((href) => href.includes('github')),
    ).toBe(false);
  });

  it.each([
    ['a bad signature', () => signToken({ key: attackerKey, sub: 'preview-unbound-sub' })],
    [
      'a disabled bound user',
      () => signToken({ sub: 'disabled-sub', claims: { username: 'disabled.preview' } }),
    ],
    [
      'a username conflict',
      () => signToken({ sub: 'preview-conflict-sub', claims: { username: 'local.user' } }),
    ],
  ])('rejects %s on preview without writing', async (_label, makeToken) => {
    const fetchSpy = allowLocalJwks();
    const before = settingsBytes();
    const res = await preview(await makeToken());
    await flushPendingBearerKeyUsage();

    expect(res.status).toBe(401);
    expect(settingsBytes().equals(before)).toBe(true);
    expect(
      fetchSpy.mock.calls
        .map(([target]) => fetchHref(target))
        .some((href) => href.includes('github')),
    ).toBe(false);
  });

  it('still auto-creates an unbound user on an ordinary GET', async () => {
    allowLocalJwks();
    const res = await request(previewApp)
      .get('/api/skills')
      .set(
        'Authorization',
        `Bearer ${await signToken({
          sub: 'preview-get-sub',
          claims: { username: 'preview.get', email: 'preview.get@example.test' },
        })}`,
      );

    expect(res.status).toBe(200);
    expect(await getUserDao().findByUsername('preview.get')).toEqual(
      expect.objectContaining({ username: 'preview.get', isAdmin: false }),
    );
  });
});

describe('forward auth from a dedicated token header', () => {
  const TOKEN_HEADER = 'Cf-Access-Jwt-Assertion';

  beforeAll(() => {
    process.env.FORWARD_AUTH_TOKEN_HEADER = TOKEN_HEADER;
  });

  afterAll(() => {
    delete process.env.FORWARD_AUTH_TOKEN_HEADER;
  });

  const initialize = (url: string, headers: Record<string, string>) => {
    let req = request(app).post(url).set('Accept', 'application/json, text/event-stream');
    for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
    return req.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'forward-auth-header-e2e', version: '1' },
      },
    });
  };

  it('authenticates the dashboard API from a raw JWT in the token header', async () => {
    const res = await whoami({ [TOKEN_HEADER]: await signToken() });

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ username: 'gateway.user', isAdmin: false });
  });

  it('no longer reads the forward-auth JWT from the bearer header', async () => {
    const res = await whoami({ Authorization: `Bearer ${await signToken()}` });
    expect(res.status).toBe(401);
  });

  it('does not fall back when the token header carries an invalid configured-issuer JWT', async () => {
    const res = await whoami({
      [TOKEN_HEADER]: await signToken({ key: attackerKey }),
      'x-auth-token': createUserToken('admin', true),
    });
    expect(res.status).toBe(401);
  });

  it('lets other-issuer JWTs in the token header fall through to the existing methods', async () => {
    const res = await whoami({
      [TOKEN_HEADER]: await signToken({ issuer: 'https://other.example.test/' }),
      'x-auth-token': createUserToken('admin', true),
    });
    expect(res.status).toBe(200);
    expect(res.body.user.username).toBe('admin');
  });

  it('authenticates an MCP client that sends only the token header', async () => {
    const client = new Client({ name: 'forward-auth-header-e2e', version: '1' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp`), {
        requestInit: { headers: { [TOKEN_HEADER]: await signToken() } },
      }),
    );
    expect(client.getServerVersion()).toBeDefined();
  });

  it('rejects an invalid token-header JWT on MCP routes with a bearer challenge', async () => {
    const res = await initialize('/mcp', { [TOKEN_HEADER]: await signToken({ key: attackerKey }) });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('invalid_token');
  });

  it('applies the token header to user-scoped MCP routes', async () => {
    const own = await initialize('/gateway.user/mcp', { [TOKEN_HEADER]: await signToken() });
    expect(own.status).toBe(200);

    const other = await initialize('/local.user/mcp', { [TOKEN_HEADER]: await signToken() });
    expect(other.status).toBe(403);
  });

  describe('alongside an MCPHub OAuth token', () => {
    const OAUTH_HEADERS = { Authorization: 'Bearer oauth-token-local-user' };

    const usersSetFor = async (url: string, headers: Record<string, string>) => {
      const setCurrentUser = jest.spyOn(UserContextService.getInstance(), 'setCurrentUser');
      try {
        const res = await initialize(url, headers);
        return { status: res.status, users: setCurrentUser.mock.calls.map(([u]) => u.username) };
      } finally {
        setCurrentUser.mockRestore();
      }
    };

    it('runs an OAuth-only request as the OAuth user', async () => {
      const { status, users } = await usersSetFor('/mcp', OAUTH_HEADERS);
      expect(status).toBe(200);
      expect(users).toContain('local.user');
    });

    it('runs the request as the forward-auth user when both identities are presented', async () => {
      const { status, users } = await usersSetFor('/mcp', {
        ...OAUTH_HEADERS,
        [TOKEN_HEADER]: await signToken(),
      });
      expect(status).toBe(200);
      expect(users).toContain('gateway.user');
      expect(users).not.toContain('local.user');
    });

    it('scopes user routes to the forward-auth user when both identities are presented', async () => {
      const headers = { ...OAUTH_HEADERS, [TOKEN_HEADER]: await signToken() };
      expect((await usersSetFor('/gateway.user/mcp', headers)).status).toBe(200);
      expect((await usersSetFor('/local.user/mcp', headers)).status).toBe(403);
    });

    it('scopes stateless client state to the gateway JWT that authenticated the request', async () => {
      const gatewayJwt = await signToken();
      const contexts = jest.spyOn(RequestContextService.getInstance(), 'getRequestContext');
      try {
        await request(app)
          .post('/mcp')
          .set('Accept', 'application/json, text/event-stream')
          .set('MCP-Protocol-Version', '2026-07-28')
          .set('Authorization', OAUTH_HEADERS.Authorization)
          .set(TOKEN_HEADER, gatewayJwt)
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
        const scopes = contexts.mock.results
          .map(({ value }) => value?.clientStateScope)
          .filter(Boolean);
        expect(scopes).toContain(
          createHash('sha256')
            .update(JSON.stringify([gatewayJwt, 'gateway.user', '']))
            .digest('hex'),
        );
      } finally {
        contexts.mockRestore();
      }
    });

    it('falls through to the OAuth user when the token header carries another issuer', async () => {
      const { status, users } = await usersSetFor('/mcp', {
        ...OAUTH_HEADERS,
        [TOKEN_HEADER]: await signToken({ issuer: 'https://other.example.test/' }),
      });
      expect(status).toBe(200);
      expect(users).toContain('local.user');
      expect(users).not.toContain('gateway.user');
    });

    it('scopes user routes to the OAuth user when the token header carries another issuer', async () => {
      const headers = {
        ...OAUTH_HEADERS,
        [TOKEN_HEADER]: await signToken({ issuer: 'https://other.example.test/' }),
      };
      expect((await usersSetFor('/local.user/mcp', headers)).status).toBe(200);
      expect((await usersSetFor('/gateway.user/mcp', headers)).status).toBe(403);
    });
  });

  describe('with bearer auth disabled', () => {
    const setEnableBearerAuth = (enabled: boolean) => {
      const settingsPath = process.env.MCPHUB_SETTING_PATH as string;
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      settings.systemConfig.routing.enableBearerAuth = enabled;
      fs.writeFileSync(settingsPath, JSON.stringify(settings));
      clearSettingsCache();
      JsonFileDaoFactory.getInstance().resetInstances();
    };

    beforeAll(() => setEnableBearerAuth(false));
    afterAll(() => setEnableBearerAuth(true));

    const otherIssuerHeader = async () => ({
      [TOKEN_HEADER]: await signToken({ issuer: 'https://other.example.test/' }),
    });

    it('still requires authentication on user routes when the token header carries another issuer', async () => {
      const res = await initialize('/local.user/mcp', await otherIssuerHeader());
      expect(res.status).toBe(401);
    });

    it('still resolves the dashboard session on user routes when the token header carries another issuer', async () => {
      const own = await initialize('/local.user/mcp', {
        ...(await otherIssuerHeader()),
        'x-auth-token': createUserToken('local.user', false),
      });
      expect(own.status).toBe(200);

      const other = await initialize('/local.user/mcp', {
        ...(await otherIssuerHeader()),
        'x-auth-token': createUserToken('admin', true),
      });
      expect(other.status).toBe(403);
    });

    it('authenticates user routes from a configured-issuer token header', async () => {
      const headers = { [TOKEN_HEADER]: await signToken() };
      expect((await initialize('/gateway.user/mcp', headers)).status).toBe(200);
      expect((await initialize('/local.user/mcp', headers)).status).toBe(403);
    });
  });
});
