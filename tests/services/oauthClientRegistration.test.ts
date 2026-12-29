// Mock openid-client before importing the service
const mockDiscovery = jest.fn();
const mockDynamicClientRegistration = jest.fn();
const mockCustomFetch = Symbol('customFetch');
const mockFindByUsername = jest.fn();

jest.mock('openid-client', () => ({
  discovery: mockDiscovery,
  customFetch: mockCustomFetch,
  dynamicClientRegistration: mockDynamicClientRegistration,
  ClientSecretPost: jest.fn(() => jest.fn()),
  None: jest.fn(() => jest.fn()),
  calculatePKCECodeChallenge: jest.fn(),
  randomPKCECodeVerifier: jest.fn(),
  buildAuthorizationUrl: jest.fn(),
  authorizationCodeGrant: jest.fn(),
  refreshTokenGrant: jest.fn(),
}));

jest.mock('../../src/services/oauthSettingsStore.js', () => ({
  loadServerConfig: jest.fn(),
  mutateOAuthSettings: jest.fn(),
  persistClientCredentials: jest.fn(),
  persistTokens: jest.fn(),
}));

jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: jest.fn(),
  getUserDao: jest.fn(() => ({ findByUsername: mockFindByUsername })),
}));

import {
  mutateOAuthSettings,
  persistClientCredentials,
} from '../../src/services/oauthSettingsStore.js';
import { getSystemConfigDao } from '../../src/dao/index.js';
import {
  fetchProtectedResourceMetadata,
  getAuthorizationUrl,
  initializeOAuthForServer,
  parseWWWAuthenticateHeader,
  registerClient,
  refreshAccessToken,
  removeRegisteredClient,
} from '../../src/services/oauthClientRegistration.js';
import { UnsafeUrlError } from '../../src/utils/ssrf.js';
import * as client from 'openid-client';
import type { ServerConfig } from '../../src/types/index.js';
import { auth } from '@modelcontextprotocol/client';
import { MCPHubOAuthProvider } from '../../src/services/mcpOAuthProvider.js';

test.each([undefined, 'https://previous.example'])(
  'rejects a shared refresh without a matching stored issuer (%s)',
  async (tokenIssuer) => {
    const config = {
      serverMetadata: () => ({ issuer: 'https://current.example' }),
    } as client.Configuration;
    await expect(
      refreshAccessToken(
        'shared',
        { oauth: { tokenIssuer, refreshToken: 'refresh' } },
        { config, clientId: 'client', metadata: {} },
        'refresh',
      ),
    ).rejects.toThrow('issuer');
    expect(client.refreshTokenGrant).not.toHaveBeenCalled();
  },
);

