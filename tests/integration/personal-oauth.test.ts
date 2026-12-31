import express from 'express';
import { handleOAuthCallback } from '../../src/controllers/oauthCallbackController.js';
import {
  authenticatedRouteRateLimiter,
  mcpConnectionRateLimiter,
} from '../../src/utils/rateLimit.js';
import request from 'supertest';
import { handleOAuthRelay } from '../../src/controllers/oauthRelayController.js';
import {
  managePersonalOAuth,
  completePersonalOAuth,
} from '../../src/controllers/personalOAuthController.js';
import { createTransportFromConfig } from '../../src/services/mcpService.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { auth, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { OpenAPIClient } from '../../src/clients/openapi.js';
import { LegacyMcpClient } from '../../src/clients/legacyMcpClient.js';
import { MCPHubOAuthProvider } from '../../src/services/mcpOAuthProvider.js';
import { buildPersonalOAuthAuthorizationUrl, startPersonalOAuthFlow } from '../../src/services/personalOAuthFlowService.js';
import { createOAuthFetch } from '../../src/services/oauthClientRegistration.js';
import {
  PersonalOAuthContext,
  personalOAuthContexts,
  findPersonalOAuthFlow,
  disconnectPersonalOAuth,
} from '../../src/services/personalOAuthService.js';
import { CredentialBindingDaoImpl } from '../../src/dao/CredentialBindingDao.js';
import { getServerDao } from '../../src/dao/index.js';
import { logger } from '../../src/utils/logger.js';
import { normalizeServerConfigForPersistence } from '../../src/utils/serverConfigPersistence.js';
import type { ServerConfigWithName } from '../../src/types/index.js';

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(),
  getUserDao: () => ({
    findByUsername: async (username: string) => ({ username, isAdmin: username === 'admin' }),
  }),
  getSystemConfigDao: () => ({ get: async () => ({}) }),
}));
jest.mock('../../src/dao/DaoFactory.js', () => ({
  getCredentialBindingDao: () =>
    new (jest.requireActual('../../src/dao/CredentialBindingDao.js').CredentialBindingDaoImpl)(),
  getServerDao: () => ({
    findById: async () => mockDefinition,
    findAll: async () => [mockDefinition],
  }),
  getUserDao: () => ({
    findByUsername: async (username: string) => ({ username, isAdmin: username === 'admin' }),
  }),
}));
jest.mock('../../src/services/mcpService.js', () => ({
  getServerByName: jest.fn(),
  getServerByOAuthState: jest.fn(),
  getServerByPendingOAuthState: jest.fn(),
  createTransportFromConfig: jest.fn(),
}));
jest.mock('openid-client', () => ({}));
jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  getRegisteredClient: jest.fn(),
  removeRegisteredClient: jest.fn(),
  createOAuthFetch: jest.fn(async () => fetchFn),
}));
const discoveredIssuer = 'http://gitlab.internal.example';
let issuer = discoveredIssuer;
let requestedUrls: string[];
const mockDefinition: ServerConfigWithName = {
  name: 'gitlab',
  type: 'streamable-http',
  url: 'https://gitlab.example/mcp',
  visibility: 'public',
  oauth: {
    identityMode: 'personal',
    allowInsecureTokenEndpoint: true,
    clientId: 'client',
    scopes: ['mcp'],
  },
};
let tokenRequests: URLSearchParams[];
const fetchFn: typeof fetch = async (input, init) => {
  const url = String(input);
  requestedUrls.push(url);
  if (url === `${issuer}/token`) {
    const body = new URLSearchParams(String(init?.body));
    tokenRequests.push(body);
    const identity =
      body.get('code') || body.get('refresh_token')?.replace('refresh-', '') || 'unknown';
    return Response.json({
      access_token: `token-${identity}`,
      refresh_token: `refresh-${identity}`,
      token_type: 'Bearer',
    });
  }
  if (url.includes('oauth-protected-resource'))
    return Response.json({
      resource: mockDefinition.url,
      authorization_servers: [discoveredIssuer],
    });
  return Response.json({
    issuer: discoveredIssuer,
    authorization_endpoint: `${discoveredIssuer}/authorize`,
    token_endpoint: `${discoveredIssuer}/token`,
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
  });
};
let directory: string;
const originalEnv = {
  useDb: process.env.USE_DB,
  path: process.env.MCPHUB_SETTING_PATH,
  key: process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY,
};
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-oauth-sdk-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  tokenRequests = [];
  requestedUrls = [];
  jest.mocked(createOAuthFetch).mockResolvedValue(fetchFn);
  issuer = discoveredIssuer;
  delete mockDefinition.oauth!.authorizationRelay;
  delete mockDefinition.oauth!.redirectUri;
  delete mockDefinition.owner;
  delete mockDefinition.oauth!.authorizationServerMetadata;
  delete mockDefinition.oauth!.authorizationEndpoint;
  delete mockDefinition.oauth!.tokenEndpoint;
  delete mockDefinition.oauth!.authorizationParams;
  delete mockDefinition.oauth!.clientSecret;
  mockDefinition.oauth!.clientId = 'client';
  mockDefinition.oauth!.scopes = ['mcp'];
  jest.mocked(getServerDao).mockReturnValue({ findById: async () => mockDefinition } as any);
  jest.spyOn(logger, 'log').mockImplementation(() => undefined);
  jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  if (originalEnv.useDb === undefined) delete process.env.USE_DB;
  else process.env.USE_DB = originalEnv.useDb;
  jest.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
  if (originalEnv.path === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = originalEnv.path;
  if (originalEnv.key === undefined) delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  else process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = originalEnv.key;
});
const provider = async (username: string) => {
  const context = await PersonalOAuthContext.load('gitlab', username, mockDefinition);
  return { context, provider: new MCPHubOAuthProvider('gitlab', context.config) };
};

