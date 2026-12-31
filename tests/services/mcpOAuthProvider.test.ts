jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: jest.fn(),
}));

jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  initializeOAuthForServer: jest.fn(),
  getRegisteredClient: jest.fn(),
  removeRegisteredClient: jest.fn(),
  fetchScopesFromServer: jest.fn(),
  createOAuthFetch: jest.fn().mockResolvedValue(jest.fn()),
}));

jest.mock('../../src/services/oauthSettingsStore.js', () => ({
  clearOAuthData: jest.fn(),
  loadServerConfig: jest.fn(),
  mutateOAuthSettings: jest.fn(),
  persistClientCredentials: jest.fn(),
  persistTokens: jest.fn(),
  updatePendingAuthorization: jest.fn(),
}));

jest.mock('../../src/services/mcpService.js', () => ({
  getServerByName: jest.fn(),
}));

import { getSystemConfigDao } from '../../src/dao/index.js';
import {
  getRegisteredClient,
  fetchScopesFromServer,
} from '../../src/services/oauthClientRegistration.js';
import { mutateOAuthSettings } from '../../src/services/oauthSettingsStore.js';
import { MCPHubOAuthProvider, createOAuthProvider } from '../../src/services/mcpOAuthProvider.js';
import * as replicaMode from '../../src/utils/replicaMode.js';
import * as replicaLock from '../../src/services/replicaLock.js';
import { loadServerConfig, persistTokens } from '../../src/services/oauthSettingsStore.js';
import { logger } from '../../src/utils/logger.js';

describe('MCPHubOAuthProvider redirect URI resolution', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.INSTALL_BASE_URL;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('prefers oauth.redirectUri over installation Base URL for the callback URL', async () => {
    (getSystemConfigDao as jest.Mock).mockReturnValue({
      get: jest.fn().mockResolvedValue({
        install: {
          baseUrl: 'http://base.example.com',
        },
      }),
    });

    const provider = await MCPHubOAuthProvider.create('notion', {
      url: 'https://mcp.notion.com/mcp',
      oauth: {
        redirectUri: 'https://custom.example.com/oauth/callback?server=notion',
      },
    } as any);

    expect(provider.redirectUrl).toBe('https://custom.example.com/oauth/callback');
  });

  it('uses INSTALL_BASE_URL for the callback URL when installation Base URL is unset', async () => {
    process.env.INSTALL_BASE_URL = 'https://env.example.com/mcphub';
    (getSystemConfigDao as jest.Mock).mockReturnValue({
      get: jest.fn().mockResolvedValue({}),
    });

    const provider = await MCPHubOAuthProvider.create('notion', {
      url: 'https://mcp.notion.com/mcp',
    } as any);

    expect(provider.redirectUrl).toBe('https://env.example.com/mcphub/oauth/callback');
  });

  it('registers only explicit redirect URIs in client metadata', async () => {
    (getSystemConfigDao as jest.Mock).mockReturnValue({
      get: jest.fn().mockResolvedValue({
        install: {
          baseUrl: 'http://base.example.com',
        },
      }),
    });

    const provider = await MCPHubOAuthProvider.create('notion', {
      url: 'https://mcp.notion.com/mcp',
      oauth: {
        redirectUri: 'https://custom.example.com/oauth/callback',
        dynamicRegistration: {
          metadata: {
            redirect_uris: ['https://backup.example.com/oauth/callback'],
          },
        },
      },
    } as any);

    expect(provider.clientMetadata.redirect_uris).toEqual([
      'https://custom.example.com/oauth/callback',
      'https://backup.example.com/oauth/callback',
    ]);
  });
});

describe('MCPHubOAuthProvider client information', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getSystemConfigDao as jest.Mock).mockReturnValue({
      get: jest.fn().mockResolvedValue({}),
    });
  });

  it('preserves client_secret_post for persisted static credentials', async () => {
    (getRegisteredClient as jest.Mock).mockReturnValue(undefined);

    const provider = await MCPHubOAuthProvider.create('hospitable', {
      url: 'https://mcp.hospitable.com/mcp',
      oauth: {
        clientId: 'client-id',
        clientSecret: 'client-secret',
      },
    } as any);

    expect(provider.clientInformation()).toEqual({
      client_id: 'client-id',
      client_secret: 'client-secret',
      token_endpoint_auth_method: 'client_secret_post',
    });
  });

  it('preserves an explicitly configured method for a cached client', async () => {
    (getRegisteredClient as jest.Mock).mockReturnValue({
      clientId: 'client-id',
      clientSecret: 'client-secret',
    });

    const provider = await MCPHubOAuthProvider.create('example', {
      url: 'https://mcp.example.com/mcp',
      oauth: {
        clientSecret: 'client-secret',
        dynamicRegistration: {
          metadata: {
            token_endpoint_auth_method: 'client_secret_basic',
          },
        },
      },
    } as any);

    expect(provider.clientInformation()).toEqual({
      client_id: 'client-id',
      client_secret: 'client-secret',
      token_endpoint_auth_method: 'client_secret_basic',
    });
  });
});