describe('registerClient redirect URI handling', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .mocked(persistClientCredentials)
      .mockResolvedValue({ oauth: { clientId: 'registered-client' } });
    removeRegisteredClient('notion');
    process.env = { ...originalEnv };
    delete process.env.INSTALL_BASE_URL;
    mockFindByUsername.mockResolvedValue(undefined);
    mockDiscovery.mockResolvedValue({});
    mockDynamicClientRegistration.mockResolvedValue({
      clientMetadata: () => ({
        client_id: 'registered-client',
        client_secret: 'registered-secret',
      }),
      serverMetadata: () => ({
        authorization_endpoint: 'https://issuer.example.com/authorize',
        token_endpoint: 'https://issuer.example.com/token',
      }),
    });
  });

  it('leaves explicit metadata registration to the SDK instead of discovering another issuer', async () => {
    const result = await initializeOAuthForServer('notion', {
      url: 'https://private.example/mcp',
      oauth: {
        dynamicRegistration: { enabled: true, issuer: 'https://legacy.example' },
        authorizationServerMetadata: {
          issuer: 'https://as.example.com',
          authorization_endpoint: 'https://as.example.com/authorize',
          token_endpoint: 'https://as.example.com/token',
          response_types_supported: ['code'],
        },
      },
    });
    expect(result).toBeNull();
    expect(mockDiscovery).not.toHaveBeenCalled();
    expect(mockDynamicClientRegistration).not.toHaveBeenCalled();
  });

  it('reads issuer scopes from oauth-authorization-server first, like the SDK', async () => {
    (getSystemConfigDao as jest.Mock).mockReturnValue({ get: jest.fn().mockResolvedValue({}) });
    mockDiscovery.mockImplementation(async (_s, _c, _m, _a, options) => ({
      serverMetadata: () => ({
        scopes_supported: options.algorithm === 'oauth2' ? ['openid', 'offline_access'] : [],
      }),
    }));
    await initializeOAuthForServer('notion', {
      url: 'https://mcp.example.com/mcp',
      oauth: {
        dynamicRegistration: { enabled: true, issuer: 'https://issuer.example.com' },
        redirectUri: 'https://hub.example.com/oauth/callback',
      },
    });
    expect(mockDynamicClientRegistration.mock.calls[0][1].scope).toBe('openid offline_access');
  });

  it('falls back to openid-configuration when the OAuth metadata document is missing', async () => {
    (getSystemConfigDao as jest.Mock).mockReturnValue({ get: jest.fn().mockResolvedValue({}) });
    mockDiscovery.mockImplementation(async (_s, _c, _m, _a, options) => {
      if (options.algorithm === 'oauth2') throw new Error('404');
      return { serverMetadata: () => ({ scopes_supported: ['openid', 'offline_access'] }) };
    });
    await initializeOAuthForServer('notion', {
      url: 'https://mcp.example.com/mcp',
      oauth: {
        dynamicRegistration: { enabled: true, issuer: 'https://issuer.example.com' },
        redirectUri: 'https://hub.example.com/oauth/callback',
      },
    });
    expect(mockDynamicClientRegistration.mock.calls[0][1].scope).toBe('openid offline_access');
  });

  it.each([
    ['the OAuth document', false, 'https://issuer.example.com/register', 'oauth2'],
    ['the OIDC document', true, 'https://issuer.example.com/register', 'oidc'],
    ['the library default without a registration endpoint', false, undefined, undefined],
  ])('registers using %s', async (_name, oauthMissing, registration_endpoint, algorithm) => {
    (getSystemConfigDao as jest.Mock).mockReturnValue({ get: jest.fn().mockResolvedValue({}) });
    mockDiscovery.mockImplementation(async (_s, _c, _m, _a, options) => {
      if (oauthMissing && options.algorithm === 'oauth2') throw new Error('404');
      const scopes_supported = ['openid', 'offline_access'];
      return { serverMetadata: () => ({ scopes_supported, registration_endpoint }) };
    });
    await initializeOAuthForServer('notion', {
      url: 'https://mcp.example.com/mcp',
      oauth: {
        dynamicRegistration: { enabled: true, issuer: 'https://issuer.example.com' },
        redirectUri: 'https://hub.example.com/oauth/callback',
      },
    });
    expect(mockDynamicClientRegistration.mock.calls[0][3].algorithm).toBe(algorithm);
  });

  it('registers at startup with the scope the SDK later requests for that client ID', async () => {
    const issuer = 'https://issuer.example.com';
    const scopes_supported = ['openid', 'offline_access'];
    (getSystemConfigDao as jest.Mock).mockReturnValue({ get: jest.fn().mockResolvedValue({}) });
    mockDiscovery.mockResolvedValue({ serverMetadata: () => ({ scopes_supported }) });
    const config: ServerConfig = {
      url: 'https://mcp.example.com/mcp',
      oauth: {
        dynamicRegistration: { enabled: true, issuer },
        redirectUri: 'https://hub.example.com/oauth/callback',
      },
    };
    await initializeOAuthForServer('notion', config);
    const [, registration] = mockDynamicClientRegistration.mock.calls[0];

    const provider = new MCPHubOAuthProvider('notion', config);
    const redirect = jest.spyOn(provider, 'redirectToAuthorization').mockResolvedValue();
    await auth(provider, {
      serverUrl: config.url!,
      fetchFn: async (input) =>
        String(input).includes('oauth-protected-resource')
          ? Response.json({ resource: config.url, authorization_servers: [issuer] })
          : Response.json({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              response_types_supported: ['code'],
              code_challenge_methods_supported: ['S256'],
              scopes_supported,
            }),
    });

    const { searchParams } = redirect.mock.calls[0][0];
    expect(searchParams.get('client_id')).toBe('registered-client');
    expect(registration.scope).toBe('openid offline_access');
    expect(searchParams.get('scope')).toBe(registration.scope);
  });

  it('uses oauth.redirectUri for dynamic client registration when provided', async () => {
    (getSystemConfigDao as jest.Mock).mockReturnValue({
      get: jest.fn().mockResolvedValue({
        install: {
          baseUrl: 'http://base.example.com',
        },
      }),
    });

    await registerClient('notion', {
      url: 'https://mcp.notion.com/mcp',
      oauth: {
        redirectUri: 'https://custom.example.com/oauth/callback',
        dynamicRegistration: {
          enabled: true,
          issuer: 'https://issuer.example.com',
        },
      },
    } as any);

    expect(mockDynamicClientRegistration).toHaveBeenCalledWith(
      new URL('https://issuer.example.com'),
      expect.objectContaining({
        redirect_uris: ['https://custom.example.com/oauth/callback'],
      }),
      expect.any(Function),
      expect.objectContaining({
        [mockCustomFetch]: expect.any(Function),
      }),
    );
  });

  it('uses INSTALL_BASE_URL for dynamic client registration when install.baseUrl is unset', async () => {
    process.env.INSTALL_BASE_URL = 'https://env.example.com/mcphub';
    (getSystemConfigDao as jest.Mock).mockReturnValue({
      get: jest.fn().mockResolvedValue({}),
    });

    await registerClient('notion', {
      url: 'https://mcp.notion.com/mcp',
      oauth: {
        dynamicRegistration: {
          enabled: true,
          issuer: 'https://issuer.example.com',
        },
      },
    } as any);

    expect(mockDynamicClientRegistration).toHaveBeenCalledWith(
      new URL('https://issuer.example.com'),
      expect.objectContaining({
        redirect_uris: ['https://env.example.com/mcphub/oauth/callback'],
      }),
      expect.any(Function),
      expect.objectContaining({
        [mockCustomFetch]: expect.any(Function),
      }),
    );
  });

  it('passes an SSRF-safe fetch to dynamic client registration', async () => {
    (getSystemConfigDao as jest.Mock).mockReturnValue({
      get: jest.fn().mockResolvedValue({}),
    });

    await registerClient('notion', {
      url: 'https://mcp.notion.com/mcp',
      oauth: {
        dynamicRegistration: {
          enabled: true,
          issuer: 'https://issuer.example.com',
        },
      },
    } as any);

    const options = mockDynamicClientRegistration.mock.calls[0][3];
    expect(options).toEqual(
      expect.objectContaining({
        [mockCustomFetch]: expect.any(Function),
      }),
    );
    await expect(
      options[mockCustomFetch]('http://127.0.0.1:8181/secret', { method: 'GET' }),
    ).rejects.toThrow(UnsafeUrlError);
  });

  it('rejects internal protected-resource metadata before making a request', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(
      fetchProtectedResourceMetadata('http://127.0.0.1:8181/.well-known/oauth-protected-resource'),
    ).rejects.toThrow(UnsafeUrlError);
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockRestore();
  });

  it('passes an SSRF-safe fetch to static OAuth discovery', async () => {
    await initializeOAuthForServer('notion', {
      owner: 'alice',
      url: 'https://mcp.notion.com/mcp',
      oauth: {
        clientId: 'static-client',
        scopes: [],
        authorizationEndpoint: 'https://issuer.example.com/authorize',
      },
    } as any);

    const options = mockDiscovery.mock.calls[0][4];
    expect(options).toEqual(
      expect.objectContaining({
        [mockCustomFetch]: expect.any(Function),
      }),
    );
    await expect(
      options[mockCustomFetch]('http://127.0.0.1:8181/secret', { method: 'GET' }),
    ).rejects.toThrow(UnsafeUrlError);
  });

  afterAll(() => {
    process.env = originalEnv;
  });
});