describe('legacy personal access without refresh', () => {
  let original: ServerConfigWithName;
  beforeEach(() => {
    original = structuredClone(mockDefinition);
    mockDefinition.oauth!.authorizationEndpoint = 'https://login.example.com/authorize';
    mockDefinition.oauth!.tokenEndpoint = 'https://login.example.com/token';
  });
  afterEach(() => {
    delete mockDefinition.openapi;
    Object.assign(mockDefinition, original);
  });

  async function seed(expiry?: number) {
    const { context } = await provider('alice');
    await context.persistTokens('gitlab', {
      accessToken: 'legacy-access',
      refreshToken: 'legacy-refresh',
      accessTokenExpiresAt: expiry,
    });
    return provider('alice');
  }

  test.each(['streamable-http', 'sse', 'openapi'] as const)(
    'uses only the unexpired access token on the original %s destination',
    async (type) => {
      mockDefinition.type = type;
      if (type === 'openapi') {
        mockDefinition.url = undefined;
        mockDefinition.openapi = { url: 'https://api.example.com/schema' };
      }
      const expiry = Date.now() + 60000;
      const alice = await seed(expiry);
      const tokens = await alice.provider.tokens();
      expect(tokens?.access_token).toBe('legacy-access');
      expect(tokens?.refresh_token).toBeUndefined();
      expect(tokens?.issuer).toBeUndefined();
      expect((await request(relayApp()).get('/personal')).body.data.connected).toBe(true);
      expect(await (await provider('bob')).provider.tokens()).toBeUndefined();
      await alice.provider.saveTokens({ ...tokens!, issuer: 'https://login.example.com' });
      const restored = await provider('alice');
      expect(restored.context.version).toBe(alice.context.version);
      expect(restored.context.config.oauth.tokenIssuer).toBeUndefined();
      expect(restored.context.config.oauth.accessTokenExpiresAt).toBe(expiry);
      if (type === 'openapi') {
        await expect(restored.provider.openApiAccessToken()).resolves.toBe('legacy-access');
        await expect(restored.provider.openApiAccessToken('legacy-access')).rejects.toThrow();
      }
      jest.spyOn(Date, 'now').mockReturnValue(expiry);
      await expect(restored.provider.tokens()).rejects.toThrow();
      expect((await request(relayApp()).get('/personal')).body.data.connected).toBe(false);
      expect(tokenRequests).toHaveLength(0);
    },
  );

  test('preserves an encrypted metadata declaration without enabling SDK refresh', async () => {
    const oauth = mockDefinition.oauth!;
    delete oauth.authorizationEndpoint;
    delete oauth.tokenEndpoint;
    oauth.authorizationServerMetadata = {
      issuer: 'https://login.example.com',
      authorization_endpoint: 'https://login.example.com/authorize',
      token_endpoint: 'https://login.example.com/token',
      response_types_supported: ['code'],
    };
    const alice = await seed(Date.now() + 60000);
    expect((await alice.provider.tokens())?.access_token).toBe('legacy-access');
    await expect(auth(alice.provider, { serverUrl: mockDefinition.url!, fetchFn })).rejects.toThrow(
      'OAuth authorization required',
    );
    expect(tokenRequests).toHaveLength(0);
    expect((await provider('alice')).context.config.oauth.tokenIssuer).toBeUndefined();
  });

  test('does not extend eligibility to an HTTP resource', async () => {
    mockDefinition.url = 'http://gitlab.example/mcp';
    const alice = await seed(Date.now() + 60000);
    expect(await alice.provider.tokens()).toBeUndefined();
  });

  test.each([undefined, 0])('rejects missing or expired lifetime (%s)', async (expiry) => {
    await seed(expiry);
    expect((await request(relayApp()).get('/personal')).body.data.connected).toBe(false);
    expect(tokenRequests).toHaveLength(0);
  });

  test.each(['url', 'clientId', 'tokenEndpoint'] as const)('rejects a changed %s', async (key) => {
    await seed(Date.now() + 60000);
    if (key === 'url') mockDefinition.url = 'https://other.example.com/mcp';
    else mockDefinition.oauth![key] = 'https://other.example.com/new';
    expect(await (await provider('alice')).provider.tokens()).toBeUndefined();
    expect(tokenRequests).toHaveLength(0);
  });
});

test.each([0, 3600])('requires reauthorization for an unstamped legacy grant (%s)', async (expires_in) => {
  const alice = await provider('alice');
  await alice.context.persistTokens('gitlab', {
    accessToken: 'legacy',
    refreshToken: 'legacy-refresh',
    accessTokenExpiresAt: Date.now() + expires_in * 1000,
  });
  const restored = await provider('alice');
  if (expires_in) expect(await restored.provider.tokens()).toBeUndefined();
  else await expect(restored.provider.tokens()).rejects.toThrow();
  expect(tokenRequests).toHaveLength(0);
  expect(restored.context.config.oauth.tokenIssuer).toBeUndefined();
  const status = await request(relayApp()).get('/personal').expect(200);
  expect(status.body.data).toMatchObject({ connected: false, status: 'oauth_required' });
});

test('a different discovered issuer cannot renew a stored grant', async () => {
  const alice = await provider('alice');
  await alice.provider.saveTokens({
    issuer: 'https://previous.example',
    access_token: 'expired',
    refresh_token: 'previous-refresh',
    token_type: 'Bearer',
    expires_in: 0,
  });
  const restored = await provider('alice');
  await expect(restored.provider.tokens()).rejects.toThrow();
  expect(tokenRequests).toHaveLength(0);
});

test('persists the SDK issuer stamp even when tokens are unchanged', async () => {
  const alice = await provider('alice');
  const tokens = { access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer' };
  await alice.provider.saveTokens(tokens);
  await alice.provider.saveTokens({ ...tokens, issuer });
  expect(await (await provider('alice')).provider.tokens()).toMatchObject({ issuer });
});

test('explicit authorization works independently of initialize and isolates the pending flows', async () => {
  jest.mocked(createTransportFromConfig).mockImplementation(
    async (name, config) =>
      new StreamableHTTPClientTransport(new URL(config.url!), {
        authProvider: new MCPHubOAuthProvider(name, config),
        fetch: async (input, init) => {
          if (String(input) !== config.url) return fetchFn(input, init);
          const message = JSON.parse(String(init?.body));
          if (message.method === 'notifications/initialized')
            return new Response(null, { status: 202 });
          expect(message.method).toBe('initialize');
          return Response.json({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              serverInfo: { name: 'public-init', version: '1' },
            },
          });
        },
      }),
  );
  const [alice, bob] = await Promise.all(
    ['alice', 'bob'].map((user) => startPersonalOAuthFlow(mockDefinition, user)),
  );
  for (const flow of [alice, bob]) {
    const url = new URL(flow.authorizationUrl!);
    const pending = flow.context.config.oauth.pendingAuthorization!;
    expect(url.origin).toBe(issuer);
    expect(url.searchParams.get('resource')).toBe(mockDefinition.url);
    expect(url.searchParams.get('state')).toBe(pending.state);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pending.codeVerifier).toBeDefined();
    expect((await findPersonalOAuthFlow(pending.state!))?.username).toBe(flow.context.username);
  }
  expect(alice.authorizationUrl).not.toBe(bob.authorizationUrl);
  expect(alice.context.config.oauth.pendingAuthorization?.codeVerifier).not.toBe(
    bob.context.config.oauth.pendingAuthorization?.codeVerifier,
  );
  expect(tokenRequests).toHaveLength(0);
});

