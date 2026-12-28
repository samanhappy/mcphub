/// <reference types="jest" />

const mockCallTool = jest.fn().mockResolvedValue({
  content: [{ type: 'text', text: 'ok' }],
  isError: false,
});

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

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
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

const mockLogToolCall = jest.fn().mockResolvedValue(undefined);
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({
    logToolCall: mockLogToolCall,
  })),
}));

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

// Keep the SSRF guard deterministic while exercising the reconnect path.
jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
}));

jest.mock('../../src/dao/index.js', () => {
  const serverDao = {
    findAll: jest.fn(async () => []),
    findById: jest.fn(async () => null),
  };
  return {
    getServerDao: jest.fn(() => serverDao),
    getSystemConfigDao: jest.fn(() => ({
      get: jest.fn(async () => ({})),
    })),
    getBuiltinPromptDao: jest.fn(() => ({
      findEnabled: jest.fn(async () => []),
    })),
    getBuiltinResourceDao: jest.fn(() => ({
      findEnabled: jest.fn(async () => []),
    })),
  };
});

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


import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { getServerDao } from '../../src/dao/index.js';
import {
  applyToolCallAuthorizationEvidence,
  classifyToolCallAuthorization,
  handleCallToolRequest,
  setServerInfosForTest,
} from '../../src/services/mcpService.js';
import type { ServerInfo } from '../../src/types/index.js';

describe('classifyToolCallAuthorization', () => {
  it('maps 401 status to unauthorized', () => {
    expect(classifyToolCallAuthorization({ status: 401 })).toBe('unauthorized');
  });

  it('maps a bare 403 policy denial to unknown', () => {
    expect(classifyToolCallAuthorization({ status: 403, message: 'IP denied' })).toBe('unknown');
  });

  it('maps a 403 with an explicit insufficient_scope signal to insufficient_scope', () => {
    expect(
      classifyToolCallAuthorization({ status: 403, message: 'insufficient_scope' }),
    ).toBe('insufficient_scope');
    expect(
      classifyToolCallAuthorization({ status: 403, message: 'Insufficient Scope' }),
    ).toBe('insufficient_scope');
  });

  it('maps an MCP error payload with a bare HTTP 403 to unknown', () => {
    expect(
      classifyToolCallAuthorization(
        new Error('Error POSTing to endpoint (HTTP 403): Forbidden'),
      ),
    ).toBe('unknown');
  });

  it('maps an MCP error payload with HTTP 403 plus insufficient_scope to insufficient_scope', () => {
    expect(
      classifyToolCallAuthorization(
        new Error('Error POSTing to endpoint (HTTP 403): insufficient_scope'),
      ),
    ).toBe('insufficient_scope');
  });

  it('maps an MCP error payload with HTTP 401 to unauthorized', () => {
    expect(
      classifyToolCallAuthorization(new Error('Error POSTing to endpoint (HTTP 401)')),
    ).toBe('unauthorized');
  });

  it('maps timeouts and 5xx to unknown', () => {
    expect(classifyToolCallAuthorization(new Error('timeout exceeded'))).toBe('unknown');
    expect(classifyToolCallAuthorization({ status: 503 })).toBe('unknown');
  });

  it('maps an expired access token with no refresh token to unauthorized', () => {
    // The provider throws a plain error with no status code when the access
    // token is expired and cannot be refreshed (#1997 error text). A stale
    // authorized state must not survive it (#1801, P1).
    expect(
      classifyToolCallAuthorization(new Error('OAuth access token expired; reconnect')),
    ).toBe('unauthorized');
  });

  it('maps a missing refresh token or issuer to unauthorized', () => {
    expect(
      classifyToolCallAuthorization(new Error('Missing OAuth issuer or refresh token; reconnect')),
    ).toBe('unauthorized');
  });
});

const makeServerInfo = (options: {
  oauthConfig?: Record<string, unknown>;
  authorizationState?: 'authorized' | 'unauthorized' | 'unknown';
} = {}): ServerInfo =>
  ({
    name: 'test-server',
    status: 'connected',
    config: options.oauthConfig ? { oauth: options.oauthConfig } : undefined,
    oauth: options.authorizationState ? { authorizationState: options.authorizationState } : undefined,
  }) as unknown as ServerInfo;

