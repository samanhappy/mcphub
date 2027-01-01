/// <reference types="jest" />
import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

// Keep DNS deterministic while exercising the real SSRF URL validation.
jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
}));

const mockReconnectClient = {
  connect: jest.fn().mockResolvedValue(undefined),
  close: jest.fn(),
  registerCapabilities: jest.fn(),
  setRequestHandler: jest.fn(),
  getServerCapabilities: jest.fn(() => ({ tools: {} })),
  listTools: jest.fn().mockResolvedValue({
    tools: [
      {
        name: 'get_current_time',
        description: 'Get current time',
        inputSchema: { type: 'object' },
      },
    ],
  }),
  callTool: jest.fn().mockResolvedValue({
    content: [{ type: 'text', text: 'ok-after-reconnect' }],
    isError: false,
  }),
};

jest.mock('@modelcontextprotocol/client', () => {
  class MockSSEClientTransport {
    constructor(
      public url: URL,
      public options?: any,
    ) {}

    close = jest.fn();
  }

  class MockStreamableHTTPClientTransport {
    constructor(
      public url: URL,
      public options?: any,
    ) {}

    close = jest.fn();
  }
  return {
    ...jest.requireActual('@modelcontextprotocol/client'),
    Client: jest.fn().mockImplementation(() => mockReconnectClient),
    SSEClientTransport: MockSSEClientTransport,
    StreamableHTTPClientTransport: MockStreamableHTTPClientTransport,
  };
});

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest
    .fn()
    .mockImplementation(() => ({ start: jest.fn(), close: jest.fn() })),
}));

jest.mock('../../src/services/serverConfigEnvironment.js', () => {
  const actual = jest.requireActual('../../src/services/serverConfigEnvironment.js');
  return { ...actual, getServerEnvironment: jest.fn(actual.getServerEnvironment) };
});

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
    filterData: (data: any) => data,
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
  setupClientKeepAlive: jest.fn(
    jest.requireActual('../../src/services/keepAliveService.js').setupClientKeepAlive,
  ),
}));

const mockBaseFetch = jest.fn();
jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(() => mockBaseFetch),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