test('explicit authorization falls back to an initialize challenge advertising a custom metadata URL', async () => {
  const challengeMetadata = 'https://gitlab.example/oauth/resource-metadata';
  jest.mocked(createOAuthFetch).mockResolvedValue(async () => new Response(null, { status: 404 }));
  jest.mocked(createTransportFromConfig).mockImplementation(
    async (name, config, _, authorizationProvider) =>
      new StreamableHTTPClientTransport(new URL(config.url!), {
        authProvider: authorizationProvider ?? new MCPHubOAuthProvider(name, config),
        fetch: async (input, init) => {
          if (String(input) === config.url) {
            expect(JSON.parse(String(init?.body)).method).toBe('initialize');
            return new Response(null, {
              status: 401,
              headers: {
                'www-authenticate': `Bearer resource_metadata="${challengeMetadata}", scope="mcp"`,
              },
            });
          }
          if (String(input) === challengeMetadata)
            return Response.json({ resource: config.url, authorization_servers: [issuer] });
          return fetchFn(input, init);
        },
      }),
  );

  const flow = await startPersonalOAuthFlow(mockDefinition, 'alice');
  expect(new URL(flow.authorizationUrl!).origin).toBe(issuer);
  expect(flow.context.config.oauth.pendingAuthorization?.discoveryState?.resourceMetadataUrl).toBe(
    challengeMetadata,
  );
});

test.each([
  ['omits scope when metadata is silent', undefined, undefined, null],
  ['keeps the challenge scope', 'mcp', undefined, 'mcp'],
  [
    'keeps advertised offline access',
    undefined,
    ['openid', 'offline_access'],
    'openid offline_access',
  ],
])(
  'explicit authorization %s in registration and redirect',
  async (_name, challenge, advertised, expected) => {
    delete mockDefinition.oauth!.clientId;
    delete mockDefinition.oauth!.scopes;
    let registration: { scope?: string } | undefined;
    jest
      .mocked(createOAuthFetch)
      .mockResolvedValue(async () => new Response(null, { status: 404 }));
    jest.mocked(createTransportFromConfig).mockImplementation(
      async (name, config, _, authorizationProvider) =>
        new StreamableHTTPClientTransport(new URL(config.url!), {
          authProvider: authorizationProvider ?? new MCPHubOAuthProvider(name, config),
          fetch: async (input, init) => {
            const url = String(input);
            if (url === config.url)
              return new Response(null, {
                status: 401,
                headers: {
                  'www-authenticate': challenge ? `Bearer scope="${challenge}"` : 'Bearer',
                },
              });
            if (url === `${discoveredIssuer}/register`) {
              registration = JSON.parse(String(init?.body));
              return Response.json({ ...registration, client_id: 'registered' }, { status: 201 });
            }
            if (url.includes('.well-known') && !url.includes('oauth-protected-resource'))
              return Response.json({
                ...(await (await fetchFn(input, init)).json()),
                registration_endpoint: `${discoveredIssuer}/register`,
                scopes_supported: advertised,
              });
            return fetchFn(input, init);
          },
        }),
    );

    const flow = await startPersonalOAuthFlow(mockDefinition, 'alice');
    expect(new URL(flow.authorizationUrl!).searchParams.get('scope')).toBe(expected);
    expect(registration).toBeDefined();
    expect(registration!.scope ?? null).toBe(expected);
  },
);

test('the endpoint pair can start a replacement while failed discovery preserves the grant and state', async () => {
  issuer = 'https://login.example.com';
  Object.assign(mockDefinition.oauth!, {
    authorizationEndpoint: `${issuer}/authorize`,
    tokenEndpoint: `${issuer}/token`,
    authorizationParams: { access_type: 'offline', prompt: 'consent' },
  });
  const alice = await provider('alice');
  await alice.provider.saveTokens({
    issuer,
    access_token: 'existing-access',
    refresh_token: 'existing-refresh',
    token_type: 'Bearer',
  });
  const flow = await startPersonalOAuthFlow(mockDefinition, 'alice');
  const authorizationUrl = new URL(flow.authorizationUrl!);
  const state = authorizationUrl.searchParams.get('state')!;
  expect(authorizationUrl.origin).toBe(issuer);
  expect(authorizationUrl.searchParams.get('access_type')).toBe('offline');
  expect(authorizationUrl.searchParams.get('prompt')).toBe('consent');
  expect(requestedUrls).not.toContain(`${issuer}/.well-known/oauth-authorization-server`);
  expect(tokenRequests).toHaveLength(0);

  jest
    .mocked(createOAuthFetch)
    .mockResolvedValue(async () => Response.json({ resource: 'https://unrelated.example/mcp' }));
  await expect(startPersonalOAuthFlow(mockDefinition, 'alice')).rejects.toThrow(
    'does not match expected',
  );
  const restarted = await provider('alice');
  expect(restarted.context.config.oauth).toMatchObject({
    accessToken: 'existing-access',
    refreshToken: 'existing-refresh',
    pendingAuthorization: { state, authorizationUrl: authorizationUrl.href },
  });
});

test('a failed replacement callback preserves the active grant and consumes the state', async () => {
  issuer = 'https://login.example.com';
  mockDefinition.oauth!.authorizationEndpoint = `${issuer}/authorize`;
  mockDefinition.oauth!.tokenEndpoint = `${issuer}/token`;
  const alice = await provider('alice');
  await alice.provider.saveTokens({
    issuer,
    access_token: 'existing-access',
    refresh_token: 'existing-refresh',
    token_type: 'Bearer',
  });
  jest.mocked(createTransportFromConfig).mockImplementation(
    async (name, config) =>
      new StreamableHTTPClientTransport(new URL(config.url!), {
        authProvider: new MCPHubOAuthProvider(name, config),
        fetch: async (input, init) => {
          if (String(input) !== `${issuer}/token`) return fetchFn(input, init);
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        },
      }),
  );
  const started = await startPersonalOAuthFlow(mockDefinition, 'alice');
  const state = new URL(started.authorizationUrl!).searchParams.get('state')!;
  await expect(completePersonalOAuth(state, 'rejected-code')).rejects.toThrow('Unable to complete');
  const restarted = await provider('alice');
  expect(restarted.context.config.oauth).toMatchObject({
    accessToken: 'existing-access',
    refreshToken: 'existing-refresh',
  });
  expect(restarted.context.config.oauth.pendingAuthorization).toBeUndefined();
  await expect(completePersonalOAuth(state, 'rejected-code')).resolves.toBe(false);
});

test('changing authorization parameters applies to the next flow without replacing a personal grant', async () => {
  const alice = await provider('alice');
  await alice.provider.saveTokens({ access_token: 'existing-access', token_type: 'Bearer' });
  mockDefinition.oauth!.authorizationParams = { access_type: 'offline' };
  const started = await startPersonalOAuthFlow(mockDefinition, 'alice');
  expect(new URL(started.authorizationUrl!).searchParams.get('access_type')).toBe('offline');
  expect(started.context.config.oauth.accessToken).toBe('existing-access');
  mockDefinition.oauth!.authorizationParams = { prompt: 'select_account' };
  const next = await startPersonalOAuthFlow(mockDefinition, 'alice');
  expect(new URL(next.authorizationUrl!).searchParams.get('access_type')).toBeNull();
  expect(new URL(next.authorizationUrl!).searchParams.get('prompt')).toBe('select_account');
  expect(next.context.config.oauth.accessToken).toBe('existing-access');
});

