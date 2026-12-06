import type { ServerConfig, ServerInfo } from '../../src/types/index.js';

const storedServers = new Map<string, ServerConfig>();
const runtimeServers = new Map<string, ServerInfo>();

const mockServerDao = {
  findById: jest.fn(async (name: string) => {
    const config = storedServers.get(name);
    return config ? { name, ...structuredClone(config) } : null;
  }),
  update: jest.fn(async (name: string, patch: Partial<ServerConfig>) => {
    const existing = storedServers.get(name);
    if (!existing) return null;
    const next = { ...structuredClone(existing), ...structuredClone(patch) };
    storedServers.set(name, next);
    return { name, ...structuredClone(next) };
  }),
};

const mockSystemConfigDao = {
  get: jest.fn(async () => ({ install: { baseUrl: 'https://hub.example.com' } })),
};

const mockUserDao = {
  findByUsername: jest.fn(async () => ({ isAdmin: true })),
};

const mockCreateOAuthFetch = jest.fn();

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => mockServerDao),
  getSystemConfigDao: jest.fn(() => mockSystemConfigDao),
  getUserDao: jest.fn(() => mockUserDao),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getUserDao: jest.fn(() => mockUserDao),
}));

jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  getRegisteredClient: jest.fn(() => undefined),
  removeRegisteredClient: jest.fn(),
  initializeOAuthForServer: jest.fn(),
  fetchScopesFromServer: jest.fn(),
  createOAuthFetch: mockCreateOAuthFetch,
}));

jest.mock('../../src/services/serverConfigEnvironment.js', () => ({
  expandServerConfig: jest.fn(async (config: ServerConfig) => config),
}));

jest.mock('../../src/services/mcpService.js', () => ({
  getServerByName: jest.fn((name: string) => runtimeServers.get(name)),
  resetServerOAuthConnection: jest.fn((name: string) => {
    const info = runtimeServers.get(name);
    if (!info) return false;
    info.status = 'oauth_required';
    info.oauth = undefined;
    return true;
  }),
  reconnectServer: jest.fn(async (name: string) => {
    // Simulate an upstream MCP server (e.g. Google Workspace MCP) that accepts
    // unauthenticated initialize / tools/list with HTTP 200 instead of 401.
    const info = runtimeServers.get(name);
    if (info) {
      info.status = 'connected';
      info.oauth = undefined;
    }
  }),
}));

import { disconnectUpstreamOAuth } from '../../src/services/upstreamOAuthDisconnectService.js';

describe('Shared OAuth disconnect integration (unauthenticated upstream connect)', () => {
  const resourceUrl = 'https://sheets.googleapis.com/mcp';
  const issuer = 'https://accounts.google.com';

  beforeEach(() => {
    jest.clearAllMocks();
    storedServers.clear();
    runtimeServers.clear();

    mockCreateOAuthFetch.mockResolvedValue(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === 'https://sheets.googleapis.com/.well-known/oauth-protected-resource/mcp') {
          return Response.json({
            resource: resourceUrl,
            authorization_servers: [issuer],
          });
        }
        if (url === `${issuer}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer,
            authorization_endpoint: `${issuer}/o/oauth2/v2/auth`,
            token_endpoint: `${issuer}/token`,
            registration_endpoint: `${issuer}/register`,
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
          });
        }
        if (url === `${issuer}/register` && init?.method === 'POST') {
          return Response.json(
            {
              client_id: 'dcr-client-id',
              client_secret: 'dcr-client-secret',
              redirect_uris: ['https://hub.example.com/oauth/callback'],
              scope: 'https://www.googleapis.com/auth/spreadsheets',
            },
            { status: 201 },
          );
        }
        return new Response(null, { status: 404 });
      },
    );
  });

  it('starts a fresh shared authorization URL after scope=tokens disconnect when reconnect stays connected', async () => {
    const initialConfig: ServerConfig = {
      type: 'streamable-http',
      url: resourceUrl,
      owner: 'admin',
      oauth: {
        clientId: 'google-client-id',
        clientSecret: 'google-client-secret',
        accessToken: 'stale-access-token',
        refreshToken: 'stale-refresh-token',
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
        authorizationParams: { access_type: 'offline', prompt: 'consent' },
      },
    };
    storedServers.set('google-sheets', initialConfig);
    runtimeServers.set('google-sheets', {
      name: 'google-sheets',
      status: 'connected',
      tools: [],
      prompts: [],
      resources: [],
      createTime: Date.now(),
      config: structuredClone(initialConfig),
    });

    const result = await disconnectUpstreamOAuth('google-sheets', { scope: 'tokens' });

    expect(result).toEqual({
      success: true,
      scope: 'tokens',
      revoked: { attempted: 0, succeeded: 0, failed: 0 },
    });

    const info = runtimeServers.get('google-sheets')!;
    expect(info.status).toBe('oauth_required');
    expect(info.oauth?.authorizationUrl).toBeDefined();
    expect(info.oauth?.state).toBeDefined();

    const authUrl = new URL(info.oauth!.authorizationUrl!);
    expect(authUrl.origin).toBe(issuer);
    expect(authUrl.pathname).toBe('/o/oauth2/v2/auth');
    expect(authUrl.searchParams.get('client_id')).toBe('google-client-id');
    expect(authUrl.searchParams.get('access_type')).toBe('offline');
    expect(authUrl.searchParams.get('prompt')).toBe('consent');
    expect(authUrl.searchParams.get('state')).toBe(info.oauth!.state);

    const persisted = storedServers.get('google-sheets')!;
    expect(persisted.oauth?.accessToken).toBeUndefined();
    expect(persisted.oauth?.refreshToken).toBeUndefined();
    expect(persisted.oauth?.pendingAuthorization).toMatchObject({
      authorizationUrl: authUrl.href,
      state: info.oauth!.state,
      issuer,
    });
    expect(persisted.oauth?.pendingAuthorization?.codeVerifier).toBeTruthy();
  });

  it('persists dynamically registered shared client credentials alongside pendingAuthorization on scope=all disconnect', async () => {
    const initialConfig: ServerConfig = {
      type: 'streamable-http',
      url: resourceUrl,
      owner: 'admin',
      oauth: {
        clientId: 'old-dcr-client',
        clientSecret: 'old-dcr-secret',
        accessToken: 'stale-access-token',
        dynamicRegistration: { enabled: true },
      },
    };
    storedServers.set('dcr-sheets', initialConfig);
    runtimeServers.set('dcr-sheets', {
      name: 'dcr-sheets',
      status: 'connected',
      tools: [],
      prompts: [],
      resources: [],
      createTime: Date.now(),
      config: structuredClone(initialConfig),
    });

    const result = await disconnectUpstreamOAuth('dcr-sheets', { scope: 'all' });

    expect(result.success).toBe(true);
    const info = runtimeServers.get('dcr-sheets')!;
    expect(info.status).toBe('oauth_required');
    expect(info.oauth?.authorizationUrl).toBeDefined();

    const authUrl = new URL(info.oauth!.authorizationUrl!);
    expect(authUrl.searchParams.get('client_id')).toBe('dcr-client-id');

    const persisted = storedServers.get('dcr-sheets')!;
    expect(persisted.oauth?.clientId).toBe('dcr-client-id');
    expect(persisted.oauth?.clientSecret).toBe('dcr-client-secret');
    expect(persisted.oauth?.pendingAuthorization?.state).toBe(info.oauth!.state);
    expect(persisted.oauth?.pendingAuthorization?.codeVerifier).toBeTruthy();
  });
});
