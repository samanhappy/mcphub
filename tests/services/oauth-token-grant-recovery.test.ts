/// <reference types="jest" />

/**
 * Recovery of the runtime authorization state through the trusted token-grant
 * path (#1801). A 401 marks the state `unauthorized`; the SDK then refreshes
 * the tokens (or completes an authorization-code exchange) and calls
 * `saveTokens` on the provider. The grant the authorization server just
 * accepted is trusted evidence, so the runtime state must be promoted to
 * `authorized` — through the same evidence path the dashboard reads.
 */

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn(),
  SSEClientTransport: jest.fn(),
  StreamableHTTPClientTransport: jest.fn(),
}));

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest.fn(),
}));

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
}));

jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  initializeOAuthForServer: jest.fn(),
  getRegisteredClient: jest.fn(),
  removeRegisteredClient: jest.fn(),
  fetchScopesFromServer: jest.fn(),
  createOAuthFetch: jest.fn().mockResolvedValue(jest.fn()),
}));

const mockPersistTokens = jest.fn();
jest.mock('../../src/services/oauthSettingsStore.js', () => ({
  clearOAuthData: jest.fn(),
  loadServerConfig: jest.fn(),
  mutateOAuthSettings: jest.fn(),
  persistClientCredentials: jest.fn(),
  persistTokens: (...args: unknown[]) => mockPersistTokens(...args),
  updatePendingAuthorization: jest.fn(),
}));

jest.mock('../../src/services/groupService.js', () => ({
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: jest.fn(() => ''),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({
    filterData: (data: unknown) => data,
  })),
}));

jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: jest.fn(() => false),
}));

jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({
    logToolCall: jest.fn(),
  })),
}));

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => ({
    findAll: jest.fn(async () => []),
    findById: jest.fn(async () => null),
  })),
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn(async () => ({})),
  })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((value: string) => value),
  replaceEnvVars: jest.fn((value: unknown) => value),
  getNameSeparator: jest.fn(() => '::'),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

import { MCPHubOAuthProvider } from '../../src/services/mcpOAuthProvider.js';
import { getServerByName, setServerInfosForTest } from '../../src/services/mcpService.js';
import type { ServerInfo } from '../../src/types/index.js';

const makeServerInfo = (options: {
  oauthConfig: Record<string, unknown>;
  oauth?: Record<string, unknown>;
}): ServerInfo =>
  ({
    name: 'upstream',
    status: 'connected',
    config: { oauth: options.oauthConfig },
    oauth: options.oauth ? { ...options.oauth } : undefined,
  }) as unknown as ServerInfo;

describe('runtime authorization recovery through a trusted token grant', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setServerInfosForTest([]);
  });

  it('restores authorized after a 401 when the refreshed grant is saved', async () => {
    // The server was connected with stored credentials, a protected call was
    // rejected with 401, and the dashboard shows unauthorized. The SDK then
    // refreshes the tokens and saves them on the same server instance.
    const serverInfo = makeServerInfo({
      oauthConfig: { accessToken: 'expired-token', refreshToken: 'refresh-token' },
      oauth: {
        authorizationState: 'unauthorized',
        authorizationUrl: 'https://as.example.com/authorize',
        state: 'stale-state',
      },
    });
    setServerInfosForTest([serverInfo]);
    mockPersistTokens.mockResolvedValue({
      oauth: { accessToken: 'new-access', refreshToken: 'new-refresh' },
    });

    const provider = new MCPHubOAuthProvider('upstream', {
      url: 'https://upstream.example/mcp',
      oauth: { accessToken: 'expired-token', refreshToken: 'refresh-token' },
    } as any);
    await provider.saveTokens({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      token_type: 'Bearer',
    });

    expect(getServerByName('upstream')).toBe(serverInfo);
    expect(serverInfo.oauth?.authorizationState).toBe('authorized');
    // The consumed flow fields stay cleared.
    expect(serverInfo.oauth?.authorizationUrl).toBeUndefined();
    expect(serverInfo.oauth?.state).toBeUndefined();
  });

  it('keeps the state unset when the grant is the first one (no stored credentials yet)', async () => {
    // A server connected without tokens completes its first authorization.
    // Without stored credentials at runtime the evidence path cannot promote
    // the state; it stays unset, exactly as before (#1801).
    const serverInfo = makeServerInfo({
      oauthConfig: { clientId: 'client-a' },
      oauth: { authorizationUrl: 'https://as.example.com/authorize', state: 'stale-state' },
    });
    setServerInfosForTest([serverInfo]);
    mockPersistTokens.mockResolvedValue({
      oauth: { clientId: 'client-a', accessToken: 'first-access' },
    });

    const provider = new MCPHubOAuthProvider('upstream', {
      url: 'https://upstream.example/mcp',
      oauth: { clientId: 'client-a' },
    } as any);
    await provider.saveTokens({
      access_token: 'first-access',
      token_type: 'Bearer',
    });

    expect(serverInfo.oauth).toBeUndefined();
  });

  it('keeps unauthorized when saving tokens is a no-op (no grant happened)', async () => {
    const serverInfo = makeServerInfo({
      oauthConfig: { accessToken: 'token-a', refreshToken: 'refresh-a' },
      oauth: { authorizationState: 'unauthorized' },
    });
    setServerInfosForTest([serverInfo]);

    const provider = new MCPHubOAuthProvider('upstream', {
      url: 'https://upstream.example/mcp',
      oauth: { accessToken: 'token-a', refreshToken: 'refresh-a' },
    } as any);
    // Identical tokens and no expiry change: saveTokens returns before any
    // grant evidence exists, so the rejected state is preserved.
    await provider.saveTokens({ access_token: 'token-a', token_type: 'Bearer' });

    expect(serverInfo.oauth?.authorizationState).toBe('unauthorized');
  });
});