test('configured prompt replaces the SDK-injected consent prompt for offline_access', async () => {
  issuer = 'https://login.example.com';
  mockDefinition.oauth!.authorizationServerMetadata = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['mcp', 'offline_access'],
  };

  const defaultFlow = await startPersonalOAuthFlow(mockDefinition, 'alice');
  const defaultUrl = new URL(defaultFlow.authorizationUrl!);
  expect(defaultUrl.searchParams.get('scope')).toBe('mcp offline_access');
  expect(defaultUrl.searchParams.getAll('prompt')).toEqual(['consent']);

  mockDefinition.oauth!.authorizationParams = { prompt: 'select_account' };
  const overriddenFlow = await startPersonalOAuthFlow(mockDefinition, 'alice');
  const overriddenUrl = new URL(overriddenFlow.authorizationUrl!);
  expect(overriddenUrl.searchParams.get('scope')).toBe('mcp offline_access');
  expect(overriddenUrl.searchParams.getAll('prompt')).toEqual(['select_account']);
});

test('#1432 persists absolute expiry and saves expiry-only changes', async () => {
  const a = await provider('alice');
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now);
  const save = jest.spyOn(a.context, 'persistTokens');
  const tokens = {
    issuer,
    access_token: 'opaque-alice',
    refresh_token: 'refresh-alice',
    token_type: 'Bearer',
    expires_in: 1,
  };
  await a.provider.saveTokens(tokens);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][1]).toEqual({
    tokenIssuer: issuer,
    accessToken: 'opaque-alice',
    accessTokenExpiresAt: now + 1000,
    refreshToken: 'refresh-alice',
    clearPendingAuthorization: false,
  });
  await a.provider.saveTokens({ ...tokens, expires_in: 3600 });
  expect(save).toHaveBeenCalledTimes(2);
  jest.spyOn(Date, 'now').mockReturnValue(now + 1100);
  const restarted = await provider('alice');
  expect(await restarted.provider.tokens()).toEqual({
    issuer,
    access_token: 'opaque-alice',
    refresh_token: 'refresh-alice',
    token_type: 'Bearer',
    expires_in: 3598,
  });
  expect(restarted.context.config.oauth.accessTokenExpiresAt).toBe(now + 3600_000);
});

test('#1432 concurrent providers share renewal, persist rotation, and isolate users', async () => {
  for (const username of ['alice', 'bob']) {
    const a = await provider(username);
    await a.provider.saveTokens({
      issuer,
      access_token: `old-${username}`,
      refresh_token: `refresh-${username}`,
      token_type: 'Bearer',
      expires_in: 0,
    });
  }
  jest.mocked(createOAuthFetch).mockResolvedValue(async (input, init) => {
    if (!String(input).endsWith('/token')) return fetchFn(input, init);
    const body = new URLSearchParams(String(init?.body));
    tokenRequests.push(body);
    const user = body.get('refresh_token')!.replace('refresh-', '');
    return Response.json({
      access_token: `new-${user}`,
      refresh_token: `rotated-${user}`,
      token_type: 'Bearer',
      expires_in: 3600,
    });
  });
  const [a, b, other] = await Promise.all([provider('alice'), provider('alice'), provider('bob')]);
  const [first, second, third] = await Promise.all([
    a.provider.tokens(),
    b.provider.tokens(),
    other.provider.tokens(),
  ]);
  expect(first?.access_token).toBe('new-alice');
  expect(second).toEqual(first);
  expect(third?.access_token).toBe('new-bob');
  expect(tokenRequests.map((body) => body.get('refresh_token')).sort()).toEqual([
    'refresh-alice',
    'refresh-bob',
  ]);
  expect((await provider('alice')).context.config.oauth.refreshToken).toBe('rotated-alice');
  expect((await provider('bob')).context.config.oauth.refreshToken).toBe('rotated-bob');
  await Promise.all([a.provider.tokens(), b.provider.tokens()]);
  expect(tokenRequests).toHaveLength(2);
});

test('#1432 disconnect during renewal rejects late persistence', async () => {
  const a = await provider('alice');
  await a.provider.saveTokens({
    issuer,
    access_token: 'old',
    refresh_token: 'refresh-alice',
    token_type: 'Bearer',
    expires_in: 0,
  });
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  jest.mocked(createOAuthFetch).mockResolvedValue(async (input, init) => {
    if (!String(input).endsWith('/token')) return fetchFn(input, init);
    started();
    await gate;
    return Response.json({
      access_token: 'late',
      refresh_token: 'rotated',
      token_type: 'Bearer',
      expires_in: 3600,
    });
  });
  const renewal = a.provider.tokens();
  const rejected = expect(renewal).rejects.toThrow('changed');
  await requested;
  await disconnectPersonalOAuth('gitlab', 'alice');
  release();
  await rejected;
  expect(await (await provider('alice')).provider.tokens()).toBeUndefined();
});

test('#1432 clears stale expiry on replacement and disconnect, preserving an omitted refresh token', async () => {
  const a = await provider('alice');
  await a.provider.saveTokens({
    issuer,
    access_token: 'old',
    refresh_token: 'refresh-alice',
    token_type: 'Bearer',
    expires_in: 3600,
  });
  await a.provider.saveTokens({ access_token: 'replacement', token_type: 'Bearer' });
  const restored = await provider('alice');
  expect(await restored.provider.tokens()).toEqual({
    issuer,
    access_token: 'replacement',
    refresh_token: 'refresh-alice',
    token_type: 'Bearer',
  });
  expect(restored.context.config.oauth.accessTokenExpiresAt).toBeUndefined();
  await a.context.clearOAuthData('gitlab', 'tokens');
  expect((await provider('alice')).context.config.oauth.accessTokenExpiresAt).toBeUndefined();
});

test.each([-1, Infinity, NaN])('#1432 rejects invalid expires_in=%s', async (expires_in) => {
  const a = await provider('alice');
  await expect(
    a.provider.saveTokens({ access_token: 'invalid', token_type: 'Bearer', expires_in }),
  ).rejects.toThrow('expiry');
  expect(await (await provider('alice')).provider.tokens()).toBeUndefined();
});

test('#1432 an expired token without a refresh grant is never returned', async () => {
  const a = await provider('alice');
  await a.provider.saveTokens({ access_token: 'expired', token_type: 'Bearer', expires_in: 0 });
  await expect(a.provider.tokens()).rejects.toThrow('expired');
  expect(tokenRequests).toHaveLength(0);
});

test('#1432 a failed renewal rejects concurrent callers and permits a later retry', async () => {
  const a = await provider('alice');
  await a.provider.saveTokens({ issuer, access_token: 'old', refresh_token: 'refresh-alice', token_type: 'Bearer', expires_in: 0 });
  jest.mocked(createOAuthFetch).mockRejectedValueOnce(new Error('token endpoint unavailable'));
  const results = await Promise.allSettled([a.provider.tokens(), a.provider.tokens()]);
  expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  expect(tokenRequests).toHaveLength(0);
  expect((await a.provider.tokens())?.access_token).toBe('token-alice');
  expect(tokenRequests).toHaveLength(1);
});

