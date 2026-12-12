/// <reference types="jest" />

// GraphQL servers take a parallel branch in the tool-call path (#1657): the
// client returns the raw response body plus a flag for a GraphQL `errors`
// array, so a partial result must be reported as an error instead of success.

const mockLogToolCall = jest.fn().mockResolvedValue(undefined);

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn().mockImplementation(() => ({
    connect: jest.fn(),
    close: jest.fn(),
    getServerCapabilities: jest.fn(() => ({ tools: {} })),
    listTools: jest.fn().mockResolvedValue({ tools: [] }),
  })),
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
  registerOAuthClient: jest.fn(),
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
  saveToolsAsVectorEmbeddings: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({
    filterData: (data: any[]) => data,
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
    logToolCall: mockLogToolCall,
  })),
}));

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(() => jest.fn()),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => ({
    findAll: jest.fn(async () => []),
    findById: jest.fn(async () => undefined),
  })),
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn(async () => ({})),
  })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
    findByName: jest.fn(async () => undefined),
  })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((value: string) => value),
  replaceEnvVars: jest.fn((value: any) => value),
  getNameSeparator: jest.fn(() => '::'),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

import * as mcpService from '../../src/services/mcpService.js';

const SERVER_NAME = 'gql-server';
const TOOL_NAME = `${SERVER_NAME}::FindCustomer`;

const buildServerInfo = (callTool: jest.Mock, config: Record<string, unknown> = {}) =>
  ({
    name: SERVER_NAME,
    owner: 'admin',
    visibility: 'public',
    status: 'connected',
    enabled: true,
    error: null,
    createTime: 0,
    tools: [{ name: TOOL_NAME, inputSchema: { type: 'object', properties: {} } }],
    prompts: [],
    resources: [],
    graphqlClient: { callTool },
    config: { type: 'graphql', url: 'https://api.example.com/graphql', ...config },
  }) as any;

describe('GraphQL tool-call branch (#1657)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const callDirect = async (callTool: jest.Mock, config?: Record<string, unknown>) => {
    mcpService.setServerInfosForTest([buildServerInfo(callTool, config)]);
    return mcpService.handleCallToolRequest(
      { params: { name: TOOL_NAME, arguments: { id: '1' } } },
      { sessionId: 'session-1' },
    );
  };

  const callViaSmartRouting = async (callTool: jest.Mock) => {
    mcpService.setServerInfosForTest([buildServerInfo(callTool)]);
    return mcpService.handleCallToolRequest(
      {
        params: {
          name: 'call_tool',
          arguments: { toolName: TOOL_NAME, arguments: { id: '1' } },
        },
      },
      { sessionId: 'session-1', server: SERVER_NAME },
    );
  };

  it('returns the raw response body for a successful direct call', async () => {
    const callTool = jest
      .fn()
      .mockResolvedValue({ body: { data: { customer: { id: '1' } } }, hasErrors: false });

    const result: any = await callDirect(callTool);

    expect(callTool).toHaveBeenCalledWith('FindCustomer', { id: '1' }, undefined);
    expect(result).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ data: { customer: { id: '1' } } }) }],
    });
    expect(result.isError).toBeUndefined();
    expect(mockLogToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ server: SERVER_NAME, tool: 'FindCustomer', status: 'success' }),
    );
  });

  it('marks a partial result as an error on a direct call', async () => {
    const body = {
      data: { customer: null },
      errors: [{ message: 'Customer not found' }],
    };
    const callTool = jest.fn().mockResolvedValue({ body, hasErrors: true });

    const result: any = await callDirect(callTool);

    expect(result.isError).toBe(true);
    // The caller still sees the whole body, including the errors array.
    expect(JSON.parse(result.content[0].text)).toEqual(body);
    expect(mockLogToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', output: body }),
    );
  });

  it('marks a partial result as an error through the smart-routing call_tool path', async () => {
    const body = { data: null, errors: [{ message: 'Boom' }] };
    const callTool = jest.fn().mockResolvedValue({ body, hasErrors: true });

    const result: any = await callViaSmartRouting(callTool);

    expect(callTool).toHaveBeenCalledWith('FindCustomer', { id: '1' }, undefined);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual(body);
  });

  it('forwards only the configured passthrough headers from the request', async () => {
    const callTool = jest.fn().mockResolvedValue({ body: { data: {} }, hasErrors: false });

    mcpService.setServerInfosForTest([
      buildServerInfo(callTool, {
        graphql: { passthroughHeaders: ['X-Trace-Id', 'Authorization'] },
      }),
    ]);
    await mcpService.handleCallToolRequest(
      { params: { name: TOOL_NAME, arguments: {} } },
      {
        sessionId: 'session-1',
        headers: { 'X-Trace-Id': 'abc', Authorization: 'Bearer secret', 'X-Other': 'ignored' },
      },
    );

    expect(callTool).toHaveBeenCalledWith('FindCustomer', {}, { 'X-Trace-Id': 'abc' });
  });
});
