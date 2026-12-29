const mockGetServerByName = jest.fn();
const mockReconnectServer = jest.fn();

jest.mock('../../src/services/mcpService.js', () => ({
  getServerByName: mockGetServerByName,
  reconnectServer: mockReconnectServer,
}));

jest.mock('../../src/services/oauthSettingsStore.js', () => ({
  loadServerConfig: jest.fn(),
}));

jest.mock('../../src/services/serverConfigEnvironment.js', () => ({
  expandServerConfig: jest.fn(),
}));

const mockStartMcpAuthorization = jest.fn();
const mockProviderCreate = jest.fn();
jest.mock('../../src/services/mcpOAuthProvider.js', () => {
  class OAuthAuthorizationRequiredError extends Error {}
  class OAuthDiscoveryUnavailableError extends Error {}
  return {
    MCPHubOAuthProvider: { create: (...args: unknown[]) => mockProviderCreate(...args) },
    OAuthAuthorizationRequiredError,
    OAuthDiscoveryUnavailableError,
  };
});

import {
  ensureSharedOAuthAuthorizationAfterReconnect,
  getOrStartSharedOAuthAuthorization,
  SHARED_OAUTH_MIN_REMAINING_MS,
} from '../../src/services/sharedOAuthFlowService.js';
import {
  OAuthAuthorizationRequiredError,
  OAuthDiscoveryUnavailableError,
} from '../../src/services/mcpOAuthProvider.js';
import { loadServerConfig } from '../../src/services/oauthSettingsStore.js';
import { expandServerConfig } from '../../src/services/serverConfigEnvironment.js';
import { OAUTH_STATE_TTL_MS } from '../../src/utils/oauthStateTtl.js';
import { isOAuthReauthorizationError } from '../../src/utils/oauthError.js';

const NOW = 1_800_000_000_000;

const oauthRequiredServer = (
  state: string,
  createdAt: number | undefined,
  url = `https://idp/authorize?state=${state}`,
) => ({
  name: 'remote',
  status: 'oauth_required',
  oauth: { authorizationUrl: url, state },
  config: { oauth: { pendingAuthorization: { state, createdAt, authorizationUrl: url } } },
});