describe('createOAuthProvider - 401 auto-discovery guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getSystemConfigDao as jest.Mock).mockReturnValue({
      get: jest.fn().mockResolvedValue({}),
    });
  });

  it('creates a provider for a URL-only server so 401 auto-discovery can run', async () => {
    const provider = await createOAuthProvider('notion', {
      type: 'streamable-http',
      url: 'https://mcp.notion.com/mcp',
    } as any);

    expect(provider).toBeInstanceOf(MCPHubOAuthProvider);
  });

  it('creates a provider for a URL-only server with non-Authorization headers', async () => {
    const provider = await createOAuthProvider('notion', {
      type: 'streamable-http',
      url: 'https://mcp.notion.com/mcp',
      headers: { 'X-Custom': 'value' },
    } as any);

    expect(provider).toBeInstanceOf(MCPHubOAuthProvider);
  });

  it('returns undefined when only a static Authorization header is configured', async () => {
    const provider = await createOAuthProvider('static', {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer api-token' },
    } as any);

    expect(provider).toBeUndefined();
  });

  it('returns undefined for a static auth header with non-canonical casing', async () => {
    const provider = await createOAuthProvider('static', {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      headers: { authorization: 'Bearer api-token' },
    } as any);

    expect(provider).toBeUndefined();
  });

  it('creates a provider when OAuth is explicitly configured', async () => {
    const provider = await createOAuthProvider('oauth', {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      oauth: { clientId: 'abc' },
    } as any);

    expect(provider).toBeInstanceOf(MCPHubOAuthProvider);
  });

  it('creates a provider when OAuth is configured alongside a static Authorization header', async () => {
    const provider = await createOAuthProvider('oauth', {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer stale-token' },
      oauth: { clientId: 'abc' },
    } as any);

    expect(provider).toBeInstanceOf(MCPHubOAuthProvider);
  });

  it('skips OAuth provider and scope discovery when oauth.enabled is false (#1971)', async () => {
    const provider = await createOAuthProvider('tdarr', {
      type: 'streamable-http',
      url: 'http://tdarr.example.com:8265/api/v2/mcp',
      headers: { 'x-api-key': 'secret-key' },
      oauth: { enabled: false },
    } as any);

    expect(provider).toBeUndefined();
    expect(fetchScopesFromServer).not.toHaveBeenCalled();
  });

  it('skips OAuth provider when oauth.enabled is false even if personal or clientId fields remain', async () => {
    const provider = await createOAuthProvider('disabled-oauth', {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      oauth: { enabled: false, identityMode: 'personal', clientId: 'stale-client' },
    } as any);

    expect(provider).toBeUndefined();
    expect(fetchScopesFromServer).not.toHaveBeenCalled();
  });
});