test.each([true, false])(
  '#1432 renews expired tokens before use; early revocation is not replayed (expired=%s)',
  async (expired) => {
    const a = await provider('alice');
    await a.provider.saveTokens({
      issuer,
      access_token: 'opaque-alice',
      refresh_token: 'refresh-alice',
      token_type: 'Bearer',
      expires_in: expired ? 0 : 3600,
    });
    const restarted = await provider('alice');
    const graphError = {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            status: 401,
            error: { code: 'InvalidAuthenticationToken', message: 'Access token rejected' },
          }),
        },
      ],
    };
    const headers: string[] = [];
    const upstream: typeof fetch = async (input, init) => {
      if (String(input) !== mockDefinition.url) return fetchFn(input, init);
      const message = JSON.parse(String(init?.body));
      headers.push(new Headers(init?.headers).get('authorization') || '');
      if (message.method === 'notifications/initialized')
        return new Response(null, { status: 202 });
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-graph', version: '1' },
            }
          : message.method === 'tools/list'
            ? { tools: [{ name: 'profile', inputSchema: { type: 'object' } }] }
            : new Headers(init?.headers).get('authorization') === 'Bearer token-alice'
              ? { content: [{ type: 'text', text: 'profile restored' }] }
              : graphError;
      return Response.json({ jsonrpc: '2.0', id: message.id, result });
    };
    const transport = new StreamableHTTPClientTransport(new URL(mockDefinition.url!), {
      authProvider: restarted.provider,
      fetch: restarted.context.wrapFetch(upstream),
    });
    const client = new LegacyMcpClient({ name: 'expiry-reproduction', version: '1' });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools).toHaveLength(1);
      if (expired) {
        expect(headers.every((header) => header === 'Bearer token-alice')).toBe(true);
      } else {
        for (let attempt = 0; attempt < 2; attempt++)
          expect(await client.callTool({ name: 'profile', arguments: {} })).toEqual(graphError);
        expect(tokenRequests).toHaveLength(0);
        expect(headers.every((header) => header === 'Bearer opaque-alice')).toBe(true);
        await expect(
          auth(restarted.provider, {
            serverUrl: mockDefinition.url!,
            fetchFn: restarted.context.wrapFetch(upstream),
          }),
        ).resolves.toBe('AUTHORIZED');
      }
      expect(tokenRequests).toHaveLength(1);
      expect(tokenRequests[0].get('refresh_token')).toBe('refresh-alice');
      expect((await (await provider('alice')).provider.tokens())?.access_token).toBe('token-alice');
      expect(await client.callTool({ name: 'profile', arguments: {} })).toEqual({
        content: [{ type: 'text', text: 'profile restored' }],
      });
    } finally {
      await client.close();
    }
  },
);

test.each([false, true])(
  'two SDK flows isolate PKCE, exchange and refresh with metadata override=%s',
  async (override) => {
    if (override) {
      issuer = 'https://login.example.com/tenant/v2.0';
      mockDefinition.oauth!.clientSecret = 'static-secret';
      mockDefinition.oauth!.authorizationServerMetadata = {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
        authorization_response_iss_parameter_supported: true,
      };
    }
    const a = await provider('alice');
    const b = await provider('bob');
    await Promise.all(
      [a, b].map((p) =>
        expect(auth(p.provider, { serverUrl: mockDefinition.url!, fetchFn })).rejects.toThrow(
          'OAuth authorization required',
        ),
      ),
    );
    const aPending = a.context.config.oauth.pendingAuthorization!;
    const bPending = b.context.config.oauth.pendingAuthorization!;
    const authorizationUrl = new URL(aPending.authorizationUrl!);
    expect(authorizationUrl.origin + authorizationUrl.pathname).toBe(`${issuer}/authorize`);
    expect(authorizationUrl.searchParams.get('resource')).toBe(mockDefinition.url);
    expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(aPending.issuer).toBe(issuer);
    expect(aPending.state).not.toBe(bPending.state);
    expect(aPending.codeVerifier).not.toBe(bPending.codeVerifier);
    expect((await findPersonalOAuthFlow(aPending.state!))?.username).toBe('alice');
    expect(JSON.stringify(jest.mocked(logger.log).mock.calls)).not.toContain(
      aPending.authorizationUrl,
    );
    const restartedA = await provider('alice');
    for (const [user, p] of [
      ['alice', restartedA],
      ['bob', b],
    ] as const) {
      await new StreamableHTTPClientTransport(new URL(mockDefinition.url!), {
        authProvider: p.provider,
        fetch: fetchFn,
      }).finishAuth(user, override ? issuer : undefined);
      expect((await p.provider.tokens())?.access_token).toBe(`token-${user}`);
    }
    expect(tokenRequests[0].get('code_verifier')).toBe(aPending.codeVerifier);
    expect(tokenRequests[1].get('code_verifier')).toBe(bPending.codeVerifier);
    expect(await findPersonalOAuthFlow(aPending.state!)).toBeUndefined();
    await expect(
      auth(restartedA.provider, { serverUrl: mockDefinition.url!, fetchFn }),
    ).resolves.toBe('AUTHORIZED');
    expect(tokenRequests[2].get('refresh_token')).toBe('refresh-alice');
    for (const request of tokenRequests) {
      expect(request.get('resource')).toBe(mockDefinition.url);
      if (override) expect(request.get('client_secret')).toBe('static-secret');
    }
    if (override) {
      expect(requestedUrls.filter((url) => url.includes('oauth-authorization-server'))).toEqual([]);
      expect(requestedUrls.filter((url) => url.endsWith('/token'))).toEqual(
        Array(3).fill(`${issuer}/token`),
      );
    }
    expect((await (await provider('bob')).provider.tokens())?.access_token).toBe('token-bob');
    expect(mockDefinition.oauth).not.toHaveProperty('accessToken');
    const persisted = fs.readFileSync(
      `${process.env.MCPHUB_SETTING_PATH}.credentials.json`,
      'utf8',
    );
    expect(persisted).not.toMatch(/token-alice|refresh-bob|codeVerifier/);
  },
);

test('disconnection rejects a late SDK token save and never restores the old binding', async () => {
  const a = await provider('alice');
  await a.provider.saveTokens({ access_token: 'old', token_type: 'Bearer' });
  await disconnectPersonalOAuth('gitlab', 'alice');
  await expect(
    a.provider.saveTokens({ access_token: 'late', token_type: 'Bearer' }),
  ).rejects.toThrow('changed');
  expect(await (await provider('alice')).provider.tokens()).toBeUndefined();
});

test('coalesces concurrent refresh requests for the same user binding', async () => {
  const a = await provider('alice');
  await a.provider.saveTokens({
    issuer,
    access_token: 'old',
    refresh_token: 'refresh-alice',
    token_type: 'Bearer',
  });
  const wrapped = a.context.wrapFetch(fetchFn);
  await Promise.all(
    [1, 2].map(() => auth(a.provider, { serverUrl: mockDefinition.url!, fetchFn: wrapped })),
  );
  expect(tokenRequests).toHaveLength(1);
  expect((await (await provider('alice')).provider.tokens())?.access_token).toBe('token-alice');
});