describe('scope handling: explicitly-empty vs unset (#1227)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.INSTALL_BASE_URL;
    (getSystemConfigDao as jest.Mock).mockReturnValue({
      get: jest.fn().mockResolvedValue({}),
    });
    (persistClientCredentials as jest.Mock).mockResolvedValue({
      oauth: { clientId: 'registered-client' },
    });
    removeRegisteredClient('pcloud');
    mockDynamicClientRegistration.mockResolvedValue({
      clientMetadata: () => ({ client_id: 'registered-client' }),
      serverMetadata: () => ({
        authorization_endpoint: 'https://mcp.pcloud.com/authorize',
        token_endpoint: 'https://mcp.pcloud.com/token',
      }),
    });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('registers with an empty scope string when auto-detected scopes resolved to []', async () => {
    await registerClient(
      'pcloud',
      { url: 'https://mcp.pcloud.com/mcp' } as any,
      'https://mcp.pcloud.com',
      [],
    );

    expect(mockDynamicClientRegistration).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ scope: '' }),
      expect.any(Function),
      expect.any(Object),
    );
  });

  it('registers without a scope when none was detected or configured', async () => {
    await registerClient(
      'pcloud',
      { url: 'https://mcp.pcloud.com/mcp' } as any,
      'https://mcp.pcloud.com',
      undefined,
    );

    expect(mockDynamicClientRegistration).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ scope: undefined }),
      expect.any(Function),
      expect.any(Object),
    );
  });

  it('prefers a configured empty scopes array over no scope', async () => {
    await registerClient(
      'pcloud',
      {
        url: 'https://mcp.pcloud.com/mcp',
        oauth: { scopes: [] },
      } as any,
      'https://mcp.pcloud.com',
      undefined,
    );

    expect(mockDynamicClientRegistration).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ scope: '' }),
      expect.any(Function),
      expect.any(Object),
    );
  });

  it('builds the authorization URL with an empty scope for a server with scopes: []', async () => {
    (client.buildAuthorizationUrl as jest.Mock).mockReturnValue(
      new URL('https://mcp.pcloud.com/authorize?scope='),
    );

    await getAuthorizationUrl(
      'pcloud',
      { url: 'https://mcp.pcloud.com/mcp', oauth: { scopes: [] } } as any,
      { clientId: 'c', config: {} } as any,
      'https://gateway.example.com/oauth/callback',
      'state-value',
      'verifier-value',
    );

    expect(client.buildAuthorizationUrl).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ scope: '' }),
    );
  });

  it('builds the authorization URL with the configured scopes', async () => {
    (client.buildAuthorizationUrl as jest.Mock).mockReturnValue(
      new URL('https://example.com/authorize'),
    );

    await getAuthorizationUrl(
      'example',
      { url: 'https://example.com/mcp', oauth: { scopes: ['read', 'write'] } } as any,
      { clientId: 'c', config: {} } as any,
      'https://gateway.example.com/oauth/callback',
      'state-value',
      'verifier-value',
    );

    expect(client.buildAuthorizationUrl).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ scope: 'read write' }),
    );
  });

  it('builds the authorization URL without a scope when none is configured', async () => {
    (client.buildAuthorizationUrl as jest.Mock).mockReturnValue(
      new URL('https://example.com/authorize'),
    );

    await getAuthorizationUrl(
      'example',
      { url: 'https://example.com/mcp' } as any,
      { clientId: 'c', config: {} } as any,
      'https://gateway.example.com/oauth/callback',
      'state-value',
      'verifier-value',
    );

    const params = (client.buildAuthorizationUrl as jest.Mock).mock.lastCall[1];
    expect(params).not.toHaveProperty('scope');
  });

  it('persists an explicitly empty discovered scope list for a static (pre-configured clientId) server too', async () => {
    // The static-client branch of initializeOAuthForServer had its own separate instance of the
    // same #1227 bug: `if (fetchedScopes && fetchedScopes.length > 0)` silently dropped a
    // discovered `[]`. Not caught by the first round of this fix because it's a different
    // branch (clientId already configured, so dynamic registration is skipped entirely).
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        authorization_servers: ['https://mcp.pcloud.com'],
        scopes_supported: [],
      }),
    } as Response);

    const serverConfig: any = {
      url: 'https://mcp.pcloud.com/mcp',
      oauth: {
        clientId: 'preconfigured-client',
        authorizationEndpoint: 'https://mcp.pcloud.com/authorize',
        tokenEndpoint: 'https://mcp.pcloud.com/token',
      },
    };

    await initializeOAuthForServer('pcloud', serverConfig);

    expect(mutateOAuthSettings).toHaveBeenCalledWith('pcloud', expect.any(Function));
    expect(serverConfig.oauth.scopes).toEqual([]);

    fetchSpy.mockRestore();
  });

  it('discovers scopes inside initializeOAuthForServer itself, for callers that skip createOAuthProvider', async () => {
    // oauthService.ts's getServerOAuthToken() and the startup pre-registration loop both call
    // initializeOAuthForServer directly (never through createOAuthProvider, so
    // mcpOAuthProvider.ts's own pre-registration discovery never runs for them) whenever
    // oauth.dynamicRegistration.enabled is true. Without discovery running here too, a
    // pre-registered zero-scope server would still register with 'openid'.
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        authorization_servers: ['https://mcp.pcloud.com'],
        scopes_supported: [],
      }),
    } as Response);

    await initializeOAuthForServer(
      'pcloud',
      {
        url: 'https://mcp.pcloud.com/mcp',
        oauth: { dynamicRegistration: { enabled: true, issuer: 'https://mcp.pcloud.com' } },
      } as any,
      undefined,
      undefined,
    );

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://mcp.pcloud.com/.well-known/oauth-protected-resource/mcp',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(mockDynamicClientRegistration).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ scope: '' }),
      expect.any(Function),
      expect.any(Object),
    );

    fetchSpy.mockRestore();
  });

  it('skips discovery inside initializeOAuthForServer when the 401 flow already supplied scopes', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await initializeOAuthForServer(
      'pcloud',
      {
        url: 'https://mcp.pcloud.com/mcp',
        oauth: { dynamicRegistration: { enabled: true, issuer: 'https://mcp.pcloud.com' } },
      } as any,
      'https://mcp.pcloud.com',
      [],
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockDynamicClientRegistration).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ scope: '' }),
      expect.any(Function),
      expect.any(Object),
    );

    fetchSpy.mockRestore();
  });
});