describe('createOAuthProvider - scope discovery before first registration (#1227)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getSystemConfigDao as jest.Mock).mockReturnValue({
      get: jest.fn().mockResolvedValue({}),
    });
  });

  it('discovers scopes for a URL-only config and the first registration sees them, not openid', async () => {
    // Exact repro from the upstream review: `{ type: 'streamable-http', url: '...' }` with no
    // `oauth` key at all -- the very first connection attempt, before any registration has
    // happened. Scope discovery must run here so the *first* registration already knows the
    // upstream server uses no scopes, instead of only finding out after defaulting to 'openid'.
    // Asserting the resulting `clientMetadata.scope` (not just that the mocks were called) is
    // what actually proves the behavior the maintainer asked for.
    (fetchScopesFromServer as jest.Mock).mockResolvedValue([]);
    (mutateOAuthSettings as jest.Mock).mockImplementation(async (_name, mutator) => {
      const oauth: Record<string, unknown> = {};
      mutator({ oauth, serverConfig: {} });
      return { oauth };
    });

    const provider = await createOAuthProvider('pcloud', {
      type: 'streamable-http',
      url: 'https://mcp.pcloud.com/mcp',
    } as any);

    expect(fetchScopesFromServer).toHaveBeenCalledWith(
      'https://mcp.pcloud.com/mcp',
      expect.any(Function),
    );
    expect(mutateOAuthSettings).toHaveBeenCalledWith('pcloud', expect.any(Function));
    expect((provider as MCPHubOAuthProvider).clientMetadata.scope).toBe('');
  });

  it('requests no scope when discovery finds nothing, without persisting anything', async () => {
    (fetchScopesFromServer as jest.Mock).mockResolvedValue(undefined);

    const provider = await createOAuthProvider('undiscoverable', {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
    } as any);

    expect(fetchScopesFromServer).toHaveBeenCalledWith(
      'https://example.com/mcp',
      expect.any(Function),
    );
    expect(mutateOAuthSettings).not.toHaveBeenCalled();
    expect((provider as MCPHubOAuthProvider).clientMetadata.scope).toBeUndefined();
  });

  it('does not throw and requests no scope when discovery itself fails', async () => {
    (fetchScopesFromServer as jest.Mock).mockRejectedValue(new Error('network error'));

    const provider = await createOAuthProvider('flaky', {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
    } as any);

    expect(mutateOAuthSettings).not.toHaveBeenCalled();
    expect((provider as MCPHubOAuthProvider).clientMetadata.scope).toBeUndefined();
  });

  it('does not re-fetch scopes when they were already resolved to an empty array', async () => {
    await createOAuthProvider('pcloud', {
      type: 'streamable-http',
      url: 'https://mcp.pcloud.com/mcp',
      oauth: { scopes: [] },
    } as any);

    expect(fetchScopesFromServer).not.toHaveBeenCalled();
  });

  it('does not re-fetch scopes when a non-empty scope list is already configured', async () => {
    await createOAuthProvider('example', {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      oauth: { scopes: ['read', 'write'] },
    } as any);

    expect(fetchScopesFromServer).not.toHaveBeenCalled();
  });
});

describe('MCPHubOAuthProvider issuer snapshot', () => {
  it('publishes shared custom parameters without logging the authorization URL', async () => {
    const { updatePendingAuthorization } = await import('../../src/services/oauthSettingsStore.js');
    const log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    try {
      const provider = new MCPHubOAuthProvider('upstream', {
        url: 'https://mcp.example.com',
        oauth: { authorizationParams: { access_type: 'offline', prompt: 'consent' } },
      });
      await expect(
        provider.redirectToAuthorization(
          new URL('https://login.example.com/authorize?state=private-state&prompt=consent'),
        ),
      ).rejects.toThrow('OAuth authorization required');
      expect(updatePendingAuthorization).toHaveBeenLastCalledWith(
        'upstream',
        expect.objectContaining({
          authorizationUrl:
            'https://login.example.com/authorize?state=private-state&prompt=consent&access_type=offline',
        }),
      );
      expect(JSON.stringify(log.mock.calls)).not.toMatch(
        /private-state|access_type|login\.example/,
      );
      await expect(
        provider.redirectToAuthorization(
          new URL('https://login.example.com/authorize?prompt=login'),
        ),
      ).rejects.toThrow('conflicts with the authorization URL');
    } finally {
      log.mockRestore();
    }
  });

  it('replaces SDK-injected prompt=consent with the configured prompt', async () => {
    const { updatePendingAuthorization } = await import('../../src/services/oauthSettingsStore.js');
    const log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    try {
      const provider = new MCPHubOAuthProvider('upstream', {
        url: 'https://mcp.example.com',
        oauth: { authorizationParams: { prompt: 'select_account' } },
      });
      await expect(
        provider.redirectToAuthorization(
          new URL(
            'https://login.example.com/authorize?scope=mcp+offline_access&prompt=consent&state=private-state',
          ),
        ),
      ).rejects.toThrow('OAuth authorization required');
      expect(updatePendingAuthorization).toHaveBeenLastCalledWith(
        'upstream',
        expect.objectContaining({
          authorizationUrl:
            'https://login.example.com/authorize?scope=mcp+offline_access&prompt=select_account&state=private-state',
        }),
      );
    } finally {
      log.mockRestore();
    }
  });

  it.each([true, false, undefined])(
    'persists advertised support %s with the flow',
    async (supported) => {
      const { updatePendingAuthorization } = await import(
        '../../src/services/oauthSettingsStore.js'
      );
      const { getServerByName } = await import('../../src/services/mcpService.js');
      const serverInfo = { oauth: undefined };
      (getServerByName as jest.Mock).mockReturnValue(serverInfo);
      const provider = new MCPHubOAuthProvider('upstream', { url: 'https://as.example.com/mcp' });
      provider.saveDiscoveryState({
        authorizationServerUrl: 'https://as.example.com/tenant',
        authorizationServerMetadata: {
          issuer: 'https://as.example.com/tenant',
          authorization_endpoint: 'https://as.example.com/tenant/authorize',
          token_endpoint: 'https://as.example.com/tenant/token',
          response_types_supported: ['code'],
          authorization_response_iss_parameter_supported: supported,
        },
      });
      await expect(
        provider.redirectToAuthorization(
          new URL('https://as.example.com/tenant/authorize?state=snapshot-state'),
        ),
      ).rejects.toThrow('OAuth authorization required');
      const expected = {
        issuer: 'https://as.example.com/tenant',
        issRequired: supported === true,
        state: 'snapshot-state',
      };
      expect(updatePendingAuthorization).toHaveBeenCalledWith(
        'upstream',
        expect.objectContaining(expected),
      );
      expect(serverInfo.oauth).toEqual(expect.objectContaining(expected));
    },
  );
});