test('a failed refresh response does not poison subsequent refresh attempts', async () => {
  const a = await provider('alice');
  let calls = 0;
  const wrapped = a.context.wrapFetch(async () => {
    calls++;
    return new Response('', { status: calls === 1 ? 503 : 200 });
  });
  const request = {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'same-token' }),
  };
  expect((await wrapped(`${issuer}/token`, request)).status).toBe(503);
  expect((await wrapped(`${issuer}/token`, request)).status).toBe(200);
});

test('an active personal OAuth flow survives normalization of the default SSE type', async () => {
  const originalType = mockDefinition.type;
  try {
    delete mockDefinition.type;
    const a = await provider('alice');
    await a.provider.saveTokens({
      issuer,
      access_token: 'old',
      refresh_token: 'refresh-alice',
      token_type: 'Bearer',
    });
    Object.assign(mockDefinition, normalizeServerConfigForPersistence(mockDefinition));
    expect(mockDefinition.type).toBe('sse');
    await expect(auth(a.provider, { serverUrl: mockDefinition.url!, fetchFn })).resolves.toBe(
      'AUTHORIZED',
    );
    expect((await (await provider('alice')).provider.tokens())?.access_token).toBe('token-alice');
    expect(tokenRequests[0].get('refresh_token')).toBe('refresh-alice');
    mockDefinition.type = 'streamable-http';
    await expect(
      a.provider.saveTokens({ access_token: 'late', token_type: 'Bearer' }),
    ).rejects.toThrow('changed');
    expect(await (await provider('alice')).provider.tokens()).toBeUndefined();
  } finally {
    mockDefinition.type = originalType;
  }
});

test('explicit metadata preserves callback issuer validation before token exchange', async () => {
  mockDefinition.oauth!.authorizationServerMetadata = {
    issuer: 'https://login.example.com/tenant',
    authorization_endpoint: 'https://login.example.com/authorize',
    token_endpoint: 'https://login.example.com/token',
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  };
  const a = await provider('alice');
  await expect(auth(a.provider, { serverUrl: mockDefinition.url!, fetchFn })).rejects.toThrow(
    'OAuth authorization required',
  );
  const restarted = await provider('alice');
  const transport = new StreamableHTTPClientTransport(new URL(mockDefinition.url!), {
    authProvider: restarted.provider,
    fetch: fetchFn,
  });
  await expect(transport.finishAuth('alice')).rejects.toThrow(/iss/i);
  await expect(transport.finishAuth('alice', 'https://wrong.example.com')).rejects.toThrow(/iss/i);
  expect(tokenRequests).toHaveLength(0);
  expect(requestedUrls.some((url) => url.endsWith('/token'))).toBe(false);
});

test('explicit metadata does not bypass MCP resource validation', async () => {
  mockDefinition.oauth!.authorizationServerMetadata = {
    issuer: 'https://login.example.com',
    authorization_endpoint: 'https://login.example.com/authorize',
    token_endpoint: 'https://login.example.com/token',
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
  };
  const a = await provider('alice');
  await expect(
    auth(a.provider, {
      serverUrl: mockDefinition.url!,
      fetchFn: async () => Response.json({ resource: 'https://unrelated.example/mcp' }),
    }),
  ).rejects.toThrow('does not match expected');
  expect(tokenRequests).toHaveLength(0);
});

test('database mode rejects personal OAuth without a persistent key before storing a flow', async () => {
  process.env.USE_DB = 'true';
  delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  const alice = await provider('alice');
  await expect(auth(alice.provider, { serverUrl: mockDefinition.url!, fetchFn })).rejects.toThrow(
    'MCPHUB_CREDENTIAL_ENCRYPTION_KEY',
  );
  expect(await new CredentialBindingDaoImpl().get('gitlab', 'alice')).toBeNull();
  expect(fs.existsSync(`${process.env.MCPHUB_SETTING_PATH}.credentials.key`)).toBe(false);
});

const relayApp = () => {
  const app = express();
  app.get('/oauth/relay/:name', mcpConnectionRateLimiter, handleOAuthRelay);
  app.get('/personal', authenticatedRouteRateLimiter, (req, res) => {
    Object.assign(req, { user: { username: 'alice', isAdmin: false }, params: { name: 'gitlab' } });
    return managePersonalOAuth(req, res);
  });
  return app;
};
test('status never replays another browser’s pending link and a fresh POST can restart', async () => {
  const app = relayApp();
  app.post('/personal', authenticatedRouteRateLimiter, (req, res) => {
    Object.assign(req, { user: { username: 'alice' }, params: { name: 'gitlab' } });
    return managePersonalOAuth(req, res);
  });
  const first = await request(app).post('/personal').expect(200);
  expect(first.body.data.authorizationUrl).toBeTruthy();
  const status = await request(app).get('/personal').expect(200);
  expect(status.body.data.authorizationUrl).toBeUndefined();
  expect((await provider('alice')).context.authorizationUrl).toBeUndefined();
  const next = await request(app).post('/personal').expect(200);
  expect(next.body.data.authorizationUrl).toBeTruthy();
  expect(next.body.data.authorizationUrl).not.toBe(first.body.data.authorizationUrl);
  expect(next.headers['set-cookie']).not.toEqual(first.headers['set-cookie']);
});

const startRelay = async (username = 'alice') => {
  mockDefinition.oauth!.redirectUri = 'https://hub.example/base/oauth/callback';
  mockDefinition.oauth!.authorizationRelay = {
    allowedRedirectOrigins: ['https://login.example.com'],
  };
  mockDefinition.oauth!.authorizationServerMetadata = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  };
  const p = await provider(username);
  await expect(auth(p.provider, { serverUrl: mockDefinition.url!, fetchFn })).rejects.toThrow(
    'OAuth authorization required',
  );
  return p;
};
const relayPath = (state: string, name = 'gitlab') =>
  `/oauth/relay/${name}?state=${encodeURIComponent(state)}`;