describe('applyToolCallAuthorizationEvidence', () => {
  it('keeps the existing state when a plain success cannot establish protection', () => {
    // A public tool can succeed anonymously while a token is stored; its
    // success proves nothing about the credentials, so the state is kept
    // (#1801, P2).
    const serverInfo = makeServerInfo({
      oauthConfig: { accessToken: 'token-a' },
      authorizationState: 'unknown',
    });
    applyToolCallAuthorizationEvidence(serverInfo, { outcome: 'success' });
    expect(serverInfo.oauth?.authorizationState).toBe('unknown');
  });

  it('keeps the state unchanged when a call succeeds without stored credentials', () => {
    const serverInfo = makeServerInfo({
      oauthConfig: { clientId: 'client-a' },
      authorizationState: 'unknown',
    });
    applyToolCallAuthorizationEvidence(serverInfo, { outcome: 'success' });
    expect(serverInfo.oauth?.authorizationState).toBe('unknown');
  });

  it('marks a 401 as unauthorized', () => {
    const serverInfo = makeServerInfo({
      oauthConfig: { accessToken: 'token-a' },
      authorizationState: 'authorized',
    });
    applyToolCallAuthorizationEvidence(serverInfo, { outcome: 'unauthorized' });
    expect(serverInfo.oauth?.authorizationState).toBe('unauthorized');
  });

  it('keeps the previous state and credentials on a bare 403', () => {
    const serverInfo = makeServerInfo({
      oauthConfig: { accessToken: 'token-a' },
      authorizationState: 'authorized',
    });
    applyToolCallAuthorizationEvidence(serverInfo, { outcome: 'unknown' });
    expect(serverInfo.oauth?.authorizationState).toBe('authorized');
  });

  it('keeps the previous state on a timeout', () => {
    const serverInfo = makeServerInfo({
      oauthConfig: { accessToken: 'token-a' },
      authorizationState: 'unknown',
    });
    applyToolCallAuthorizationEvidence(serverInfo, { outcome: 'unknown' });
    expect(serverInfo.oauth?.authorizationState).toBe('unknown');
  });

  it('does not trigger reauthorization on insufficient_scope', () => {
    const serverInfo = makeServerInfo({
      oauthConfig: { accessToken: 'token-a', refreshToken: 'refresh-a' },
      authorizationState: 'authorized',
    });
    applyToolCallAuthorizationEvidence(serverInfo, { outcome: 'insufficient_scope' });
    expect(serverInfo.oauth?.authorizationState).toBe('authorized');
    expect(serverInfo.config?.oauth?.accessToken).toBe('token-a');
    expect(serverInfo.config?.oauth?.refreshToken).toBe('refresh-a');
  });

  it('does nothing when the server has no OAuth configuration', () => {
    const serverInfo = makeServerInfo();
    applyToolCallAuthorizationEvidence(serverInfo, { outcome: 'success' });
    expect(serverInfo.oauth).toBeUndefined();
  });

  it('keeps unauthorized when a plain success follows a 401 (public tool)', () => {
    // A public tool can succeed anonymously after the stored credentials were
    // rejected; its success says nothing about the credentials (#1801).
    const serverInfo = makeServerInfo({
      oauthConfig: { accessToken: 'token-a' },
      authorizationState: 'unauthorized',
    });
    applyToolCallAuthorizationEvidence(serverInfo, { outcome: 'success' });
    expect(serverInfo.oauth?.authorizationState).toBe('unauthorized');
  });

  it('restores authorized when a verified protected success follows a 401', () => {
    const serverInfo = makeServerInfo({
      oauthConfig: { accessToken: 'token-a' },
      authorizationState: 'unauthorized',
    });
    applyToolCallAuthorizationEvidence(serverInfo, { outcome: 'success', protected: true });
    expect(serverInfo.oauth?.authorizationState).toBe('authorized');
  });

  it('promotes unknown to authorized only with verified protected evidence', () => {
    const serverInfo = makeServerInfo({
      oauthConfig: { accessToken: 'token-a' },
      authorizationState: 'unknown',
    });
    applyToolCallAuthorizationEvidence(serverInfo, { outcome: 'success', protected: true });
    expect(serverInfo.oauth?.authorizationState).toBe('authorized');
  });
});