test('personal OAuth cannot create an unscoped provider or read a shared token', () => {
  expect(
    () =>
      new MCPHubOAuthProvider('gitlab', {
        url: 'https://gitlab.example/mcp',
        oauth: { identityMode: 'personal', accessToken: 'shared' },
      }),
  ).toThrow('Personal authorization required');
});

test('replica renewal rechecks shared expiry after acquiring the credential lock', async () => {
  const mode = jest.spyOn(replicaMode, 'isReplicaMode').mockReturnValue(true);
  const lock = jest
    .spyOn(replicaLock, 'withReplicaLock')
    .mockImplementation(async (_scope, action) => action());
  const config = {
    url: 'https://example.com/mcp',
    oauth: { tokenIssuer: 'https://example.com', accessToken: 'old', refreshToken: 'refresh', accessTokenExpiresAt: 0 },
  };
  jest
    .mocked(loadServerConfig)
    .mockResolvedValueOnce(config)
    .mockResolvedValueOnce({
      ...config,
      oauth: {
        ...config.oauth,
        accessToken: 'renewed-by-peer',
        accessTokenExpiresAt: Date.now() + 3600_000,
      },
    });
  try {
    const provider = new MCPHubOAuthProvider('upstream', config);
    expect((await provider.tokens())?.access_token).toBe('renewed-by-peer');
    expect(lock).toHaveBeenCalledWith(
      JSON.stringify(['oauth', 'upstream', 'shared']),
      expect.any(Function),
    );
    expect(persistTokens).not.toHaveBeenCalled();
  } finally {
    mode.mockRestore();
    lock.mockRestore();
  }
});

describe('MCPHubOAuthProvider CIMD client identification', () => {
  const baseUrl = 'https://hub.example.com/mcphub';
  const documentUrl = 'https://hub.example.com/mcphub/oauth/client-metadata.json';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('presents the published document URL as its client_id', () => {
    const provider = new MCPHubOAuthProvider(
      'upstream',
      { url: 'https://mcp.example.com/mcp' } as any,
      baseUrl,
    );

    expect(provider.clientMetadataUrl).toBe(documentUrl);
  });

  it('keeps dynamic registration when the installation is not reachable over HTTPS', () => {
    const provider = new MCPHubOAuthProvider(
      'upstream',
      { url: 'https://mcp.example.com/mcp' } as any,
      'http://localhost:3000',
    );

    expect(provider.clientMetadataUrl).toBeUndefined();
  });

  it('keeps dynamic registration when no installation Base URL is known', () => {
    const provider = new MCPHubOAuthProvider('upstream', {
      url: 'https://mcp.example.com/mcp',
    } as any);

    expect(provider.clientMetadataUrl).toBeUndefined();
  });

  it.each([
    ['a client secret makes the client confidential', { clientSecret: 'secret' }],
    [
      'a symmetric authentication method is prohibited for CIMD clients',
      { dynamicRegistration: { metadata: { token_endpoint_auth_method: 'client_secret_basic' } } },
    ],
    [
      'the callback differs from the one the document registers',
      { redirectUri: 'https://other.example.com/oauth/callback' },
    ],
  ])('keeps dynamic registration when %s', (_reason, oauth) => {
    const provider = new MCPHubOAuthProvider(
      'upstream',
      { url: 'https://mcp.example.com/mcp', oauth } as any,
      baseUrl,
    );

    expect(provider.clientMetadataUrl).toBeUndefined();
  });
});