const mockServerDao = {
  setEnabled: jest.fn().mockResolvedValue(undefined),
  findAll: jest.fn(async () => []),
  findById: jest.fn(async () => ({
    name: 'clock-server',
    type: 'streamable-http',
    url: 'https://example.com/mcp',
    enabled: true,
  })),
};

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => mockServerDao),
  getGroupDao: jest.fn(() => ({
    findByName: jest.fn(async () => null),
    findById: jest.fn(async () => null),
  })),
  getUserDao: jest.fn(() => ({
    findByUsername: jest.fn(async () => null),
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
    findByUri: jest.fn(async () => undefined),
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  ...jest.requireActual('../../src/config/index.js'),
  getNameSeparator: jest.fn(() => '::'),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

import { setupClientKeepAlive } from '../../src/services/keepAliveService.js';
import * as mcpService from '../../src/services/mcpService.js';
import { getServerEnvironment } from '../../src/services/serverConfigEnvironment.js';
describe('mcpService reconnect config integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const createServerInfo = (initialCallTool: jest.Mock, transport?: any) => {
    const initialClientClose = jest.fn();

    return {
      name: 'clock-server',
      status: 'connected',
      enabled: true,
      tools: [{ name: 'clock-server::get_current_time' }],
      client: {
        callTool: initialCallTool,
        close: initialClientClose,
      },
      transport: transport ?? new StreamableHTTPClientTransport(new URL('https://example.com/mcp')),
      options: {},
      initialClientClose,
    };
  };

  it.each([true, false])(
    'preserves keepalive opt-in (%s) after shared tool reconnect',
    async (enabled) => {
      jest.useFakeTimers();
      const config = {
        name: 'clock-server',
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        enabled: true,
        enableKeepAlive: enabled,
        keepAliveInterval: 1000,
      };
      mockServerDao.findById.mockResolvedValueOnce(config);
      const serverInfo = createServerInfo(jest.fn().mockRejectedValue({ status: 404 })) as any;
      mcpService.setServerInfosForTest([serverInfo]);
      try {
        await setupClientKeepAlive(serverInfo, config);
        const oldTimer = serverInfo.keepAliveIntervalId;
        jest.mocked(setupClientKeepAlive).mockClear();
        const result = await mcpService.handleCallToolRequest(
          {
            params: {
              name: 'call_tool',
              arguments: { toolName: 'clock-server::get_current_time', arguments: {} },
            },
          },
          { sessionId: 'session-keepalive', server: 'clock-server' },
        );
        expect(result.isError).toBe(false);
        expect(jest.getTimerCount()).toBe(enabled ? 1 : 0);
        if (enabled) {
          expect(serverInfo.keepAliveIntervalId).toBeDefined();
          expect(serverInfo.keepAliveIntervalId).not.toBe(oldTimer);
          expect(setupClientKeepAlive).toHaveBeenCalledWith(serverInfo, config, {
            reconnectServer: expect.any(Function),
          });
          // A later outage must still be detected by the replacement timer.
          mockReconnectClient.listTools.mockRejectedValueOnce(new Error('upstream offline'));
          await jest.advanceTimersByTimeAsync(1000);
          expect(serverInfo.status).toBe('disconnected');
          expect(serverInfo.error).toContain('upstream offline');
          const configReads = mockServerDao.findById.mock.calls.length;
          expect(serverInfo.recovery?.nextAttemptAt).toBeDefined();
          await jest.advanceTimersByTimeAsync(10000);
          expect(mockServerDao.findById.mock.calls.length).toBeGreaterThan(configReads);
          expect(mockServerDao.findAll).toHaveBeenCalledTimes(1);
        }
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
        mcpService.setServerInfosForTest([]);
      }
    },
  );

  it.each([
    { status: 503 },
    { code: 'ECONNRESET' },
    new TypeError('fetch failed'),
    new Error('request failed', { cause: { code: 'ECONNREFUSED' } }),
  ])('schedules background recovery after a shared remote call fails: %j', async (error) => {
    jest.useFakeTimers();
    const serverInfo = createServerInfo(jest.fn().mockRejectedValue(error)) as any;
    serverInfo.config = { type: 'streamable-http', url: 'https://example.com/mcp' };
    mcpService.setServerInfosForTest([serverInfo]);
    try {
      await mcpService.handleCallToolRequest(
        {
          params: {
            name: 'call_tool',
            arguments: { toolName: 'clock-server::get_current_time', arguments: {} },
          },
        },
        { sessionId: 'outage', server: 'clock-server' },
      );
      expect(serverInfo.status).toBe('disconnected');
      expect(serverInfo.recovery?.nextAttemptAt).toBeGreaterThan(Date.now());
      expect(jest.getTimerCount()).toBe(1);
    } finally {
      mcpService.closeServer(serverInfo.name);
      mcpService.setServerInfosForTest([]);
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  describe.each(['scoped', 'full'])('health-check ownership after a %s reload', (reload) => {
    it.each(['disable', 'remove', 'shutdown'])('cancels recovery on %s', async (action) => {
      jest.useFakeTimers();
      const config = {
        name: 'clock-server',
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        enableKeepAlive: true,
        keepAliveInterval: 1000,
      };
      const info = createServerInfo(jest.fn()) as any;
      info.client.ping = jest.fn().mockRejectedValue(new Error('upstream offline'));
      const reconnect = jest.fn(async () => {
        throw new Error('Server not found');
      });
      mockServerDao.findAll.mockResolvedValue([
        config,
        { name: 'other-server', enabled: false, command: 'node' },
      ] as never);
      mcpService.setServerInfosForTest([info]);
      try {
        await setupClientKeepAlive(info, config, { reconnectServer: reconnect });
        await mcpService.initializeClientsFromSettings(
          false,
          reload === 'scoped' ? 'other-server' : undefined,
        );
        const live = mcpService.getServerByName(info.name)!;
        await jest.advanceTimersByTimeAsync(1000);
        const status = live.status;
        const recovery = live.recovery;
        if (action === 'disable') {
          expect((await mcpService.toggleServerStatus(info.name, false)).success).toBe(true);
        } else if (action === 'remove') {
          mcpService.closeServer(info.name);
          mcpService.setServerInfosForTest([]);
        } else {
          mcpService.cleanupAllServers();
        }
        expect(jest.getTimerCount()).toBe(0);
        expect(status).toBe('disconnected');
        expect(recovery?.nextAttemptAt).toBeGreaterThan(Date.now());
        await jest.advanceTimersByTimeAsync(600000);
        expect(reconnect).not.toHaveBeenCalled();
      } finally {
        mockServerDao.findAll.mockResolvedValue([]);
        mcpService.cleanupAllServers();
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    });
  });

  it('keeps backing off across asynchronous initialization failures and recovers without health probes', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const config = {
      name: 'clock-server',
      type: 'streamable-http',
      url: 'https://example.com/mcp',
    };
    mockServerDao.findAll.mockResolvedValue([config] as never);
    mockReconnectClient.connect.mockRejectedValue(new Error('offline'));
    mcpService.setServerInfosForTest([]);
    try {
      await mcpService.initializeClientsFromSettings(false);
      await jest.advanceTimersByTimeAsync(0);
      expect(mcpService.getServerByName(config.name)?.recovery?.nextAttemptAt).toBe(
        Date.now() + 5000,
      );
      for (const delay of [5000, 10000, 20000]) {
        await jest.advanceTimersByTimeAsync(delay);
      }
      const failed = mcpService.getServerByName(config.name)!;
      expect(failed.status).toBe('disconnected');
      expect(failed.recovery?.attempts).toBe(3);
      expect(failed.recovery?.nextAttemptAt).toBe(Date.now() + 40000);
      expect(jest.getTimerCount()).toBe(1);
      mockReconnectClient.connect.mockResolvedValue(undefined);
      await jest.advanceTimersByTimeAsync(40000);
      const recovered = mcpService.getServerByName(config.name)!;
      expect(recovered.status).toBe('connected');
      expect(recovered.recovery).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
      // A later transport closure starts a fresh retry cycle even without probes.
      recovered.client!.onclose!();
      expect(recovered.status).toBe('disconnected');
      expect(recovered.recovery?.nextAttemptAt).toBe(Date.now() + 5000);
      mcpService.cleanupAllServers();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      mockServerDao.findAll.mockResolvedValue([]);
      mockReconnectClient.connect.mockResolvedValue(undefined);
      mcpService.cleanupAllServers();
      jest.restoreAllMocks();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  describe('always-on stdio recovery', () => {
    const config = { name: 'local-server', type: 'stdio', command: 'node', args: ['fixture.js'] };

    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(Math, 'random').mockReturnValue(0);
      mockServerDao.findAll.mockResolvedValue([config] as never);
      mockServerDao.findById.mockResolvedValue(config as never);
      mockReconnectClient.connect.mockResolvedValue(undefined);
      mcpService.setServerInfosForTest([]);
    });

    afterEach(() => {
      mcpService.cleanupAllServers();
      mcpService.setServerInfosForTest([]);
      mockServerDao.findAll.mockResolvedValue([]);
      mockServerDao.findById.mockResolvedValue({
        name: 'clock-server',
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        enabled: true,
      });
      mockReconnectClient.connect.mockResolvedValue(undefined);
      jest.restoreAllMocks();
      jest.clearAllTimers();
      jest.useRealTimers();
    });

    const start = async () => {
      await mcpService.initializeClientsFromSettings(false);
      await jest.advanceTimersByTimeAsync(0);
      return mcpService.getServerByName(config.name)!;
    };

    it('restarts only the closed runtime, backs off on failure, and does not replay calls', async () => {
      const info = await start();
      expect(info.status).toBe('connected');
      expect(info.keepAliveIntervalId).toBeUndefined();
      const closed = info.client!.onclose!;
      closed();
      closed();
      expect(info.status).toBe('disconnected');
      expect(info.recovery?.nextAttemptAt).toBe(Date.now() + 5000);
      expect(jest.getTimerCount()).toBe(1);
      mockReconnectClient.connect.mockRejectedValueOnce(new Error('child failed to start'));
      await jest.advanceTimersByTimeAsync(5000);
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(2);
      const failed = mcpService.getServerByName(config.name)!;
      expect(failed.status).toBe('disconnected');
      expect(failed.recovery?.nextAttemptAt).toBe(Date.now() + 10000);
      await jest.advanceTimersByTimeAsync(10000);
      const recovered = mcpService.getServerByName(config.name)!;
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(3);
      expect(recovered.status).toBe('connected');
      expect(recovered.recovery).toBeUndefined();
      expect(mockReconnectClient.callTool).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each(['disabled', 'shutdown'])('does not respawn after %s', async (action) => {
      const info = await start();
      info.client!.onclose!();
      if (action === 'disabled') {
        expect((await mcpService.toggleServerStatus(info.name, false)).success).toBe(true);
      } else {
        mcpService.cleanupAllServers();
      }
      await jest.advanceTimersByTimeAsync(10000);
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('does not arm retries for an initial startup failure', async () => {
      mockReconnectClient.connect.mockRejectedValueOnce(new Error('bad startup'));
      const info = await start();
      expect(info.status).toBe('disconnected');
      expect(info.recovery).toBeUndefined();
      await jest.advanceTimersByTimeAsync(10000);
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
    });

    it('abandons recovery if shutdown happens during the config lookup', async () => {
      const info = await start();
      let releaseConfig!: (value: never) => void;
      mockServerDao.findById.mockReturnValueOnce(
        new Promise<never>((resolve) => {
          releaseConfig = resolve;
        }),
      );
      info.client!.onclose!();
      await jest.advanceTimersByTimeAsync(5000);
      expect(mockServerDao.findById).toHaveBeenCalledWith(info.name);
      mcpService.cleanupAllServers();
      releaseConfig(config as never);
      await jest.advanceTimersByTimeAsync(10000);
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    const pauseTransport = () => {
      let release!: (env: Record<string, string>) => void;
      const pending = new Promise<Record<string, string>>((resolve) => {
        release = resolve;
      });
      return { pending, release: () => release({}) };
    };

    it('discards an unstarted transport if shutdown happens during its construction', async () => {
      const info = await start();
      const paused = pauseTransport();
      const discarded = { start: jest.fn(), close: jest.fn() };
      jest.mocked(getServerEnvironment).mockReturnValueOnce(paused.pending);
      jest.mocked(StdioClientTransport).mockReturnValueOnce(discarded as never);

      info.client!.onclose!();
      await jest.advanceTimersByTimeAsync(5000);
      expect(getServerEnvironment).toHaveBeenCalledTimes(2);
      expect(StdioClientTransport).toHaveBeenCalledTimes(1);
      mcpService.cleanupAllServers();
      paused.release();
      await jest.advanceTimersByTimeAsync(10000);

      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
      expect(discarded.close).toHaveBeenCalledTimes(1);
      expect(mcpService.getServerByName(info.name)).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('does not start a published transport after shutdown cancels its handshake', async () => {
      const info = await start();
      const paused = pauseTransport();
      const replacement = { start: jest.fn(), close: jest.fn() };
      const startChild = replacement.start;
      jest.mocked(StdioClientTransport).mockReturnValueOnce(replacement as never);
      mockReconnectClient.connect.mockImplementationOnce(async (transport) => {
        await paused.pending;
        await transport.start();
      });

      info.client!.onclose!();
      await jest.advanceTimersByTimeAsync(5000);
      expect(mcpService.getServerByName(info.name)?.status).toBe('connecting');
      mcpService.cleanupAllServers();
      paused.release();
      await jest.advanceTimersByTimeAsync(10000);

      expect(startChild).not.toHaveBeenCalled();
      expect(replacement.close).toHaveBeenCalledTimes(1);
      expect(mcpService.getServerByName(info.name)).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('publishes both recoveries when two transport constructions overlap', async () => {
      const peer = { ...config, name: 'peer-server' };
      mockServerDao.findAll.mockResolvedValue([config, peer] as never);
      mockServerDao.findById
        .mockResolvedValueOnce(config as never)
        .mockResolvedValueOnce(peer as never);
      for (let i = 0; i < 4; i++) {
        jest.mocked(Client).mockImplementationOnce(() => ({ ...mockReconnectClient }) as never);
      }
      const info = await start();
      const peerInfo = mcpService.getServerByName(peer.name)!;
      const first = pauseTransport();
      const second = pauseTransport();
      jest
        .mocked(getServerEnvironment)
        .mockReturnValueOnce(first.pending)
        .mockReturnValueOnce(second.pending);

      info.client!.onclose!();
      peerInfo.client!.onclose!();
      await jest.advanceTimersByTimeAsync(5000);
      expect(getServerEnvironment).toHaveBeenCalledTimes(4);
      second.release();
      await jest.advanceTimersByTimeAsync(0);
      const recoveredPeer = mcpService.getServerByName(peer.name);
      expect(recoveredPeer?.status).toBe('connected');
      first.release();
      await jest.advanceTimersByTimeAsync(0);

      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(4);
      expect(mcpService.getServerByName(info.name)?.status).toBe('connected');
      expect(mcpService.getServerByName(peer.name)).toBe(recoveredPeer);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('keeps a recovered peer when a targeted reload publishes an older snapshot', async () => {
      const peer = { ...config, name: 'peer-server' };
      mockServerDao.findAll.mockResolvedValue([config, peer] as never);
      mockServerDao.findById.mockResolvedValueOnce(peer as never);
      for (let i = 0; i < 4; i++) {
        jest.mocked(Client).mockImplementationOnce(() => ({ ...mockReconnectClient }) as never);
      }
      const info = await start();
      const oldPeer = mcpService.getServerByName(peer.name);
      const paused = pauseTransport();
      jest.mocked(getServerEnvironment).mockReturnValueOnce(paused.pending);

      info.client!.onclose!();
      const reload = mcpService.reconnectServer(peer.name);
      await jest.advanceTimersByTimeAsync(0);
      expect(getServerEnvironment).toHaveBeenCalledTimes(3);
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(5000);
      const recovered = mcpService.getServerByName(info.name);
      expect(recovered).not.toBe(info);
      expect(recovered?.status).toBe('connected');
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(3);

      paused.release();
      await reload;
      await jest.advanceTimersByTimeAsync(0);
      expect(mcpService.getServerByName(info.name)).toBe(recovered);
      expect(mcpService.getServerByName(peer.name)).not.toBe(oldPeer);
      expect(mcpService.getServerByName(peer.name)?.status).toBe('connected');
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(4);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('does not publish stale visibility when settings change during recovery', async () => {
      const original = { ...config, visibility: 'public' };
      const updated = { ...config, visibility: 'private' };
      mockServerDao.findAll.mockResolvedValue([original] as never);
      mockServerDao.findById.mockResolvedValue(original as never);
      const info = await start();
      const paused = pauseTransport();
      const discarded = { start: jest.fn(), close: jest.fn() };
      jest.mocked(getServerEnvironment).mockReturnValueOnce(paused.pending);
      jest.mocked(StdioClientTransport).mockReturnValueOnce(discarded as never);

      info.client!.onclose!();
      await jest.advanceTimersByTimeAsync(5000);
      expect(getServerEnvironment).toHaveBeenCalledTimes(2);
      mcpService.updateServerInfoVisibility(info.name, 'private');
      mockServerDao.findById.mockResolvedValue(updated as never);
      paused.release();
      await jest.advanceTimersByTimeAsync(0);

      expect(mcpService.getServerByName(info.name)?.visibility).toBe('private');
      expect(discarded.close).toHaveBeenCalledTimes(1);
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(10000);
      const recovered = mcpService.getServerByName(info.name);
      expect(recovered?.status).toBe('connected');
      expect(recovered?.visibility).toBe('private');
      expect(recovered?.config?.visibility).toBe('private');
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(2);
    });

    it('backs off and retries when transport construction itself fails', async () => {
      const info = await start();
      jest.mocked(getServerEnvironment).mockRejectedValueOnce(new Error('temporary setup failure'));
      info.client!.onclose!();

      await jest.advanceTimersByTimeAsync(5000);
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
      const pending = mcpService.getServerByName(info.name);
      expect(pending?.status).toBe('disconnected');
      expect(pending?.error).toContain('temporary setup failure');
      expect(pending?.recovery?.nextAttemptAt).toBe(Date.now() + 10000);
      await jest.advanceTimersByTimeAsync(10000);

      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(2);
      expect(mcpService.getServerByName(info.name)?.status).toBe('connected');
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('does not replace the shared keepalive timer on isolated session reconnect', async () => {
    jest.useFakeTimers();
    const config = {
      name: 'clock-server',
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      enabled: true,
      perSessionClient: true,
      enableKeepAlive: true,
      keepAliveInterval: 1000,
    };
    mockServerDao.findById.mockResolvedValueOnce(config);
    const serverInfo = createServerInfo(jest.fn()) as any;
    serverInfo.config = config;
    const sharedClient = serverInfo.client;
    const sharedTransport = serverInfo.transport;
    mockReconnectClient.callTool.mockRejectedValueOnce({ status: 404 });
    mcpService.setServerInfosForTest([serverInfo]);
    try {
      await setupClientKeepAlive(serverInfo, config);
      const sharedTimer = serverInfo.keepAliveIntervalId;
      jest.mocked(setupClientKeepAlive).mockClear();
      const result = await mcpService.handleCallToolRequest(
        {
          params: {
            name: 'call_tool',
            arguments: { toolName: 'clock-server::get_current_time', arguments: {} },
          },
        },
        { sessionId: 'session-isolated-keepalive', server: 'clock-server' },
      );
      expect(result.isError).toBe(false);
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(2);
      expect(serverInfo.client).toBe(sharedClient);
      expect(serverInfo.transport).toBe(sharedTransport);
      expect(serverInfo.keepAliveIntervalId).toBe(sharedTimer);
      expect(jest.getTimerCount()).toBe(1);
      expect(setupClientKeepAlive).not.toHaveBeenCalled();
      expect(sharedClient.close).not.toHaveBeenCalled();
      expect(sharedTransport.close).not.toHaveBeenCalled();
    } finally {
      mcpService.deleteMcpServer('session-isolated-keepalive');
      jest.clearAllTimers();
      jest.useRealTimers();
      mcpService.setServerInfosForTest([]);
    }
  });

  it('reconnects when streamable-http tool calls fail with HTTP 404 session errors', async () => {
    const initialCallTool = jest.fn().mockRejectedValue({
      message:
        'Streamable HTTP error: Error POSTing to endpoint: {"jsonrpc":"2.0","id":"server-error","error":{"code":-32600,"message":"Session not found"}}',
      code: 404,
      name: 'Error',
    });
    const initialTransport = new StreamableHTTPClientTransport(new URL('https://example.com/mcp'));
    const serverInfo = createServerInfo(initialCallTool, initialTransport) as any;

    mcpService.setServerInfosForTest([serverInfo]);

    const result = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'call_tool',
          arguments: {
            toolName: 'clock-server::get_current_time',
            arguments: {},
          },
        },
      },
      {
        sessionId: 'session-1',
        server: 'clock-server',
      },
    );

    expect(result).toEqual({
      content: [{ type: 'text', text: 'ok-after-reconnect' }],
      isError: false,
    });
    expect(initialCallTool).toHaveBeenCalledTimes(1);
    expect(serverInfo.initialClientClose).toHaveBeenCalledTimes(1);
    expect(initialTransport.close).toHaveBeenCalledTimes(1);
    expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
    expect(mockReconnectClient.listTools).toHaveBeenCalledTimes(1);
    expect(mockReconnectClient.callTool).toHaveBeenCalledWith(
      { name: 'get_current_time', arguments: {} },
      {},
    );
  });

  it.each(['sse', 'streamable-http'])('expands URL credentials on %s reconnect', async (type) => {
    const previousToken = process.env.MCPHUB_TEST_RECONNECT_TOKEN;
    process.env.MCPHUB_TEST_RECONNECT_TOKEN = 'reconnect-secret';
    const rawConfig = {
      name: 'clock-server',
      type,
      url: 'https://example.com/mcp?token=${MCPHUB_TEST_RECONNECT_TOKEN}',
      enabled: true,
    };
    mockServerDao.findById.mockResolvedValueOnce(rawConfig);
    const initialTransport =
      type === 'sse'
        ? new SSEClientTransport(new URL('https://example.com/mcp?token=reconnect-secret'))
        : new StreamableHTTPClientTransport(
            new URL('https://example.com/mcp?token=reconnect-secret'),
          );
    const serverInfo = createServerInfo(
      jest
        .fn()
        .mockRejectedValue(
          type === 'sse'
            ? new Error('Error POSTing to endpoint (HTTP 400): Unknown session')
            : { status: 404 },
        ),
      initialTransport,
    ) as any;
    mcpService.setServerInfosForTest([serverInfo]);
    try {
      const result = await mcpService.handleCallToolRequest(
        {
          params: {
            name: 'call_tool',
            arguments: { toolName: 'clock-server::get_current_time', arguments: {} },
          },
        },
        { sessionId: 'session-1', server: 'clock-server' },
      );
      expect(result.isError).toBe(false);
      expect(serverInfo.transport.url.searchParams.get('token')).toBe('reconnect-secret');
      expect(serverInfo.status).toBe('connected');
      expect(mockReconnectClient.callTool).toHaveBeenCalledTimes(1);
      expect(rawConfig.url).toContain('${MCPHUB_TEST_RECONNECT_TOKEN}');
    } finally {
      if (previousToken === undefined) delete process.env.MCPHUB_TEST_RECONNECT_TOKEN;
      else process.env.MCPHUB_TEST_RECONNECT_TOKEN = previousToken;
      mcpService.setServerInfosForTest([]);
    }
  });

  describe('prompt and resource reads after an upstream restart', () => {
    const sessionGone = { status: 404 };
    const uri = 'clock://now';
    const sources = {
      prompt: {
        method: 'getPrompt' as const,
        answer: { messages: [{ role: 'user', content: { type: 'text', text: 'It is noon' } }] },
        read: (extra: object) =>
          mcpService.handleGetPromptRequest({ params: { name: 'clock-server::tell_time' } }, extra),
      },
      resource: {
        method: 'readResource' as const,
        answer: { contents: [{ uri, text: 'It is noon' }] },
        read: (extra: object) => mcpService.handleReadResourceRequest({ params: { uri } }, extra),
      },
    };
    const extra = { sessionId: 'reads' };

    const serve = (method: 'getPrompt' | 'readResource', oldRead: jest.Mock, more = {}) => {
      const info = createServerInfo(jest.fn()) as any;
      info.client[method] = oldRead;
      info.prompts = [{ name: 'clock-server::tell_time' }];
      info.resources = [{ uri, name: 'now' }];
      Object.assign(info, more);
      mcpService.setServerInfosForTest([info]);
      return info;
    };

    beforeEach(() => {
      const fresh = mockReconnectClient as any;
      fresh.getPrompt = jest.fn().mockResolvedValue(sources.prompt.answer);
      fresh.readResource = jest.fn().mockResolvedValue(sources.resource.answer);
    });

    afterEach(() => {
      delete (mockReconnectClient as any).getPrompt;
      delete (mockReconnectClient as any).readResource;
      mcpService.setServerInfosForTest([]);
    });

    it.each(['prompt', 'resource'] as const)('reconnects and reads the %s', async (kind) => {
      const { method, answer, read } = sources[kind];
      const info = serve(method, jest.fn().mockRejectedValue(sessionGone));

      expect(await read(extra)).toMatchObject(answer);
      expect(await read(extra)).toMatchObject(answer);

      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
      expect(info.initialClientClose).toHaveBeenCalledTimes(1);
      expect(info.client).toBe(mockReconnectClient);
      expect(info.status).toBe('connected');
      // The restarted server may have other tools, and no tool call will notice now.
      expect(mockReconnectClient.listTools).toHaveBeenCalledTimes(1);
    });

    it('opens one connection for reads that fail together', async () => {
      const info = serve('getPrompt', jest.fn().mockRejectedValue(sessionGone));
      info.client.readResource = jest.fn().mockRejectedValue(sessionGone);

      const [prompt, resource] = await Promise.all([
        sources.prompt.read(extra),
        sources.resource.read(extra),
      ]);

      expect(prompt).toMatchObject(sources.prompt.answer);
      expect(resource).toMatchObject(sources.resource.answer);
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
    });

    it('reads once more at most', async () => {
      serve('getPrompt', jest.fn().mockRejectedValue(sessionGone));
      (mockReconnectClient as any).getPrompt.mockRejectedValue(sessionGone);

      expect(await sources.prompt.read(extra)).toMatchObject({ isError: true });
      expect((mockReconnectClient as any).getPrompt).toHaveBeenCalledTimes(1);
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
    });

    it('marks the server disconnected when it cannot reconnect', async () => {
      const info = serve('getPrompt', jest.fn().mockRejectedValue(sessionGone));
      mockReconnectClient.connect.mockRejectedValueOnce(new Error('still starting'));

      expect(await sources.prompt.read(extra)).toMatchObject({ isError: true });
      expect(info.status).toBe('disconnected');
      expect(info.error).toContain('still starting');
    });

    it.each([
      ['another error', { status: 400 }, {}],
      ['a personal connection', sessionGone, { requestScoped: true }],
    ])('keeps the connection on %s', async (_case, error, more) => {
      const info = serve('getPrompt', jest.fn().mockRejectedValue(error), more);

      expect(await sources.prompt.read(extra)).toMatchObject({ isError: true });
      expect(mockReconnectClient.connect).not.toHaveBeenCalled();
      expect(info.initialClientClose).not.toHaveBeenCalled();
    });
  });

  describe('SSE tool call failures', () => {
    const callOverSse = async (error: unknown) => {
      const initialCallTool = jest.fn().mockRejectedValue(error);
      const serverInfo = createServerInfo(
        initialCallTool,
        new SSEClientTransport(new URL('https://example.com/sse')),
      ) as any;
      mcpService.setServerInfosForTest([serverInfo]);
      const result = await mcpService.handleCallToolRequest(
        {
          params: {
            name: 'call_tool',
            arguments: { toolName: 'clock-server::get_current_time', arguments: {} },
          },
        },
        { sessionId: 'session-1', server: 'clock-server' },
      );
      return { result, serverInfo, initialCallTool };
    };

    it.each([
      ['timeout', new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out')],
      ['closed connection', new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed')],
      ['tool error', new ProtocolError(-32603, 'Payment provider failed')],
      ['tool argument error', new ProtocolError(-32602, 'Unknown customer')],
      ['HTTP 502', new Error('Error POSTing to endpoint (HTTP 502): Bad Gateway'), 'disconnected'],
      ['network error', new TypeError('fetch failed'), 'disconnected'],
    ])('does not run the tool again after a %s', async (_, error, status = 'connected') => {
      const { result, serverInfo, initialCallTool } = await callOverSse(error);
      try {
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(error.message);
        expect(initialCallTool).toHaveBeenCalledTimes(1);
        expect(mockReconnectClient.callTool).not.toHaveBeenCalled();
        expect(serverInfo.initialClientClose).not.toHaveBeenCalled();
        expect(serverInfo.status).toBe(status);
      } finally {
        mcpService.closeServer('clock-server');
        mcpService.setServerInfosForTest([]);
      }
    });

    it.each([
      ['unknown session', new Error('Error POSTing to endpoint (HTTP 400): Unknown session')],
      ['missing session', new Error('Error POSTing to endpoint (HTTP 404): Not Found')],
      ['expired login', new UnauthorizedError()],
      ['closed client', new SdkError(SdkErrorCode.NotConnected, 'Not connected')],
      ['uninitialized session', new ProtocolError(-32602, 'Invalid request parameters')],
      [
        'uninitialized session on newer servers',
        new ProtocolError(-32602, 'Received request before initialization was complete'),
      ],
    ])('reconnects and retries when the upstream rejected the call: %s', async (_, error) => {
      const { result } = await callOverSse(error);
      expect(result.content[0].text).toBe('ok-after-reconnect');
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
      expect(mockReconnectClient.callTool).toHaveBeenCalledTimes(1);
      mcpService.setServerInfosForTest([]);
    });
  });

  it('reconnects when the HTTP status is exposed via error.status', async () => {
    const initialCallTool = jest.fn().mockRejectedValue({
      message: 'Streamable HTTP error: upstream session expired',
      status: 404,
      name: 'Error',
    });
    const serverInfo = createServerInfo(initialCallTool) as any;

    mcpService.setServerInfosForTest([serverInfo]);

    const result = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'call_tool',
          arguments: {
            toolName: 'clock-server::get_current_time',
            arguments: {},
          },
        },
      },
      {
        sessionId: 'session-1',
        server: 'clock-server',
      },
    );

    expect(result.isError).toBe(false);
    expect(serverInfo.initialClientClose).toHaveBeenCalledTimes(1);
    expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
  });

  it('does not reconnect for non-recoverable HTTP 400 errors', async () => {
    const initialCallTool = jest.fn().mockRejectedValue({
      message: 'Error POSTing to endpoint (HTTP 400 Bad Request)',
      status: 400,
      name: 'Error',
    });
    const serverInfo = createServerInfo(initialCallTool) as any;

    mcpService.setServerInfosForTest([serverInfo]);

    const result = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'call_tool',
          arguments: {
            toolName: 'clock-server::get_current_time',
            arguments: {},
          },
        },
      },
      {
        sessionId: 'session-1',
        server: 'clock-server',
      },
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('HTTP 400 Bad Request');
    expect(serverInfo.initialClientClose).not.toHaveBeenCalled();
    expect(mockReconnectClient.connect).not.toHaveBeenCalled();
  });

  describe.each(['sse', 'streamable-http'])('401 reported in a tool result over %s', (type) => {
    const unauthorized = {
      content: [{ type: 'text', text: JSON.stringify({ code: 401, message: 'Unauthorized' }) }],
      isError: false,
    };
    const setup = () => {
      const url = new URL('https://example.com/mcp');
      const initialCallTool = jest.fn().mockResolvedValue(unauthorized);
      const serverInfo = createServerInfo(
        initialCallTool,
        type === 'sse' ? new SSEClientTransport(url) : new StreamableHTTPClientTransport(url),
      ) as any;
      mcpService.setServerInfosForTest([serverInfo]);
      return { initialCallTool, serverInfo };
    };
    const call = () =>
      mcpService.handleCallToolRequest(
        {
          params: {
            name: 'call_tool',
            arguments: { toolName: 'clock-server::get_current_time', arguments: {} },
          },
        },
        { sessionId: 'session-1', server: 'clock-server' },
      );

    afterEach(() => {
      mcpService.closeServer('clock-server');
      mcpService.setServerInfosForTest([]);
    });

    it('reconnects for the next call without running the tool again', async () => {
      const { initialCallTool, serverInfo } = setup();

      const result = await call();

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('401');
      expect(initialCallTool).toHaveBeenCalledTimes(1);
      expect(mockReconnectClient.connect).toHaveBeenCalledTimes(1);
      expect(mockReconnectClient.callTool).not.toHaveBeenCalled();
      expect(serverInfo.status).toBe('connected');

      expect((await call()).content[0].text).toBe('ok-after-reconnect');
      expect(mockReconnectClient.callTool).toHaveBeenCalledTimes(1);
    });

    it('does not run the tool again when the reconnect fails', async () => {
      const { initialCallTool, serverInfo } = setup();
      mockReconnectClient.connect.mockRejectedValueOnce(new Error('offline'));

      const result = await call();

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('401');
      expect(initialCallTool).toHaveBeenCalledTimes(1);
      expect(serverInfo.status).toBe('disconnected');
    });
  });

  it('re-binds active resource subscriptions and updates supportsResourceSubscribe on shared tool reconnect', async () => {
    const initialSubscribe = jest.fn().mockResolvedValue({});
    const initialHandlers = new Map<string, (n: any) => void>();
    const initialClient = {
      callTool: jest.fn().mockRejectedValue({ status: 404 }),
      close: jest.fn(),
      getServerCapabilities: jest.fn(() => ({ resources: { subscribe: true } })),
      subscribeResource: initialSubscribe,
      unsubscribeResource: jest.fn().mockResolvedValue({}),
      setNotificationHandler: jest.fn((method: string, handler: (n: any) => void) => {
        initialHandlers.set(method, handler);
      }),
    };

    const newHandlers = new Map<string, (n: any) => void>();
    const newSubscribe = jest.fn().mockResolvedValue({});
    const originalCaps = mockReconnectClient.getServerCapabilities;
    const originalSub = (mockReconnectClient as any).subscribeResource;
    const originalUnsub = (mockReconnectClient as any).unsubscribeResource;
    const originalSetHandler = (mockReconnectClient as any).setNotificationHandler;
    mockReconnectClient.getServerCapabilities = jest.fn(() => ({
      tools: {},
      resources: { subscribe: true },
    }));
    (mockReconnectClient as any).subscribeResource = newSubscribe;
    (mockReconnectClient as any).unsubscribeResource = jest.fn().mockResolvedValue({});
    (mockReconnectClient as any).setNotificationHandler = jest.fn(
      (method: string, handler: (n: any) => void) => {
        newHandlers.set(method, handler);
      },
    );

    const serverInfo = {
      name: 'clock-server',
      status: 'connected',
      enabled: true,
      supportsResourceSubscribe: false,
      tools: [{ name: 'clock-server::get_current_time' }],
      resources: [{ uri: 'doc://live', name: 'live' }],
      client: initialClient,
      transport: new StreamableHTTPClientTransport(new URL('https://example.com/mcp')),
      options: {},
    } as any;
    mcpService.setServerInfosForTest([serverInfo]);

    const delivered: Array<{ downstreamUri: string }> = [];
    const revoked = jest.fn();
    try {
      await mcpService.subscribeResourceForClient({
        uri: 'doc://live',
        extra: { group: 'clock-server' },
        sessionId: 'reconnect-sub-session',
        protocol: 'legacy',
        deliver: (event) => {
          delivered.push({ downstreamUri: event.downstreamUri });
        },
        onRevoked: revoked,
      });
      expect(initialSubscribe).toHaveBeenCalledTimes(1);

      const result = await mcpService.handleCallToolRequest(
        {
          params: {
            name: 'call_tool',
            arguments: {
              toolName: 'clock-server::get_current_time',
              arguments: {},
            },
          },
        },
        {
          sessionId: 'session-reconnect-sub',
          server: 'clock-server',
        },
      );
      expect(result.isError).toBe(false);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(serverInfo.supportsResourceSubscribe).toBe(true);
      expect(initialClient.close).toHaveBeenCalledTimes(1);
      expect(newSubscribe).toHaveBeenCalledWith({ uri: 'doc://live' }, serverInfo.options);
      expect(revoked).not.toHaveBeenCalled();

      // Updates from the replaced old client must be ignored; new client delivers.
      initialHandlers.get('notifications/resources/updated')?.({
        method: 'notifications/resources/updated',
        params: { uri: 'doc://live' },
      });
      newHandlers.get('notifications/resources/updated')?.({
        method: 'notifications/resources/updated',
        params: { uri: 'doc://live' },
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(delivered).toEqual([{ downstreamUri: 'doc://live' }]);

      // Reconnecting to a server without subscribe drops capability and revokes.
      mockReconnectClient.getServerCapabilities = jest.fn(() => ({ tools: {} }));
      mockReconnectClient.callTool.mockRejectedValueOnce({ status: 404 });
      await mcpService.handleCallToolRequest(
        {
          params: {
            name: 'call_tool',
            arguments: {
              toolName: 'clock-server::get_current_time',
              arguments: {},
            },
          },
        },
        {
          sessionId: 'session-reconnect-sub-2',
          server: 'clock-server',
        },
      );
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(serverInfo.supportsResourceSubscribe).toBe(false);
      expect(revoked).toHaveBeenCalledTimes(1);
    } finally {
      await mcpService.resourceSubscriptions.reset();
      mockReconnectClient.getServerCapabilities = originalCaps;
      (mockReconnectClient as any).subscribeResource = originalSub;
      (mockReconnectClient as any).unsubscribeResource = originalUnsub;
      (mockReconnectClient as any).setNotificationHandler = originalSetHandler;
      mcpService.setServerInfosForTest([]);
    }
  });
});