describe('callToolWithReconnect authorization evidence (through handleCallToolRequest)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const createWrapperServerInfo = (callToolImpl: jest.Mock) =>
    ({
      name: 'auth-server',
      status: 'connected',
      enabled: true,
      tools: [{ name: 'auth-server::do_thing' }, { name: 'auth-server::public_tool' }],
      client: { callTool: callToolImpl, close: jest.fn() },
      transport: {},
      options: {},
      config: { oauth: { accessToken: 'token-a' } },
      oauth: { authorizationState: 'unknown' },
    }) as unknown as ServerInfo;

  const callThroughWrapper = async (toolName = 'do_thing') =>
    handleCallToolRequest(
      {
        params: {
          name: 'call_tool',
          arguments: { toolName: `auth-server::${toolName}`, arguments: {} },
        },
      },
      { sessionId: 'session-1', server: 'auth-server' },
    );

  it('does not mark authorization verified when the tool reports an MCP error', async () => {
    // An isError result can be an access denial reported by the tool itself;
    // it must not turn the badge green (#1801, P1).
    const callTool = jest.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'Access denied' }],
      isError: true,
    });
    const serverInfo = createWrapperServerInfo(callTool);
    setServerInfosForTest([serverInfo]);

    await callThroughWrapper();

    expect(serverInfo.oauth?.authorizationState).toBe('unknown');
  });

  it('keeps the existing state when the tool call succeeds', async () => {
    // A plain success cannot establish that the operation was protected, so
    // the wrapper keeps the existing state instead of promoting unknown to
    // authorized (#1801, P2).
    const callTool = jest.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });
    const serverInfo = createWrapperServerInfo(callTool);
    setServerInfosForTest([serverInfo]);

    await callThroughWrapper();

    expect(serverInfo.oauth?.authorizationState).toBe('unknown');
  });

  it('promotes a previously-401 tool only after its own later success', async () => {
    const callTool = jest
      .fn()
      .mockRejectedValueOnce(new Error('Error POSTing to endpoint (HTTP 401)'))
      .mockResolvedValue({ content: [{ type: 'text', text: 'ok' }], isError: false });
    const serverInfo = createWrapperServerInfo(callTool);
    setServerInfosForTest([serverInfo]);

    await callThroughWrapper();
    expect(serverInfo.oauth?.authorizationState).toBe('unauthorized');

    await callThroughWrapper('public_tool');
    expect(serverInfo.oauth?.authorizationState).toBe('unauthorized');

    await callThroughWrapper();
    expect(serverInfo.oauth?.authorizationState).toBe('authorized');
  });

  it('does not promote a previously-401 tool when its later result is an MCP error', async () => {
    const callTool = jest
      .fn()
      .mockRejectedValueOnce(new Error('Error POSTing to endpoint (HTTP 401)'))
      .mockResolvedValue({ content: [{ type: 'text', text: 'Access denied' }], isError: true });
    const serverInfo = createWrapperServerInfo(callTool);
    setServerInfosForTest([serverInfo]);

    await callThroughWrapper();
    expect(serverInfo.oauth?.authorizationState).toBe('unauthorized');

    await callThroughWrapper();
    expect(serverInfo.oauth?.authorizationState).toBe('unauthorized');
  });

  it('marks unauthorized when the provider reports authorization required during the call', async () => {
    // With an OAuth provider attached, the SDK handles the first 401 through
    // onUnauthorized; when user sign-in is needed the provider throws
    // OAuthAuthorizationRequiredError without a status code. The real error
    // shape — not a hand-built { status: 401 } — must reach the unauthorized
    // branch (#1801, P2).
    const callTool = jest.fn().mockRejectedValue(
      new Error(
        'OAuth authorization required for server auth-server. Please complete OAuth flow via web UI.',
      ),
    );
    const serverInfo = createWrapperServerInfo(callTool);
    setServerInfosForTest([serverInfo]);

    // The wrapper reports tool-call errors as an isError result rather than
    // throwing; the classification still happens on the real error shape.
    const result = await callThroughWrapper();
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result?.content)).toMatch(/OAuth authorization required/);

    expect(serverInfo.oauth?.authorizationState).toBe('unauthorized');
  });

  it('keeps the badge unchanged when the reconnect fails and the original client handles the retry', async () => {
    // The first attempt is rejected with 401; the reconnect itself fails (no
    // stored configuration), so the retry succeeds on the ORIGINAL client.
    // That success never exercised the fresh credentials, so it is not
    // evidence the badge may rely on: the badge stays unchanged (#1812).
    const callTool = jest
      .fn()
      .mockRejectedValueOnce(new Error('Error POSTing to endpoint (HTTP 401)'))
      .mockResolvedValue({
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      });
    const serverInfo = createWrapperServerInfo(callTool);
    serverInfo.transport = new (StreamableHTTPClientTransport as any)();
    setServerInfosForTest([serverInfo]);

    const result = await callThroughWrapper();

    expect(result).toMatchObject({ isError: false });
    expect(serverInfo.oauth?.authorizationState).toBe('unknown');
  });

  it('restores authorized when a 401 is followed by a reconnect and a successful retry on the new client', async () => {
    // The first attempt is rejected with 401; the wrapper reconnects to a
    // fresh client and the same call then succeeds there. The retry on the
    // new client is real-caller evidence that the operation requires the
    // current credentials, so the badge returns to authorized (#1801, #1812).
    const newClientCallTool = jest.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });
    const newClient = {
      connect: jest.fn().mockResolvedValue(undefined),
      close: jest.fn(),
      registerCapabilities: jest.fn(),
      setRequestHandler: jest.fn(),
      getServerCapabilities: jest.fn(() => ({})),
      getProtocolEra: jest.fn(() => 'modern'),
      listTools: jest.fn().mockResolvedValue({ tools: [] }),
      callTool: newClientCallTool,
    };
    jest.mocked(Client).mockImplementationOnce(() => newClient as any);
    jest.mocked(getServerDao().findById).mockResolvedValueOnce({
      name: 'auth-server',
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      enabled: true,
    });

    const callTool = jest
      .fn()
      .mockRejectedValueOnce(new Error('Error POSTing to endpoint (HTTP 401)'))
      .mockResolvedValue({
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      });
    const serverInfo = createWrapperServerInfo(callTool);
    serverInfo.transport = new (StreamableHTTPClientTransport as any)();
    setServerInfosForTest([serverInfo]);

    const result = await callThroughWrapper();

    expect(result).toMatchObject({ isError: false });
    expect(newClientCallTool).toHaveBeenCalled();
    expect(serverInfo.oauth?.authorizationState).toBe('authorized');
  });
});