describe('parseWWWAuthenticateHeader', () => {
  it('extracts RFC 9728 resource_metadata from a Bearer challenge', () => {
    expect(
      parseWWWAuthenticateHeader(
        'Bearer realm="mcp", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", error="invalid_token"',
      ),
    ).toBe('https://mcp.example.com/.well-known/oauth-protected-resource/mcp');
  });

  it('prefers resource_metadata over legacy resource when both are present', () => {
    expect(
      parseWWWAuthenticateHeader(
        'Bearer resource="https://mcp.example.com/legacy", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
      ),
    ).toBe('https://mcp.example.com/.well-known/oauth-protected-resource');
  });

  it('falls back to legacy resource parameter when resource_metadata is absent', () => {
    expect(
      parseWWWAuthenticateHeader(
        'Bearer resource="https://mcp.example.com/.well-known/oauth-protected-resource"',
      ),
    ).toBe('https://mcp.example.com/.well-known/oauth-protected-resource');
  });

  it('handles case-insensitive scheme/params, tabs, whitespace around =, and commas inside quotes', () => {
    expect(
      parseWWWAuthenticateHeader(
        '  bearer\trealm="a, b", RESOURCE_METADATA = "https://mcp.example.com/.well-known/oauth-protected-resource" ',
      ),
    ).toBe('https://mcp.example.com/.well-known/oauth-protected-resource');
  });

  it('extracts from a Bearer challenge in multi-challenge WWW-Authenticate headers', () => {
    expect(
      parseWWWAuthenticateHeader(
        'Basic realm="api", Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
      ),
    ).toBe('https://mcp.example.com/.well-known/oauth-protected-resource');
    expect(
      parseWWWAuthenticateHeader(
        'Basic dXNlcjpwYXNz==, Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
      ),
    ).toBe('https://mcp.example.com/.well-known/oauth-protected-resource');
    expect(
      parseWWWAuthenticateHeader(
        'Negotiate /w==, Bearer resource_metadata="https://mcp.example.com/meta"',
      ),
    ).toBe('https://mcp.example.com/meta');
    expect(
      parseWWWAuthenticateHeader(
        'Negotiate a+b/c=, Bearer resource_metadata="https://mcp.example.com/meta"',
      ),
    ).toBe('https://mcp.example.com/meta');
    expect(
      parseWWWAuthenticateHeader(
        'Bearer error="invalid_token", Negotiate /w==, Bearer resource_metadata="https://mcp.example.com/meta"',
      ),
    ).toBe('https://mcp.example.com/meta');
    expect(parseWWWAuthenticateHeader('Negotiate /w==')).toBeNull();
  });

  it('ignores non-Bearer challenges, suffix-matching parameter names, and text inside other quoted values', () => {
    expect(
      parseWWWAuthenticateHeader(
        'Basic realm="api", resource_metadata="https://wrong.example/meta"',
      ),
    ).toBeNull();
    expect(
      parseWWWAuthenticateHeader(
        'Bearer error="invalid_token", DPoP resource_metadata="https://wrong.example/meta"',
      ),
    ).toBeNull();
    expect(
      parseWWWAuthenticateHeader(
        'Bearer x_resource="https://wrong.example/meta", my_resource_metadata="https://wrong.example/meta2"',
      ),
    ).toBeNull();
    expect(
      parseWWWAuthenticateHeader(
        'Bearer error_description="missing resource=\\"https://wrong.example/meta\\""',
      ),
    ).toBeNull();
    expect(parseWWWAuthenticateHeader('Bearer resource_metadata=""')).toBeNull();
    expect(parseWWWAuthenticateHeader('')).toBeNull();
    expect(parseWWWAuthenticateHeader(undefined as unknown as string)).toBeNull();
  });
});