describe('getOrStartSharedOAuthAuthorization (#1682)', () => {
  let nowSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    nowSpy = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  afterEach(() => {
    nowSpy.mockRestore();
  });

  it('reuses the stored URL while enough of its TTL remains', async () => {
    const createdAt = NOW - 60_000;
    mockGetServerByName.mockReturnValue(oauthRequiredServer('fresh', createdAt));

    const result = await getOrStartSharedOAuthAuthorization('remote');

    expect(mockReconnectServer).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: 'authorization_required',
      authorizationUrl: 'https://idp/authorize?state=fresh',
      expiresAt: createdAt + OAUTH_STATE_TTL_MS,
      clientIdConfigured: undefined,
    });
  });

  it('reconnects and returns the new URL when the stored one is expired', async () => {
    const stale = oauthRequiredServer('old', NOW - 5.5 * 60 * 60 * 1000);
    const fresh = oauthRequiredServer('new', NOW);
    mockGetServerByName.mockReturnValueOnce(stale).mockReturnValue(fresh);

    const result = await getOrStartSharedOAuthAuthorization('remote');

    expect(mockReconnectServer).toHaveBeenCalledWith('remote');
    expect(result).toMatchObject({
      status: 'authorization_required',
      authorizationUrl: 'https://idp/authorize?state=new',
      expiresAt: NOW + OAUTH_STATE_TTL_MS,
    });
  });

  it('reconnects when too little of the TTL remains to finish signing in', async () => {
    const almostExpired = NOW - (OAUTH_STATE_TTL_MS - SHARED_OAUTH_MIN_REMAINING_MS + 1);
    mockGetServerByName
      .mockReturnValueOnce(oauthRequiredServer('old', almostExpired))
      .mockReturnValue(oauthRequiredServer('new', NOW));

    const result = await getOrStartSharedOAuthAuthorization('remote');

    expect(mockReconnectServer).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ authorizationUrl: 'https://idp/authorize?state=new' });
  });

  it('reconnects when the runtime state no longer matches the persisted flow', async () => {
    const mismatched = oauthRequiredServer('runtime', NOW);
    mismatched.config.oauth.pendingAuthorization.state = 'persisted';
    mockGetServerByName
      .mockReturnValueOnce(mismatched)
      .mockReturnValue(oauthRequiredServer('new', NOW));

    const result = await getOrStartSharedOAuthAuthorization('remote');

    expect(mockReconnectServer).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ authorizationUrl: 'https://idp/authorize?state=new' });
  });

  it('reconnects when no URL was published (expired link dropped at startup)', async () => {
    const withoutUrl = oauthRequiredServer('old', NOW - OAUTH_STATE_TTL_MS - 1);
    withoutUrl.oauth.authorizationUrl = undefined as unknown as string;
    mockGetServerByName
      .mockReturnValueOnce(withoutUrl)
      .mockReturnValue(oauthRequiredServer('new', NOW));

    const result = await getOrStartSharedOAuthAuthorization('remote');

    expect(mockReconnectServer).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ authorizationUrl: 'https://idp/authorize?state=new' });
  });

  it('reports connected when the reconnect no longer needs authorization', async () => {
    mockGetServerByName
      .mockReturnValueOnce(oauthRequiredServer('old', NOW - OAUTH_STATE_TTL_MS - 1))
      .mockReturnValue({ name: 'remote', status: 'connected', config: {} });
    // No persisted config to start a connected flow from.
    jest.mocked(loadServerConfig).mockResolvedValue(undefined as any);

    await expect(getOrStartSharedOAuthAuthorization('remote')).resolves.toEqual({
      status: 'connected',
      authorizationState: 'unknown',
    });
  });

  it('does not reconnect a connected server, even with a leftover pending record', async () => {
    mockGetServerByName.mockReturnValue({
      name: 'remote',
      status: 'connected',
      // A leftover pending record must not make a healthy server reconnect.
      config: { oauth: { pendingAuthorization: { state: 'leftover', createdAt: NOW } } },
    });

    // The connected flow needs the persisted config; without it nothing can
    // start, so the request reports that no authorization flow was started.
    await expect(getOrStartSharedOAuthAuthorization('remote')).resolves.toEqual({
      status: 'not_required',
      serverStatus: 'connected',
    });
    expect(mockReconnectServer).not.toHaveBeenCalled();
  });

  it('does not reconnect a server that is not waiting for authorization', async () => {
    mockGetServerByName.mockReturnValue({ name: 'local', status: 'disconnected', config: {} });

    await expect(getOrStartSharedOAuthAuthorization('local')).resolves.toEqual({
      status: 'not_required',
      serverStatus: 'disconnected',
    });
    expect(mockReconnectServer).not.toHaveBeenCalled();
  });

  it('shares one reconnect between concurrent requests so neither link is superseded', async () => {
    let server: ReturnType<typeof oauthRequiredServer> = oauthRequiredServer(
      'old',
      NOW - OAUTH_STATE_TTL_MS - 1,
    );
    mockGetServerByName.mockImplementation(() => server);
    let finishReconnect!: () => void;
    mockReconnectServer.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishReconnect = () => {
            server = oauthRequiredServer('new', NOW);
            resolve();
          };
        }),
    );

    const first = getOrStartSharedOAuthAuthorization('remote');
    const second = getOrStartSharedOAuthAuthorization('remote');
    finishReconnect();

    const [a, b] = await Promise.all([first, second]);
    expect(mockReconnectServer).toHaveBeenCalledTimes(1);
    expect(a).toMatchObject({ authorizationUrl: 'https://idp/authorize?state=new' });
    expect(b).toEqual(a);

    // Once settled, a later request decides afresh (here: reuses the new link).
    await expect(getOrStartSharedOAuthAuthorization('remote')).resolves.toEqual(a);
    expect(mockReconnectServer).toHaveBeenCalledTimes(1);
  });

  it('reuses the stored link for a connected server so both requests share one flow (#1801)', async () => {
    // The connected flow persists the same pendingAuthorization record (state
    // + PKCE verifier) while keeping the connected status. A second Authorize
    // click before the first popup completes must return the same URL and
    // start the provider at most once, or the first callback fails.
    mockGetServerByName.mockReturnValue({
      name: 'remote',
      status: 'connected',
      client: {},
      runtimeGeneration: 1,
      oauth: { authorizationUrl: 'https://idp/authorize?state=connected', state: 'connected' },
      config: { oauth: { pendingAuthorization: { state: 'connected', createdAt: NOW } } },
    });
    // The connected fast path re-checks the latest configuration before
    // reusing the link (#1812); shared OAuth is still enabled here.
    jest.mocked(loadServerConfig).mockResolvedValue({
      type: 'streamable-http',
      url: 'https://remote.example/mcp',
    } as any);

    const first = await getOrStartSharedOAuthAuthorization('remote');
    const second = await getOrStartSharedOAuthAuthorization('remote');

    expect(second).toEqual(first);
    expect(first).toMatchObject({
      status: 'authorization_required',
      authorizationUrl: 'https://idp/authorize?state=connected',
      expiresAt: NOW + OAUTH_STATE_TTL_MS,
    });
    expect(mockProviderCreate).not.toHaveBeenCalled();
    expect(mockReconnectServer).not.toHaveBeenCalled();
  });

  it('does not reuse a connected link after shared OAuth was disabled (#1812)', async () => {
    // A fresh pending record still matches the runtime state, but the latest
    // configuration no longer uses shared OAuth. Handing out the stored link
    // would return a live URL where the endpoint must report 409.
    mockGetServerByName.mockReturnValue({
      name: 'remote',
      status: 'connected',
      client: {},
      runtimeGeneration: 1,
      oauth: { authorizationUrl: 'https://idp/authorize?state=connected', state: 'connected' },
      config: { oauth: { pendingAuthorization: { state: 'connected', createdAt: NOW } } },
    });
    jest.mocked(loadServerConfig).mockResolvedValue({
      type: 'streamable-http',
      url: 'https://remote.example/mcp',
      oauth: { enabled: false },
    } as any);

    await expect(getOrStartSharedOAuthAuthorization('remote')).resolves.toEqual({
      status: 'not_required',
      serverStatus: 'connected',
    });
    expect(mockReconnectServer).not.toHaveBeenCalled();
    expect(mockProviderCreate).not.toHaveBeenCalled();
  });

  it('starts a connected flow for an already-connected server without reconnecting (#1801)', async () => {
    const connected = {
      name: 'remote',
      status: 'connected',
      client: {},
      runtimeGeneration: 1,
      oauth: { authorizationUrl: 'https://idp/authorize?state=connected', state: 'connected' },
      // No reusable pending record: the connected flow must start the provider.
      config: {},
    };
    mockGetServerByName.mockReturnValue(connected);
    jest.mocked(loadServerConfig).mockResolvedValue({
      type: 'streamable-http',
      url: 'https://remote.example/mcp',
    } as any);
    jest.mocked(expandServerConfig).mockResolvedValue({
      type: 'streamable-http',
      url: 'https://remote.example/mcp',
    } as any);
    mockStartMcpAuthorization.mockRejectedValueOnce(
      new OAuthAuthorizationRequiredError('expected completion'),
    );
    mockProviderCreate.mockResolvedValueOnce({ startMcpAuthorization: mockStartMcpAuthorization });

    const result = await getOrStartSharedOAuthAuthorization('remote');

    // The live transport is reused: no reconnect, existing sessions survive.
    expect(mockReconnectServer).not.toHaveBeenCalled();
    expect(mockProviderCreate).toHaveBeenCalledWith(
      'remote',
      expect.anything(),
      expect.objectContaining({ isCurrent: expect.any(Function), keepConnectedStatus: true }),
    );
    expect(result).toMatchObject({
      status: 'authorization_required',
      authorizationUrl: 'https://idp/authorize?state=connected',
      // No pending record: no expiry is known for the provider-started flow.
      expiresAt: undefined,
    });
  });

  it('returns not_required when the connected flow config cannot start OAuth', async () => {
    mockGetServerByName.mockReturnValue({
      name: 'remote',
      status: 'connected',
      config: {},
    });
    jest.mocked(loadServerConfig).mockResolvedValue({
      type: 'streamable-http',
      url: 'https://remote.example/mcp',
      oauth: { enabled: false },
    } as any);

    await expect(getOrStartSharedOAuthAuthorization('remote')).resolves.toEqual({
      status: 'not_required',
      serverStatus: 'connected',
    });
    expect(mockReconnectServer).not.toHaveBeenCalled();
    expect(mockProviderCreate).not.toHaveBeenCalled();
  });

  it('reports unavailable when discovery fails during a connected flow', async () => {
    mockGetServerByName.mockReturnValue({
      name: 'remote',
      status: 'connected',
      client: {},
      config: {},
    });
    jest.mocked(loadServerConfig).mockResolvedValue({
      type: 'streamable-http',
      url: 'https://remote.example/mcp',
    } as any);
    jest.mocked(expandServerConfig).mockResolvedValue({
      type: 'streamable-http',
      url: 'https://remote.example/mcp',
    } as any);
    mockStartMcpAuthorization.mockRejectedValueOnce(
      new OAuthDiscoveryUnavailableError('no metadata'),
    );
    mockProviderCreate.mockResolvedValueOnce({ startMcpAuthorization: mockStartMcpAuthorization });

    await expect(getOrStartSharedOAuthAuthorization('remote')).resolves.toEqual({
      status: 'unavailable',
      serverStatus: 'connected',
    });
    expect(mockReconnectServer).not.toHaveBeenCalled();
  });

  it('reports connected with authorizationState unknown when a reconnect ends connected without a URL (#1801)', async () => {
    mockGetServerByName
      .mockReturnValueOnce(oauthRequiredServer('old', NOW - OAUTH_STATE_TTL_MS - 1))
      .mockReturnValue({ name: 'remote', status: 'connected', config: {} });
    // No persisted config to start a connected flow from.
    jest.mocked(loadServerConfig).mockResolvedValue(undefined as any);

    await expect(getOrStartSharedOAuthAuthorization('remote')).resolves.toEqual({
      status: 'connected',
      authorizationState: 'unknown',
    });
  });

  it('reports unavailable when the reconnect fails instead of publishing a URL', async () => {
    mockGetServerByName
      .mockReturnValueOnce(oauthRequiredServer('old', NOW - OAUTH_STATE_TTL_MS - 1))
      .mockReturnValue({ name: 'remote', status: 'disconnected', config: {} });

    await expect(getOrStartSharedOAuthAuthorization('remote')).resolves.toEqual({
      status: 'unavailable',
      serverStatus: 'disconnected',
    });
  });

  it('skips explicit OAuth discovery after reconnect when oauth.enabled is false (#1971)', async () => {
    mockGetServerByName.mockReturnValue({
      name: 'tdarr',
      status: 'connected',
      client: {},
      runtimeGeneration: 1,
      config: { oauth: { enabled: false } },
    });
    jest.mocked(loadServerConfig).mockResolvedValue({
      type: 'streamable-http',
      url: 'http://tdarr.example.com:8265/api/v2/mcp',
      headers: { 'x-api-key': 'secret' },
      oauth: { enabled: false },
    });

    await ensureSharedOAuthAuthorizationAfterReconnect('tdarr');

    expect(loadServerConfig).toHaveBeenCalledWith('tdarr');
    expect(expandServerConfig).not.toHaveBeenCalled();
  });

  it('starts explicit re-authorization when reconnect settles into oauth_required without a URL (expired token)', async () => {
    const expiredWithoutUrl = {
      name: 'calendarmcp',
      status: 'oauth_required',
      client: {},
      runtimeGeneration: 2,
      config: {
        type: 'streamable-http',
        url: 'https://calendarmcp.googleapis.com/mcp/v1',
        oauth: { accessToken: 'expired-token' },
      },
    };
    const withFreshUrl = oauthRequiredServer('reauth-state', NOW);
    mockGetServerByName
      .mockReturnValueOnce(expiredWithoutUrl)
      .mockReturnValueOnce(expiredWithoutUrl)
      .mockReturnValue(withFreshUrl);
    jest.mocked(loadServerConfig).mockResolvedValue(expiredWithoutUrl.config as any);
    jest.mocked(expandServerConfig).mockResolvedValue(expiredWithoutUrl.config as any);
    mockStartMcpAuthorization.mockResolvedValueOnce(undefined);
    mockProviderCreate.mockResolvedValueOnce({
      startMcpAuthorization: mockStartMcpAuthorization,
    });

    const result = await getOrStartSharedOAuthAuthorization('calendarmcp');

    expect(mockReconnectServer).toHaveBeenCalledWith('calendarmcp');
    expect(mockProviderCreate).toHaveBeenCalledWith(
      'calendarmcp',
      expiredWithoutUrl.config,
      expect.objectContaining({ isCurrent: expect.any(Function) }),
    );
    expect(mockStartMcpAuthorization).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: 'authorization_required',
      authorizationUrl: 'https://idp/authorize?state=reauth-state',
      expiresAt: NOW + OAUTH_STATE_TTL_MS,
    });
  });

  it('identifies OAuth re-authorization errors accurately', () => {
    expect(isOAuthReauthorizationError(new Error('OAuth access token expired; reconnect'))).toBe(
      true,
    );
    expect(
      isOAuthReauthorizationError(new Error('Missing OAuth issuer or refresh token; reconnect')),
    ).toBe(true);
    expect(
      isOAuthReauthorizationError(new Error('OAuth authorization required; reconnect')),
    ).toBe(true);
    expect(isOAuthReauthorizationError(new Error('Authorization required'))).toBe(true);
    expect(isOAuthReauthorizationError(new Error('ECONNREFUSED'))).toBe(false);
  });
});