test('relay supports two users, recovery, callback consumption, broker exchange, refresh and MCP access', async () => {
  const alice = await startRelay();
  const bob = await startRelay('bob');
  const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const original = new URL(String(input));
    expect(original.origin).toBe(issuer);
    expect(original.searchParams.get('resource')).toBe(mockDefinition.url);
    expect(original.searchParams.get('code_challenge_method')).toBe('S256');
    expect(init?.redirect).toBe('manual');
    expect(init?.headers).toEqual({ Accept: 'text/html' });
    const destination = new URL('https://login.example.com/authorize');
    // Model broker transformations without implementing them in MCPHub.
    destination.searchParams.set('state', original.searchParams.get('state')!);
    destination.searchParams.set('redirect_uri', original.searchParams.get('redirect_uri')!);
    destination.searchParams.set('code_challenge', 'broker-owned-challenge');
    return new Response(null, {
      status: 302,
      headers: { Location: destination.toString(), 'Set-Cookie': 'private=secret' },
    });
  });
  jest.mocked(createTransportFromConfig).mockImplementation(
    async (name, config) =>
      new StreamableHTTPClientTransport(new URL(mockDefinition.url!), {
        authProvider: new MCPHubOAuthProvider(name, config),
        fetch: fetchFn,
      }),
  );
  const api = await request(relayApp()).get('/personal').expect(200);
  expect(api.body.data.authorizationUrl).toBeUndefined();
  const publicUrl = new URL(buildPersonalOAuthAuthorizationUrl('gitlab', alice.context)!);
  expect(publicUrl.origin + publicUrl.pathname).toBe('https://hub.example/base/oauth/relay/gitlab');
  expect(publicUrl.searchParams.get('state')).toBe(
    alice.context.config.oauth.pendingAuthorization!.state,
  );
  for (const [username, p] of [
    ['alice', alice],
    ['bob', bob],
  ] as const) {
    const pending = p.context.config.oauth.pendingAuthorization!;
    const response = await request(relayApp()).get(relayPath(pending.state!)).expect(302);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(new URL(response.headers.location).searchParams.get('state')).toBe(pending.state);
    await expect(
      completePersonalOAuth(pending.state!, username, 'https://wrong.example'),
    ).rejects.toThrow('issuer');
    expect(await completePersonalOAuth(pending.state!, username, issuer)).toBe(true);
    expect(await completePersonalOAuth(pending.state!, username, issuer)).toBe(false);
    await request(relayApp()).get(relayPath(pending.state!)).expect(400);
    expect(tokenRequests.at(-1)!.get('code_verifier')).toBe(pending.codeVerifier);
    const recovered = await provider(username);
    await expect(
      auth(recovered.provider, { serverUrl: mockDefinition.url!, fetchFn }),
    ).resolves.toBe('AUTHORIZED');
    expect(tokenRequests.at(-1)!.get('refresh_token')).toBe(`refresh-${username}`);
    // Exercise an authenticated SDK MCP request after refresh.
    const mcpFetch: typeof fetch = async (_input, init) => {
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer token-${username}`);
      return new Response(null, { status: 202 });
    };
    const transport = new StreamableHTTPClientTransport(new URL(mockDefinition.url!), {
      authProvider: recovered.provider,
      fetch: mcpFetch,
    });
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await transport.close();
  }
  expect(fetchSpy).toHaveBeenCalledTimes(2);
  expect(requestedUrls.filter((url) => url.endsWith('/token'))).toEqual(
    Array(4).fill(`${issuer}/token`),
  );
});

test.each(['expired', 'changed', 'disconnected', 'wrong-connector', 'non-admin'])(
  'relay rejects %s flows before contacting broker',
  async (kind) => {
    const p = await startRelay();
    const state = p.context.config.oauth.pendingAuthorization!.state!;
    if (kind === 'expired')
      await p.context.updatePendingAuthorization('gitlab', { createdAt: Date.now() - 600_001 });
    if (kind === 'changed')
      mockDefinition.oauth!.authorizationServerMetadata!.token_endpoint += '/changed';
    if (kind === 'disconnected') await disconnectPersonalOAuth('gitlab', 'alice');
    if (kind === 'non-admin') mockDefinition.owner = 'alice';
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    await request(relayApp())
      .get(relayPath(state, kind === 'wrong-connector' ? 'other' : 'gitlab'))
      .expect(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  },
);

test.each([
  [200, 'https://login.example.com/authorize'],
  [302, 'https://evil.example/authorize'],
  [302, 'http://login.example.com/authorize'],
  [302, 'https://user:secret@login.example.com/authorize'],
  [302, '/internal/next'],
  [302, 'https://login.example.com/' + 'a'.repeat(8200)],
  [302, ''],
])('relay rejects unsupported broker response %s %s', async (status, location) => {
  const p = await startRelay();
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status, headers: { Location: location } }));
  const result = await request(relayApp())
    .get(relayPath(p.context.config.oauth.pendingAuthorization!.state!))
    .expect(400);
  expect(result.text).not.toContain(location || 'private=secret');
});

test('relay rejects disconnect racing an upstream response and hides broker failures', async () => {
  const p = await startRelay();
  const state = p.context.config.oauth.pendingAuthorization!.state!;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    await disconnectPersonalOAuth('gitlab', 'alice');
    return new Response(null, {
      status: 302,
      headers: { Location: 'https://login.example.com/authorize' },
    });
  });
  await request(relayApp()).get(relayPath(state)).expect(400);
  const next = await startRelay();
  jest.mocked(fetch).mockRejectedValue(new Error('secret authorization URL'));
  const result = await request(relayApp())
    .get(relayPath(next.context.config.oauth.pendingAuthorization!.state!))
    .expect(400);
  expect(result.text).not.toContain('secret');
});

test('relay rejects a stored authorization URL outside the declared broker endpoint', async () => {
  const p = await startRelay();
  const pending = p.context.config.oauth.pendingAuthorization!;
  await p.context.updatePendingAuthorization('gitlab', {
    authorizationUrl: `http://other.internal/authorize?state=${pending.state}`,
  });
  const fetchSpy = jest.spyOn(globalThis, 'fetch');
  await request(relayApp()).get(relayPath(pending.state!)).expect(400);
  expect(fetchSpy).not.toHaveBeenCalled();
});

test.each(['/oauth/relay/gitlab', '/oauth/relay/gitlab?state=forged', '/oauth/relay/gitlab?state=a&state=b'])(
  'relay rejects missing or invalid flows: %s', async (path) => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    await request(relayApp()).get(path).expect(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  },
);


test('#1432 invalid_grant clears rejected credentials and prepares authorization', async () => {
  const a = await provider('alice');
  await a.provider.saveTokens({ issuer, access_token: 'expired', refresh_token: 'rejected', token_type: 'Bearer', expires_in: 0 });
  let refreshes = 0;
  jest.mocked(createOAuthFetch).mockResolvedValue(async (input, init) => {
    if (!String(input).endsWith('/token')) return fetchFn(input, init);
    refreshes++;
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  });
  await expect(a.provider.tokens()).rejects.toThrow();
  expect(refreshes).toBe(1);
  expect(await a.provider.tokens()).toBeUndefined();
  const restored = await provider('alice');
  expect(await restored.provider.tokens()).toBeUndefined();
  expect(restored.context.config.oauth.refreshToken).toBeUndefined();
  expect(restored.context.authorizationUrl).toBeDefined();
});

