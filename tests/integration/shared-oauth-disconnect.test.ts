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
  expandServerConfig: jest.fn(async (config: ServerConfig) => {
    const expanded = structuredClone(config);
    if (expanded.oauth?.clientId === '${GOOGLE_CLIENT_ID}') {
      expanded.oauth.clientId = 'expanded-google-client-id';
    }
    if (expanded.oauth?.clientSecret === '${GOOGLE_CLIENT_SECRET}') {
      expanded.oauth.clientSecret = 'expanded-google-client-secret';
    }
    return expanded;
  }),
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
import { MCPHubOAuthProvider } from '../../src/services/mcpOAuthProvider.js';
import {
  getOrStartSharedOAuthAuthorization,
  refreshSharedOAuthAfterReload,
} from '../../src/services/sharedOAuthFlowService.js';
import { reconnectServer } from '../../src/services/mcpService.js';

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

  it('keeps ${ENV_VAR} client credentials expanded when the transport provider reloads pending state for callback exchange', async () => {
    const initialConfig: ServerConfig = {
      type: 'streamable-http',
      url: resourceUrl,
      owner: 'admin',
      oauth: {
        clientId: '${GOOGLE_CLIENT_ID}',
        clientSecret: '${GOOGLE_CLIENT_SECRET}',
        accessToken: 'stale-access-token',
      },
    };
    storedServers.set('env-sheets', initialConfig);
    runtimeServers.set('env-sheets', {
      name: 'env-sheets',
      status: 'connected',
      tools: [],
      prompts: [],
      resources: [],
      createTime: Date.now(),
      config: structuredClone(initialConfig),
    });

    await disconnectUpstreamOAuth('env-sheets', { scope: 'tokens' });

    const info = runtimeServers.get('env-sheets')!;
    expect(info.status).toBe('oauth_required');
    const authUrl = new URL(info.oauth!.authorizationUrl!);
    expect(authUrl.searchParams.get('client_id')).toBe('expanded-google-client-id');

    // Simulate the separate transport provider created during reconnectServer()
    // reloading discoveryState and codeVerifier during finishAuth().
    const transportProvider = await MCPHubOAuthProvider.create('env-sheets', {
      ...structuredClone(initialConfig),
      oauth: {
        clientId: 'expanded-google-client-id',
        clientSecret: 'expanded-google-client-secret',
      },
    });
    const discovery = await transportProvider.discoveryState();
    expect(discovery?.authorizationServerMetadata?.issuer).toBe(issuer);
    const verifier = await transportProvider.codeVerifier();
    expect(verifier).toBeTruthy();
    expect(transportProvider.clientInformation()).toMatchObject({
      client_id: 'expanded-google-client-id',
      client_secret: 'expanded-google-client-secret',
    });
  });

  it('refreshes an expired pendingAuthorization URL on reload when a shared OAuth server has no tokens', async () => {
    const initialConfig: ServerConfig = {
      type: 'streamable-http',
      url: resourceUrl,
      owner: 'admin',
      oauth: {
        clientId: 'google-client-id',
        clientSecret: 'google-client-secret',
        pendingAuthorization: {
          authorizationUrl: `${issuer}/o/oauth2/v2/auth?state=expired-state`,
          state: 'expired-state',
          codeVerifier: 'expired-verifier',
          createdAt: Date.now() - 20 * 60 * 1000,
        },
      },
    };
    storedServers.set('reload-sheets', initialConfig);
    runtimeServers.set('reload-sheets', {
      name: 'reload-sheets',
      status: 'connected',
      tools: [],
      prompts: [],
      resources: [],
      createTime: Date.now(),
      config: structuredClone(initialConfig),
      oauth: {
        authorizationUrl: `${issuer}/o/oauth2/v2/auth?state=expired-state`,
        state: 'expired-state',
      },
    });

    await refreshSharedOAuthAfterReload('reload-sheets', initialConfig);

    const info = runtimeServers.get('reload-sheets')!;
    expect(info.status).toBe('oauth_required');
    expect(info.oauth?.state).toBeDefined();
    expect(info.oauth?.state).not.toBe('expired-state');
    expect(info.oauth?.authorizationUrl).toContain(`state=${info.oauth!.state}`);

    const persisted = storedServers.get('reload-sheets')!;
    expect(persisted.oauth?.pendingAuthorization?.state).toBe(info.oauth!.state);
    expect(persisted.oauth?.pendingAuthorization?.codeVerifier).not.toBe('expired-verifier');
  });

  it('starts explicit authorization from Authorize when the refresh reconnect connects anonymously (#1682)', async () => {
    const expiredUrl = `${issuer}/o/oauth2/v2/auth?state=expired-state`;
    const initialConfig: ServerConfig = {
      type: 'streamable-http',
      url: resourceUrl,
      owner: 'admin',
      oauth: {
        clientId: 'google-client-id',
        clientSecret: 'google-client-secret',
        pendingAuthorization: {
          authorizationUrl: expiredUrl,
          state: 'expired-state',
          codeVerifier: 'expired-verifier',
          createdAt: Date.now() - 20 * 60 * 1000,
        },
      },
    };
    storedServers.set('authorize-sheets', initialConfig);
    runtimeServers.set('authorize-sheets', {
      name: 'authorize-sheets',
      status: 'oauth_required',
      tools: [],
      prompts: [],
      resources: [],
      createTime: Date.now(),
      config: structuredClone(initialConfig),
      oauth: { authorizationUrl: expiredUrl, state: 'expired-state' },
    });

    // reconnectServer (mocked above) connects without credentials and publishes
    // no URL, as an upstream that allows an anonymous handshake does.
    const result = await getOrStartSharedOAuthAuthorization('authorize-sheets');

    const info = runtimeServers.get('authorize-sheets')!;
    expect(info.status).toBe('oauth_required');
    expect(info.oauth?.state).toBeDefined();
    expect(info.oauth?.state).not.toBe('expired-state');
    expect(result).toMatchObject({
      status: 'authorization_required',
      authorizationUrl: info.oauth!.authorizationUrl,
    });
    const authUrl = new URL(info.oauth!.authorizationUrl!);
    expect(authUrl.searchParams.get('state')).toBe(info.oauth!.state);

    const persisted = storedServers.get('authorize-sheets')!;
    expect(persisted.oauth?.pendingAuthorization?.state).toBe(info.oauth!.state);
    expect(persisted.oauth?.pendingAuthorization?.codeVerifier).toBeTruthy();
    expect(persisted.oauth?.pendingAuthorization?.codeVerifier).not.toBe('expired-verifier');
  });

  it('does not start shared OAuth on reload for public servers without OAuth config or servers with existing tokens', async () => {
    const publicConfig: ServerConfig = {
      type: 'streamable-http',
      url: 'https://public.example.com/mcp',
      owner: 'admin',
    };
    storedServers.set('public-mcp', publicConfig);
    runtimeServers.set('public-mcp', {
      name: 'public-mcp',
      status: 'connected',
      tools: [],
      prompts: [],
      resources: [],
      createTime: Date.now(),
      config: structuredClone(publicConfig),
    });

    await refreshSharedOAuthAfterReload('public-mcp', publicConfig);
    expect(runtimeServers.get('public-mcp')!.status).toBe('connected');
    expect(mockCreateOAuthFetch).not.toHaveBeenCalled();

    const authedConfig: ServerConfig = {
      type: 'streamable-http',
      url: resourceUrl,
      owner: 'admin',
      oauth: {
        clientId: 'google-client-id',
        refreshToken: 'valid-refresh-token',
      },
    };
    storedServers.set('authed-sheets', authedConfig);
    runtimeServers.set('authed-sheets', {
      name: 'authed-sheets',
      status: 'connected',
      tools: [],
      prompts: [],
      resources: [],
      createTime: Date.now(),
      config: structuredClone(authedConfig),
    });

    await refreshSharedOAuthAfterReload('authed-sheets', authedConfig);
    expect(runtimeServers.get('authed-sheets')!.status).toBe('connected');
    expect(mockCreateOAuthFetch).not.toHaveBeenCalled();
  });

  describe('when the upstream connect outlasts the post-reconnect wait (#1679)', () => {
    const WAIT_BUDGET_MS = 3000;

    /**
     * Mirrors `reconnectServer`: it only schedules the connect. The entry gets
     * a new client and generation, starts as `connecting` (or `oauth_required`
     * with the persisted pending URL), and turns `connected` when the
     * handshake settles - but only if this connect still owns the entry.
     */
    const queueSlowReconnect = () => {
      const settles: Array<() => Promise<void>> = [];
      (reconnectServer as jest.Mock).mockImplementationOnce(async (name: string) => {
        const info = runtimeServers.get(name)!;
        const client = {} as ServerInfo['client'];
        const pending = storedServers.get(name)?.oauth?.pendingAuthorization;
        let resolve!: () => void;
        const connectingPromise = new Promise<void>((r) => {
          resolve = r;
        });
        info.client = client;
        info.runtimeGeneration = (info.runtimeGeneration ?? 0) + 1;
        info.connectingPromise = connectingPromise;
        if (pending?.authorizationUrl) {
          info.status = 'oauth_required';
          info.oauth = { authorizationUrl: pending.authorizationUrl, state: pending.state };
        } else {
          info.status = 'connecting';
          info.oauth = undefined;
        }
        settles.push(async () => {
          if (info.client === client) info.status = 'connected';
          if (info.connectingPromise === connectingPromise) info.connectingPromise = undefined;
          resolve();
          await connectingPromise;
        });
      });
      return () => settles[0]();
    };

    /** Waits for a flow to finish, whether it resolves or rejects. */
    const settled = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        () => undefined,
      );

    const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };

    const tokenlessConfig = (pendingState?: string): ServerConfig => ({
      type: 'streamable-http',
      url: resourceUrl,
      owner: 'admin',
      oauth: {
        clientId: 'google-client-id',
        clientSecret: 'google-client-secret',
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
        ...(pendingState
          ? {
              pendingAuthorization: {
                authorizationUrl: `${issuer}/o/oauth2/v2/auth?state=${pendingState}`,
                state: pendingState,
                codeVerifier: `${pendingState}-verifier`,
                createdAt: Date.now() - 20 * 60 * 1000,
              },
            }
          : {}),
      },
    });

    const addRuntime = (name: string, config: ServerConfig) => {
      storedServers.set(name, config);
      runtimeServers.set(name, {
        name,
        status: 'connected',
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        config: structuredClone(config),
      });
    };

    afterEach(() => {
      jest.useRealTimers();
    });

    it('starts authorization once a slow reconnect after disconnect settles', async () => {
      addRuntime('slow-disconnect', {
        ...tokenlessConfig(),
        oauth: { ...tokenlessConfig().oauth, accessToken: 'stale-access-token' },
      });
      const settle = queueSlowReconnect();

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      const disconnect = disconnectUpstreamOAuth('slow-disconnect', { scope: 'tokens' });
      await jest.advanceTimersByTimeAsync(WAIT_BUDGET_MS + 500);
      await disconnect;
      jest.useRealTimers();

      const info = runtimeServers.get('slow-disconnect')!;
      expect(info.status).toBe('connecting');

      await settle();
      await waitFor(() => info.status === 'oauth_required');

      expect(info.oauth?.authorizationUrl).toContain(`state=${info.oauth!.state}`);
      expect(storedServers.get('slow-disconnect')!.oauth?.pendingAuthorization?.state).toBe(
        info.oauth!.state,
      );
    });

    it('replaces an expired pending URL once a slow reconnect after reload settles', async () => {
      const config = tokenlessConfig('expired-state');
      addRuntime('slow-reload', config);
      const settle = queueSlowReconnect();

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      await reconnectServer('slow-reload');
      const reload = refreshSharedOAuthAfterReload('slow-reload', config);
      await jest.advanceTimersByTimeAsync(WAIT_BUDGET_MS + 500);
      await reload;
      jest.useRealTimers();

      const info = runtimeServers.get('slow-reload')!;
      await settle();
      await waitFor(
        () => info.status === 'oauth_required' && info.oauth?.state !== 'expired-state',
      );

      expect(info.oauth?.authorizationUrl).toContain(`state=${info.oauth!.state}`);
      expect(storedServers.get('slow-reload')!.oauth?.pendingAuthorization?.state).toBe(
        info.oauth!.state,
      );
    });

    it('starts a single authorization when a superseded slow connect settles alongside the live one', async () => {
      addRuntime('slow-overlap', tokenlessConfig());
      const startSpy = jest.spyOn(MCPHubOAuthProvider.prototype, 'startMcpAuthorization');
      const settleFirst = queueSlowReconnect();
      const settleSecond = queueSlowReconnect();

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      const disconnect = disconnectUpstreamOAuth('slow-overlap', { scope: 'tokens' });
      await jest.advanceTimersByTimeAsync(WAIT_BUDGET_MS + 500);
      await disconnect;

      await reconnectServer('slow-overlap');
      const reload = refreshSharedOAuthAfterReload(
        'slow-overlap',
        storedServers.get('slow-overlap')!,
      );
      await jest.advanceTimersByTimeAsync(WAIT_BUDGET_MS + 500);
      await reload;
      jest.useRealTimers();

      const info = runtimeServers.get('slow-overlap')!;
      // The live connect settles first, then the superseded one reports in.
      await Promise.all([settleSecond(), settleFirst()]);
      await waitFor(() => info.status === 'oauth_required');
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(storedServers.get('slow-overlap')!.oauth?.pendingAuthorization?.state).toBe(
        info.oauth!.state,
      );
      startSpy.mockRestore();
    });

    it('starts a single authorization when disconnect and reload both wait on the same slow connect', async () => {
      addRuntime('slow-shared-wait', tokenlessConfig());
      const startSpy = jest.spyOn(MCPHubOAuthProvider.prototype, 'startMcpAuthorization');
      const settleFirst = queueSlowReconnect();
      const settleSecond = queueSlowReconnect();

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      const disconnect = disconnectUpstreamOAuth('slow-shared-wait', { scope: 'tokens' });
      await jest.advanceTimersByTimeAsync(1000);

      // A reload lands while the disconnect is still waiting, so both end up
      // waiting on the reload's connect.
      await reconnectServer('slow-shared-wait');
      const reload = refreshSharedOAuthAfterReload(
        'slow-shared-wait',
        storedServers.get('slow-shared-wait')!,
      );
      await jest.advanceTimersByTimeAsync(WAIT_BUDGET_MS + 500);
      await Promise.all([disconnect, reload]);
      jest.useRealTimers();

      const info = runtimeServers.get('slow-shared-wait')!;
      await Promise.all([settleSecond(), settleFirst()]);
      await waitFor(() => info.status === 'oauth_required');
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(storedServers.get('slow-shared-wait')!.oauth?.pendingAuthorization?.state).toBe(
        info.oauth!.state,
      );
      startSpy.mockRestore();
    });

    it('keeps the newer authorization when a superseded follow-up finishes discovery after a later reload publishes', async () => {
      addRuntime('slow-late-discovery', tokenlessConfig());
      const startSpy = jest.spyOn(MCPHubOAuthProvider.prototype, 'startMcpAuthorization');
      const settleFirst = queueSlowReconnect();
      const settleSecond = queueSlowReconnect();

      // Pause the first follow-up's discovery until the later reload has published.
      let discoveryReached = false;
      let releaseDiscovery!: () => void;
      const discoveryGate = new Promise<void>((resolve) => {
        releaseDiscovery = resolve;
      });
      const defaultOAuthFetch = mockCreateOAuthFetch.getMockImplementation()!;
      mockCreateOAuthFetch.mockImplementationOnce(async (...args: unknown[]) => {
        const oauthFetch = await defaultOAuthFetch(...args);
        return async (input: RequestInfo | URL, init?: RequestInit) => {
          discoveryReached = true;
          await discoveryGate;
          return oauthFetch(input, init);
        };
      });

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      const disconnect = disconnectUpstreamOAuth('slow-late-discovery', { scope: 'tokens' });
      await jest.advanceTimersByTimeAsync(WAIT_BUDGET_MS + 500);
      await disconnect;
      jest.useRealTimers();

      // The disconnect's connect settles and its follow-up passes the ownership
      // check, then stalls in discovery.
      await settleFirst();
      await waitFor(() => discoveryReached);

      // A reload replaces the connection and publishes its own authorization.
      await reconnectServer('slow-late-discovery');
      const reload = refreshSharedOAuthAfterReload(
        'slow-late-discovery',
        storedServers.get('slow-late-discovery')!,
      );
      await settleSecond();
      await reload;

      const info = runtimeServers.get('slow-late-discovery')!;
      expect(info.status).toBe('oauth_required');
      const newerState = info.oauth!.state;
      const newerUrl = info.oauth!.authorizationUrl;
      expect(newerState).toBeTruthy();

      releaseDiscovery();
      await settled(startSpy.mock.results[0].value);

      expect(info.oauth?.state).toBe(newerState);
      expect(info.oauth?.authorizationUrl).toBe(newerUrl);
      const pending = storedServers.get('slow-late-discovery')!.oauth?.pendingAuthorization;
      expect(pending?.state).toBe(newerState);
      expect(pending?.authorizationUrl).toBe(newerUrl);
      startSpy.mockRestore();
    });

    it('does not publish onto a newer connection when a reload lands while a superseded follow-up persists', async () => {
      addRuntime('slow-late-persist', tokenlessConfig());
      const startSpy = jest.spyOn(MCPHubOAuthProvider.prototype, 'startMcpAuthorization');
      const settleFirst = queueSlowReconnect();
      const settleSecond = queueSlowReconnect();

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      const disconnect = disconnectUpstreamOAuth('slow-late-persist', { scope: 'tokens' });
      await jest.advanceTimersByTimeAsync(WAIT_BUDGET_MS + 500);
      await disconnect;
      jest.useRealTimers();

      // Pause the follow-up's write of its pending authorization.
      let persistReached = false;
      let releasePersist!: () => void;
      const persistGate = new Promise<void>((resolve) => {
        releasePersist = resolve;
      });
      const defaultUpdate = mockServerDao.update.getMockImplementation()!;
      mockServerDao.update.mockImplementation(async (name, patch) => {
        if (!persistReached && patch.oauth?.pendingAuthorization?.state) {
          persistReached = true;
          await persistGate;
        }
        return defaultUpdate(name, patch);
      });

      // The disconnect's connect settles; its follow-up passes the ownership
      // check and stalls while persisting.
      await settleFirst();
      await waitFor(() => persistReached);

      // A reconnect replaces the connection, which connects without needing a new authorization.
      await reconnectServer('slow-late-persist');
      await settleSecond();
      const info = runtimeServers.get('slow-late-persist')!;
      expect(info.status).toBe('connected');

      releasePersist();
      await settled(startSpy.mock.results[0].value);
      mockServerDao.update.mockImplementation(defaultUpdate);

      expect(info.status).toBe('connected');
      expect(info.oauth).toBeUndefined();
      startSpy.mockRestore();
    });
  });
});
