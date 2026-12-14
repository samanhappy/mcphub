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


import { classifyToolCallAuthorization } from '../../src/services/mcpService.js';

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
});