test('OpenAPI personal OAuth exchanges PKCE codes and uses isolated, rotated tokens over HTTP', async () => {
  const originalDefinition = structuredClone(mockDefinition);
  const app = express();
  const challenges = new Map<string, string>();
  const refreshes: string[] = [];
  app.get('/authorize', (req, res) => {
    const username = String(req.query.user);
    challenges.set(username, String(req.query.code_challenge));
    const callback = new URL(String(req.query.redirect_uri));
    callback.searchParams.set('state', String(req.query.state));
    callback.searchParams.set('code', username);
    res.redirect(callback.href);
  });
  app.post('/token', express.urlencoded({ extended: false }), (req, res) => {
    const { code, code_verifier, grant_type, refresh_token } = req.body;
    if (grant_type === 'authorization_code') {
      if (createHash('sha256').update(code_verifier).digest('base64url') !== challenges.get(code)) {
        res.status(400).json({ error: 'invalid_grant' });
        return;
      }
      res.json({
        access_token: 'initial-' + code,
        refresh_token: 'refresh-' + code,
        token_type: 'Bearer',
        ...(code === 'alice' ? { expires_in: 1 } : {}),
      });
      return;
    }
    refreshes.push(refresh_token);
    const username = refresh_token.slice('refresh-'.length);
    res.json({
      access_token: 'renewed-' + username,
      ...(username === 'alice' ? { refresh_token: 'rotated-alice' } : {}),
      token_type: 'Bearer',
      expires_in: 3600,
    });
  });
  app.post('/personal/:name', authenticatedRouteRateLimiter, (req, res) => {
    Object.assign(req, { user: { username: req.header('x-test-user') } });
    return managePersonalOAuth(req, res);
  });
  app.get('/oauth/callback', mcpConnectionRateLimiter, handleOAuthCallback);
  app.get('/me', (req, res) => {
    const authorization = req.header('authorization');
    if (authorization === 'Bearer initial-bob') return res.sendStatus(401);
    res.json({ authorization });
  });
  app.get('/openapi.json', (req, res) => {
    if (req.header('authorization')) return res.sendStatus(400);
    res.json({
      openapi: '3.0.3',
      info: { title: 'Test API', version: '1' },
      paths: { '/me': { get: { operationId: 'me', responses: { 200: { description: 'OK' } } } } },
    });
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) =>
      server.once('listening', resolve).once('error', reject),
    );
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    const origin = `http://127.0.0.1:${address.port}`;
    Object.assign(mockDefinition, {
      type: 'openapi',
      url: undefined,
      owner: 'admin',
      openapi: { url: origin + '/openapi.json' },
      oauth: {
        identityMode: 'personal',
        clientId: 'test-client',
        authorizationEndpoint: origin + '/authorize',
        tokenEndpoint: origin + '/token',
        redirectUri: origin + '/oauth/callback',
        authorizationParams: { access_type: 'offline', prompt: 'consent' },
      },
    });
    jest
      .mocked(createOAuthFetch)
      .mockImplementation(
        jest.requireActual('../../src/services/oauthClientRegistration.js').createOAuthFetch,
      );
    const http = request(server);
    const clients = [];
    for (const username of ['alice', 'bob']) {
      const started = await http.post('/personal/gitlab').set('x-test-user', username).expect(200);
      const url = new URL(started.body.data.authorizationUrl);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('access_type')).toBe('offline');
      expect(url.searchParams.get('prompt')).toBe('consent');
      url.searchParams.set('user', username);
      const authorized = await http.get(url.pathname + url.search).expect(302);
      const callback = new URL(authorized.headers.location);
      const cookie = started.headers['set-cookie'][0].split(';')[0];
      await http.get(callback.pathname + callback.search).expect(400);
      await http.get(callback.pathname + callback.search).set('Cookie', cookie).expect(200);
      await http.get(callback.pathname + callback.search).expect(400);

      const auth = await provider(username);
      const client = new OpenAPIClient(auth.context.config, {
        getPersonalAccessToken: auth.provider.openApiAccessToken.bind(auth.provider),
      });
      await client.initialize();
      clients.push(client);
    }
    const alice = await provider('alice');
    jest
      .spyOn(Date, 'now')
      .mockReturnValue(alice.context.config.oauth.accessTokenExpiresAt! + 1000);
    await expect(
      Promise.all([
        clients[0].callTool('me', {}),
        clients[0].callTool('me', {}),
        clients[1].callTool('me', {}),
      ]),
    ).resolves.toEqual([
      { authorization: 'Bearer renewed-alice' },
      { authorization: 'Bearer renewed-alice' },
      { authorization: 'Bearer renewed-bob' },
    ]);
    expect(refreshes.sort()).toEqual(['refresh-alice', 'refresh-bob']);
    expect((await provider('alice')).context.config.oauth.refreshToken).toBe('rotated-alice');
    expect((await provider('bob')).context.config.oauth.refreshToken).toBe('refresh-bob');

    const getPersonalAccessToken = jest.fn();
    const client = new OpenAPIClient(
      { ...mockDefinition, oauth: { ...mockDefinition.oauth, resource: 'https://other.example' } },
      { getPersonalAccessToken },
    );
    await client.initialize();
    await expect(client.callTool('me', {})).rejects.toThrow(
      'outside the personal OAuth API origin',
    );
    expect(getPersonalAccessToken).not.toHaveBeenCalled();
  } finally {
    delete mockDefinition.openapi;
    Object.assign(mockDefinition, originalDefinition);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test.each([true, false])(
  'OpenAPI code exchange and refresh honor the non-loopback HTTP exception (%s)',
  async (allowInsecureTokenEndpoint) => {
    const originalDefinition = structuredClone(mockDefinition);
    try {
      Object.assign(mockDefinition, {
        type: 'openapi',
        url: undefined,
        openapi: { url: 'https://api.example.com/openapi.json' },
        oauth: {
          identityMode: 'personal',
          clientId: 'client',
          authorizationEndpoint: issuer + '/authorize',
          tokenEndpoint: issuer + '/token',
          allowInsecureTokenEndpoint,
        },
      });
      const alice = await provider('alice');
      await alice.provider.startOpenApiAuthorization();
      const callback = await provider('alice');
      const exchange = callback.provider.finishOpenApiAuthorization('alice');
      if (allowInsecureTokenEndpoint) {
        await expect(exchange).resolves.toBeUndefined();
        expect(tokenRequests[0].get('grant_type')).toBe('authorization_code');
      } else {
        await expect(exchange).rejects.toThrow('Refusing to send credentials');
        expect(tokenRequests).toHaveLength(0);
      }

      const seed = await provider('alice');
      await seed.context.persistTokens('gitlab', {
        tokenIssuer: issuer,
        accessToken: 'expired',
        accessTokenExpiresAt: Date.now() - 1000,
        refreshToken: 'refresh-alice',
      });
      const refresh = (await provider('alice')).provider.openApiAccessToken();
      if (allowInsecureTokenEndpoint) {
        await expect(refresh).resolves.toBe('token-alice');
        expect(tokenRequests.map((body) => body.get('grant_type'))).toEqual([
          'authorization_code',
          'refresh_token',
        ]);
      } else {
        await expect(refresh).rejects.toThrow('Refusing to send credentials');
        expect(tokenRequests).toHaveLength(0);
      }
    } finally {
      delete mockDefinition.openapi;
      Object.assign(mockDefinition, originalDefinition);
    }
  },
);