describe('MCPHubOAuthProvider persisted CIMD client identification', () => {
  const baseUrl = 'https://hub.example.com';
  const documentUrl = `${baseUrl}/oauth/client-metadata.json`;
  const operatorUrl = 'https://operator.example.com/oauth/client-metadata.json';

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getRegisteredClient).mockReturnValue(undefined);
  });

  const clientIdFor = (oauth: Record<string, unknown>, installBaseUrl?: string) =>
    new MCPHubOAuthProvider(
      'upstream',
      { url: 'https://mcp.example.com/mcp', oauth } as any,
      installBaseUrl,
    ).clientInformation()?.client_id;

  // What MCPHub persisted for itself on the CIMD path.
  const published = (clientId: string) => ({ clientId, clientIdIsMetadataDocument: true });

  it('reuses a document URL it published that still matches the installation', () => {
    expect(clientIdFor(published(documentUrl), baseUrl)).toBe(documentUrl);
  });

  it('discards a document URL it published after the installation Base URL changed', () => {
    expect(
      clientIdFor(published('https://old.example.com/oauth/client-metadata.json'), baseUrl),
    ).toBeUndefined();
  });

  // The hub cannot vouch for a document it would no longer publish: what is served
  // at that URL now reports a different client_id, or nothing is served there.
  it.each([
    ['the installation is no longer reachable over HTTPS', 'http://localhost:3000'],
    ['no installation Base URL is known', undefined],
  ])('discards a document URL it published once %s', (_reason, installBaseUrl) => {
    expect(clientIdFor(published(documentUrl), installBaseUrl)).toBeUndefined();
  });

  it('discards a document URL it published once a client secret is configured', () => {
    // A CIMD client may not pair a URL client_id with a secret.
    expect(
      clientIdFor({ ...published(documentUrl), clientSecret: 'secret' }, baseUrl),
    ).toBeUndefined();
  });

  it('keeps a document URL an operator configured by hand', () => {
    // Unmarked: the operator hosts that document and its redirect URIs, so the hub
    // must not drop it in favour of one of its own.
    expect(clientIdFor({ clientId: operatorUrl }, baseUrl)).toBe(operatorUrl);
  });

  it('keeps a statically configured client that is not a metadata document URL', () => {
    expect(clientIdFor({ clientId: 'static-client' }, baseUrl)).toBe('static-client');
  });

  it('discards a stale document URL that static discovery seeded into the registry', () => {
    const staleUrl = 'https://old.example.com/oauth/client-metadata.json';
    jest.mocked(getRegisteredClient).mockReturnValue({ clientId: staleUrl } as any);

    expect(clientIdFor(published(staleUrl), baseUrl)).toBeUndefined();
  });
});

describe('MCPHubOAuthProvider preconfigured client-ID signal', () => {
  const baseUrl = 'https://hub.example.com';
  const documentUrl = `${baseUrl}/oauth/client-metadata.json`;

  const clientIdConfiguredFor = async (oauth: Record<string, unknown>) => {
    const { getServerByName } = await import('../../src/services/mcpService.js');
    const serverInfo: { oauth?: { clientIdConfigured?: boolean } } = { oauth: undefined };
    (getServerByName as jest.Mock).mockReturnValue(serverInfo);
    const provider = new MCPHubOAuthProvider(
      'upstream',
      { url: 'https://mcp.example.com/mcp', oauth } as any,
      baseUrl,
    );

    await expect(
      provider.redirectToAuthorization(new URL('https://login.example.com/authorize?state=hint')),
    ).rejects.toThrow('OAuth authorization required');

    return serverInfo.oauth?.clientIdConfigured;
  };

  it('flags a client an operator configured, whose redirect URIs the hub does not control', async () => {
    await expect(clientIdConfiguredFor({ clientId: 'static-client' })).resolves.toBe(true);
  });

  it('does not flag a document URL the hub published for itself', async () => {
    // The hint asks the user to remove clientId so MCPHub can register its own
    // client. Against a CIMD-only authorization server there is no registration
    // endpoint to fall back to, and the document already carries this hub's callback.
    await expect(
      clientIdConfiguredFor({ clientId: documentUrl, clientIdIsMetadataDocument: true }),
    ).resolves.toBe(false);
  });
});
