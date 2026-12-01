const mockFindByUsername = jest.fn();

// `openid-client` is ESM-only and reaches mcpService through oauthService.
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
jest.mock('../../src/services/sseService.js', () => ({ getGroup: jest.fn(() => '') }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
}));
jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({ filterData: (data: any) => data })),
}));
jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: jest.fn(() => false),
}));
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({ logToolCall: jest.fn() })),
}));

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({ findByUsername: mockFindByUsername }),
  getServerDao: () => ({
    findById: async () => null,
    findAll: async () => [],
    findByUrl: async () => null,
  }),
  getSystemConfigDao: () => ({ get: async () => ({}) }),
  getGroupDao: () => ({ findAll: async () => [] }),
  getBuiltinPromptDao: () => ({ findEnabled: async () => [] }),
  getBuiltinResourceDao: () => ({ findEnabled: async () => [] }),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getServerDao: () => ({
    findById: async () => null,
    findAll: async () => [],
    findByUrl: async () => null,
  }),
  getUserDao: () => ({ findByUsername: mockFindByUsername }),
  getSystemConfigDao: () => ({ get: async () => ({}) }),
  getSettingsDao: () => ({ get: async () => ({}) }),
  getGroupDao: () => ({ findAll: async () => [] }),
  getVectorSearchDao: () => ({}),
}));

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest.fn().mockImplementation((options: unknown) => ({
    options,
    close: jest.fn(),
  })),
}));

import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  createTransportFromConfig,
  disconnectStdioServersForUser,
  getServerByName,
  setServerInfosForTest,
} from '../../src/services/mcpService.js';
import type { ServerConfig } from '../../src/types/index.js';

const stdioConfig = (owner: string): ServerConfig =>
  ({
    type: 'stdio',
    command: 'node',
    args: ['server.js'],
    owner,
    env: { USER_KEY: 'value' },
  }) as ServerConfig;

describe('runtime stdio owner permission enforcement', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, HUB_SECRET: 'should-not-leak' };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('spawns stdio server for a non-admin owner with allowStdioInstall without leaking hub process.env', async () => {
    mockFindByUsername.mockResolvedValue({
      username: 'alice',
      isAdmin: false,
      allowStdioInstall: true,
      disabled: false,
    });

    await createTransportFromConfig('alice-stdio', stdioConfig('alice'));

    expect(StdioClientTransport).toHaveBeenCalledTimes(1);
    const options = (StdioClientTransport as unknown as jest.Mock).mock.calls[0][0] as {
      env: Record<string, string>;
    };
    expect(options.env.USER_KEY).toBe('value');
    expect(options.env.HUB_SECRET).toBeUndefined();
    expect(typeof options.env.PATH).toBe('string');
  });

  it('refuses to spawn stdio server when owner lacks allowStdioInstall', async () => {
    mockFindByUsername.mockResolvedValue({
      username: 'alice',
      isAdmin: false,
      allowStdioInstall: false,
      disabled: false,
    });

    await expect(createTransportFromConfig('alice-stdio', stdioConfig('alice'))).rejects.toThrow(
      /stdio installation permission/i,
    );
    expect(StdioClientTransport).not.toHaveBeenCalled();
  });

  it('refuses to spawn stdio server when owner is disabled or missing', async () => {
    mockFindByUsername.mockResolvedValueOnce({
      username: 'alice',
      isAdmin: false,
      allowStdioInstall: true,
      disabled: true,
    });
    await expect(createTransportFromConfig('alice-stdio', stdioConfig('alice'))).rejects.toThrow(
      /stdio installation permission/i,
    );

    mockFindByUsername.mockResolvedValueOnce(null);
    await expect(createTransportFromConfig('ghost-stdio', stdioConfig('ghost'))).rejects.toThrow(
      /stdio installation permission/i,
    );
    expect(StdioClientTransport).not.toHaveBeenCalled();
  });

  it('disconnectStdioServersForUser closes only the target user stdio servers', () => {
    const aliceStdioClientClose = jest.fn();
    const aliceStdioTransportClose = jest.fn();
    const aliceHttpClientClose = jest.fn();
    const bobStdioClientClose = jest.fn();

    setServerInfosForTest([
      {
        name: 'alice-stdio',
        enabled: true,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: 1,
        client: { close: aliceStdioClientClose } as any,
        transport: { close: aliceStdioTransportClose } as any,
        config: { type: 'stdio', command: 'node', args: ['a.js'], owner: 'alice' },
      },
      {
        name: 'alice-http',
        enabled: true,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: 1,
        client: { close: aliceHttpClientClose } as any,
        config: { type: 'streamable-http', url: 'https://example.com/mcp', owner: 'alice' },
      },
      {
        name: 'bob-stdio',
        enabled: true,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: 1,
        client: { close: bobStdioClientClose } as any,
        config: { type: 'stdio', command: 'node', args: ['b.js'], owner: 'bob' },
      },
    ]);

    try {
      disconnectStdioServersForUser('alice');

      expect(aliceStdioClientClose).toHaveBeenCalledTimes(1);
      expect(aliceStdioTransportClose).toHaveBeenCalledTimes(1);
      expect(getServerByName('alice-stdio')?.status).toBe('disconnected');
      expect(getServerByName('alice-stdio')?.error).toMatch(/stdio installation permission/i);

      expect(aliceHttpClientClose).not.toHaveBeenCalled();
      expect(getServerByName('alice-http')?.status).toBe('connected');

      expect(bobStdioClientClose).not.toHaveBeenCalled();
      expect(getServerByName('bob-stdio')?.status).toBe('connected');
    } finally {
      setServerInfosForTest([]);
    }
  });
});
