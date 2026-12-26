import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandEnvVars, getSettingsPath, replaceEnvVars } from '../../src/config/index.js';
/// <reference types="jest" />

// Regression tests for issue #1029: startOnDemand servers could never be woken.
// The wake-up went through reconnectServer -> initializeClientsFromSettings,
// which skips the connect for on-demand servers, resolves before the
// fire-and-forget handshake completes, and rebuilds serverInfos (leaving the
// caller with a stale object). These tests exercise the fixed regular tool-call
// path and tool-list visibility through the public handleCallToolRequest /
// handleListToolsRequest entry points.

const mockCallTool = jest.fn();
const mockListTools = jest.fn();
const mockConnect = jest.fn().mockResolvedValue(undefined);

const mockClient = {
  registerCapabilities: jest.fn(),
  setRequestHandler: jest.fn(),
  connect: mockConnect,
  close: jest.fn(),
  getServerVersion: jest.fn(() => ({ version: '1.0.0' })),
  getInstructions: jest.fn(() => undefined),
  getServerCapabilities: jest.fn(() => ({ tools: {} })),
  listTools: mockListTools,
  listPrompts: jest.fn().mockResolvedValue({ prompts: [] }),
  getPrompt: jest.fn(),
  listResources: jest.fn().mockResolvedValue({ resources: [] }),
  callTool: mockCallTool,
};

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn().mockImplementation(() => mockClient),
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
  normalizeGroupServers: jest.requireActual('../../src/services/groupService.js')
    .normalizeGroupServers,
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
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(() => jest.fn()),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

const mockFindAll = jest.fn(async () => []);
const mockFindById = jest.fn();
const mockFindUser = jest.fn().mockResolvedValue(undefined);
const mockExists = jest.fn().mockResolvedValue(true);
const mockUpdate = jest.fn().mockResolvedValue(undefined);
jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => ({
    findAll: mockFindAll,
    findById: mockFindById,
    exists: mockExists,
    update: mockUpdate,
  })),
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn(async () => ({})),
  })),
  getGroupDao: jest.fn(() => ({
    findByName: jest.fn(async (name: string) => {
      if (name === 'solo') {
        return {
          id: 'solo',
          name: 'solo',
          servers: [{ name: 'demo', alias: 'alias', tools: 'all' }],
        };
      }
      if (name === 'pair') {
        return {
          id: 'pair',
          name: 'pair',
          servers: [
            { name: 'demo', alias: 'alias', tools: 'all' },
            { name: 'beta', tools: 'all' },
          ],
        };
      }
      if (name === 'solo-restricted') {
        return {
          id: 'solo-restricted',
          name: 'solo-restricted',
          servers: [{ name: 'demo', tools: ['other'] }],
        };
      }
      return undefined;
    }),
    findById: jest.fn(async () => undefined),
  })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
    findByName: jest.fn(async () => undefined),
  })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
  getUserDao: jest.fn(() => ({
    findByUsername: mockFindUser,
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((value: string) => value),
  replaceEnvVars: jest.fn((value: any) => value),
  getNameSeparator: jest.fn(() => '::'),
  getSettingsPath: jest.fn(() => {
    throw new Error('No snapshot store in legacy lifecycle tests');
  }),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

import { Client } from '@modelcontextprotocol/client';
import * as stdioLifecycle from '../../src/services/mcpStdioLifecycle.js';
import * as mcpService from '../../src/services/mcpService.js';
import { getDataService } from '../../src/services/services.js';
import { mcpEventBus } from '../../src/services/mcpEventBus.js';

const ON_DEMAND_CONFIG = {
  name: 'demo',
  type: 'stdio' as const,
  command: 'node',
  args: [],
  startOnDemand: true,
  enabled: true,
};

const createSleepingServerInfo = (overrides: Record<string, any> = {}) => ({
  name: 'demo',
  status: 'disconnected',
  enabled: true,
  error: null,
  tools: [{ name: 'demo::ping', description: 'ping', inputSchema: { type: 'object' } }],
  prompts: [],
  resources: [],
  options: {},
  config: { startOnDemand: true, type: 'stdio', command: 'node' },
  ...overrides,
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

describe('startOnDemand lifecycle', () => {
  const previousReplicaMode = process.env.MCPHUB_REPLICA_MODE;
  let createTransportSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConnect.mockResolvedValue(undefined);
    mockListTools.mockResolvedValue({
      tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object' } }],
    });
    mockCallTool.mockResolvedValue({
      content: [{ type: 'text', text: 'pong' }],
      isError: false,
    });
    mockFindById.mockResolvedValue(ON_DEMAND_CONFIG);
    mockFindAll.mockResolvedValue([]);
    // Stub transport creation so the wake does not spawn a real child process.
    createTransportSpy = jest.spyOn(mcpService, 'createTransportFromConfig').mockResolvedValue({});
  });

  afterEach(() => {
    createTransportSpy.mockRestore();
    if (previousReplicaMode === undefined) delete process.env.MCPHUB_REPLICA_MODE;
    else process.env.MCPHUB_REPLICA_MODE = previousReplicaMode;
  });

  it('wakes a sleeping on-demand server on a regular tools/call and arms idle shutdown', async () => {
    const serverInfo = createSleepingServerInfo();
    mcpService.setServerInfosForTest([serverInfo as any]);

    const result = await mcpService.handleCallToolRequest(
      { params: { name: 'demo::ping', arguments: {} } },
      { sessionId: 'session-1' },
    );

    // The child was spawned (transport + connect) and the tool was invoked.
    expect(createTransportSpy).toHaveBeenCalledWith(
      'demo',
      expect.objectContaining({ command: 'node' }),
    );
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockCallTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'ping', arguments: {} }),
      expect.anything(),
    );

    // The existing serverInfo was mutated in place: live client + connected.
    expect(serverInfo.status).toBe('connected');
    expect(serverInfo.client).toBe(mockClient);

    // Idle-shutdown timer was armed so the child is eventually reclaimed.
    expect(serverInfo.idleTimeoutId).toBeTruthy();

    expect(result.isError).toBe(false);
    expect(result.content[0].text).toBe('pong');

    // Clean up the armed timer so jest can exit.
    if (serverInfo.idleTimeoutId) clearTimeout(serverInfo.idleTimeoutId);
  });

  it('keeps an on-demand server running when idleTimeoutMs exceeds the timer range', async () => {
    // Node runs a timer whose delay is above 2^31 - 1 ms after 1 ms instead.
    const config = { ...ON_DEMAND_CONFIG, idleTimeoutMs: 30 * 24 * 60 * 60 * 1000 };
    mockFindById.mockResolvedValue(config);
    const serverInfo = createSleepingServerInfo({ config });
    mcpService.setServerInfosForTest([serverInfo as any]);

    await mcpService.handleCallToolRequest(
      { params: { name: 'demo::ping', arguments: {} } },
      { sessionId: 'session-1' },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(mockClient.close).not.toHaveBeenCalled();
    expect(serverInfo.status).toBe('connected');

    if (serverInfo.idleTimeoutId) clearTimeout(serverInfo.idleTimeoutId);
  });

  it('shuts an on-demand server down only once an idleTimeoutMs beyond the timer range has elapsed', async () => {
    jest.useFakeTimers();
    process.env.MCPHUB_REPLICA_MODE = 'false';
    const idleTimeoutMs = 30 * 24 * 60 * 60 * 1000;
    const config = { ...ON_DEMAND_CONFIG, idleTimeoutMs };
    mockFindAll.mockResolvedValue([config]);
    mockFindById.mockResolvedValue(config);
    const serverInfo = createSleepingServerInfo({
      status: 'connected',
      client: mockClient,
      config,
    });
    mcpService.setServerInfosForTest([serverInfo as any]);
    try {
      await mcpService.handleCallToolRequest(
        { params: { name: 'demo::ping', arguments: {} } },
        { sessionId: 'session-1' },
      );
      // Past 2^31 - 1 ms (about 24.9 days), Node's largest timer delay.
      await jest.advanceTimersByTimeAsync(idleTimeoutMs - 1);
      expect(mockClient.close).not.toHaveBeenCalled();
      expect(serverInfo.status).toBe('connected');

      await jest.advanceTimersByTimeAsync(1);
      expect(mockClient.close).toHaveBeenCalledTimes(1);
      expect(serverInfo.status).toBe('disconnected');
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  describe('when the child exits on its own', () => {
    const createClient = () => ({
      ...mockClient,
      close: jest.fn(),
      callTool: jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'pong' }] }),
      onclose: undefined as (() => void) | undefined,
    });
    // What the SDK client does once the child is gone.
    const exit = (client: ReturnType<typeof createClient>) => {
      client.callTool.mockRejectedValue(new Error('Not connected'));
      client.onclose?.();
    };
    const call = () =>
      mcpService.handleCallToolRequest(
        { params: { name: 'demo::ping', arguments: {} } },
        { sessionId: 'session-1' },
      );
    let clients: ReturnType<typeof createClient>[];
    let serverInfo: any;

    beforeEach(() => {
      clients = [];
      (Client as unknown as jest.Mock).mockImplementation(() => {
        clients.push(createClient());
        return clients[clients.length - 1];
      });
      serverInfo = createSleepingServerInfo();
      mcpService.setServerInfosForTest([serverInfo]);
    });

    afterEach(() => {
      mcpService.closeServer('demo');
      (Client as unknown as jest.Mock).mockImplementation(() => mockClient);
    });

    it('starts a new child on the next call', async () => {
      await call();
      exit(clients[0]);

      const result = await call();

      expect(result.content[0].text).toBe('pong');
      expect(clients).toHaveLength(2);
      expect(serverInfo.client).toBe(clients[1]);
    });

    it('shares one new child between calls and ignores a late close of the old one', async () => {
      await call();
      const lateClose = clients[0].onclose;
      exit(clients[0]);

      const connected = deferred<void>();
      mockConnect.mockReturnValue(connected.promise);
      const calls = [call(), call()];
      await new Promise((resolve) => setImmediate(resolve));
      connected.resolve();
      const results = await Promise.all(calls);
      lateClose?.();

      expect(results.map((result) => result.content[0].text)).toEqual(['pong', 'pong']);
      expect(clients).toHaveLength(2);
      expect(clients[1].close).not.toHaveBeenCalled();
      expect(serverInfo.status).toBe('connected');
    });
  });

  it('does not treat a reconnected on-demand runtime as ready', async () => {
    // reconnectServer closes the client before rebuilding the entry; a stale
    // `status: 'connected'` would make ensureServerReady return immediately and
    // dispatch the next call to the closed client.
    const serverInfo = createSleepingServerInfo();
    (serverInfo as any).status = 'connected';
    (serverInfo as any).client = { close: jest.fn(), callTool: jest.fn() };
    mcpService.setServerInfosForTest([serverInfo as any]);

    await mcpService.reconnectServer('demo');

    // `ensureServerReady` returns early on 'connected', so the reset is what
    // makes the next call spawn a fresh child instead of using the closed one.
    expect(serverInfo.client).toBeUndefined();
    expect(serverInfo.transport).toBeUndefined();
    expect(serverInfo.status).toBe('disconnected');
  });

  it.each(['resolve', 'reject'])(
    'captures the superseded child tree before close when connect ends with %s',
    async (outcome) => {
      const info = createSleepingServerInfo();
      mcpService.setServerInfosForTest([info as any]);
      const transport = { pid: 12345, close: jest.fn() };
      createTransportSpy.mockResolvedValueOnce(transport);
      const connecting = deferred<void>();
      const handshake = deferred<void>();
      mockConnect.mockImplementationOnce(() => {
        connecting.resolve();
        return handshake.promise;
      });
      const captured = { descendants: [{ pid: 12346, startedAt: '100' }] };
      const kill = jest.spyOn(stdioLifecycle, 'killStdioProcessTree').mockImplementation(() => {});
      const capture = jest
        .spyOn(stdioLifecycle, 'captureStdioTreeSafely')
        .mockImplementation((_name, readPid) => ({
          pid: readPid() === transport.pid ? transport.pid : null,
          captured,
        }));
      try {
        const pending = mcpService.handleCallToolRequest(
          { params: { name: 'demo::ping', arguments: {} } },
          { sessionId: 'session-1' },
        );
        await connecting.promise;
        await mcpService.reconnectServer('demo');
        capture.mockClear();
        if (outcome === 'resolve') handshake.resolve();
        else handshake.reject(new Error('handshake failed'));
        await pending;
        expect(kill).toHaveBeenCalledWith('demo', transport.pid, captured);
        expect(capture.mock.invocationCallOrder[0]).toBeLessThan(
          mockClient.close.mock.invocationCallOrder[0],
        );
        expect(capture.mock.invocationCallOrder[0]).toBeLessThan(
          transport.close.mock.invocationCallOrder[0],
        );
      } finally {
        capture.mockRestore();
        kill.mockRestore();
      }
    },
  );
  it('a superseded cold start does not publish its client or error', async () => {
    // The spawn began before a reconnect; the reconnect bumps the generation,
    // so the late completion must close its own handles and leave the entry
    // alone instead of resurrecting the pre-reconnect runtime.
    const serverInfo = createSleepingServerInfo();
    mcpService.setServerInfosForTest([serverInfo as any]);

    let releaseConnect: () => void = () => undefined;
    mockConnect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseConnect = resolve;
        }),
    );

    const pending = mcpService.handleCallToolRequest(
      { params: { name: 'demo::ping', arguments: {} } },
      { sessionId: 'session-1' },
    );
    // Let the spawn reach the connect await, then reconnect underneath it.
    await new Promise((resolve) => setImmediate(resolve));
    await mcpService.reconnectServer('demo');
    releaseConnect();
    await pending.catch(() => undefined);

    expect(serverInfo.status).not.toBe('connected');
    expect(serverInfo.client).toBeUndefined();
    // The superseded spawn owns no slot any more: a later wake must be able to
    // start a fresh spawn instead of queueing behind a dead promise.
    expect(serverInfo.spawningPromise).toBeUndefined();
    if (serverInfo.idleTimeoutId) clearTimeout(serverInfo.idleTimeoutId);
  });

  it('discards a self-installed stdio connection that finishes after revocation', async () => {
    const config = { ...ON_DEMAND_CONFIG, owner: 'alice', requiresStdioOwnerGrant: true };
    mockFindUser.mockResolvedValueOnce({ username: 'alice', allowStdioInstall: true });
    const info = createSleepingServerInfo({ config, owner: 'alice' });
    mockFindById.mockResolvedValue(config);
    mcpService.setServerInfosForTest([info as any]);
    const connecting = deferred<void>();
    const connected = deferred<void>();
    mockConnect.mockImplementationOnce(() => {
      connecting.resolve();
      return connected.promise;
    });
    const pending = mcpService
      .handleCallToolRequest(
        { params: { name: 'demo::ping', arguments: {} } },
        { sessionId: 'session-1' },
      )
      .catch(() => undefined);

    await connecting.promise;
    mcpService.disconnectStdioServersForUser('alice');
    connected.resolve();
    await pending;
    expect(mockClient.close).toHaveBeenCalledTimes(1);
    expect(mockCallTool).not.toHaveBeenCalled();
    expect(mcpService.getServerByName('demo')?.client).toBeUndefined();
    expect(info.status).toBe('disconnected');
  });

  it('coalesces concurrent replica calls to a sleeping runtime and publishes the live client', async () => {
    jest.useFakeTimers();
    process.env.MCPHUB_REPLICA_MODE = 'true';
    mockFindAll.mockResolvedValue([ON_DEMAND_CONFIG]);
    const connecting = deferred<void>();
    const connected = deferred<void>();
    mockConnect.mockImplementationOnce(() => {
      connecting.resolve();
      return connected.promise;
    });
    const info = createSleepingServerInfo();
    mcpService.setServerInfosForTest([info as any]);
    const call = () =>
      mcpService.handleCallToolRequest(
        { params: { name: 'demo::ping', arguments: {} } },
        { sessionId: 'replica-wake' },
      );
    const first = call();
    await connecting.promise;
    const second = call();
    try {
      await jest.advanceTimersByTimeAsync(0);
      expect(mockConnect).toHaveBeenCalledTimes(1);
      connected.resolve();
      const results = await Promise.all([first, second]);
      expect(results.every((result) => result.isError === false)).toBe(true);
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(mockCallTool).toHaveBeenCalledTimes(2);
      expect(mcpService.getServerByName('demo')?.client).toBe(mockClient);
      expect(mcpService.getServerByName('demo')?.status).toBe('connected');
    } finally {
      connected.resolve();
      await Promise.all([first, second]);
      mcpService.closeServer('demo');
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  describe.each(['direct', 'call_tool'])('post-wake route resolution on %s calls', (operation) => {
    const call = (name: string, group: string) =>
      mcpService.handleCallToolRequest(
        operation === 'direct'
          ? { params: { name, arguments: {} } }
          : { params: { name: 'call_tool', arguments: { toolName: name, arguments: {} } } },
        { sessionId: 'post-wake', group },
      );

    it.each([
      ['demo', 'ping'],
      ['demo', 'demo::ping'],
      ['solo', 'ping'],
      ['solo', 'alias::ping'],
    ])('calls %s using %s on the first wake', async (group, name) => {
      const info = createSleepingServerInfo();
      mcpService.setServerInfosForTest([info as any]);
      try {
        const result = await call(name, group);
        expect(result).toEqual(expect.objectContaining({ isError: false }));
        expect(mockConnect).toHaveBeenCalledTimes(1);
        expect(mockCallTool).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'ping' }),
          expect.anything(),
        );
      } finally {
        mcpService.closeServer('demo');
      }
    });

    it('keeps direct-route raw-name precedence over a colliding prefixed name after wake', async () => {
      const tools = ['ping', 'demo::ping'].map((name) => ({
        name,
        inputSchema: { type: 'object' },
      }));
      mockListTools.mockResolvedValue({ tools });
      mcpService.setServerInfosForTest([
        createSleepingServerInfo({
          tools: tools.map((tool) => ({ ...tool, name: `demo::${tool.name}` })),
        }) as any,
      ]);
      try {
        expect((await call('demo::ping', 'demo')).isError).toBe(false);
        expect(mockCallTool).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'demo::ping' }),
          expect.anything(),
        );
      } finally {
        mcpService.closeServer('demo');
      }
    });

    it('rejects a raw tool removed during live discovery', async () => {
      mcpService.setServerInfosForTest([createSleepingServerInfo() as any]);
      mockListTools.mockResolvedValue({ tools: [] });
      try {
        expect((await call('ping', 'demo')).isError).toBe(true);
        expect(mockCallTool).not.toHaveBeenCalled();
      } finally {
        mcpService.closeServer('demo');
      }
    });
  });

  it('returns an error result when the on-demand server fails to wake', async () => {
    mockConnect.mockRejectedValue(new Error('spawn failed'));
    const serverInfo = createSleepingServerInfo();
    mcpService.setServerInfosForTest([serverInfo as any]);

    const result = await mcpService.handleCallToolRequest(
      { params: { name: 'demo::ping', arguments: {} } },
      { sessionId: 'session-1' },
    );

    expect(result.isError).toBe(true);
    // ensureServerReady rethrows the original spawn error after recording a
    // wrapped message on serverInfo.error.
    expect(result.content[0].text).toContain('spawn failed');
    expect(serverInfo.status).toBe('disconnected');
    expect(serverInfo.error).toContain('Failed to start on-demand server');
    expect(mockCallTool).not.toHaveBeenCalled();
    // A failed wake must not leave the idle timer armed.
    expect(serverInfo.idleTimeoutId).toBeFalsy();
  });

  describe.each([
    ['single', 'direct'],
    ['single', 'call_tool'],
    ['replica', 'direct'],
    ['replica', 'call_tool'],
  ])('idle shutdown during %s %s calls (issue #1163)', (mode, route) => {
    const result = { content: [{ type: 'text', text: 'pong' }], isError: false };
    const config = { ...ON_DEMAND_CONFIG, idleTimeoutMs: 1000 };
    const call = () =>
      mcpService.handleCallToolRequest(
        route === 'direct'
          ? { params: { name: 'demo::ping', arguments: {} } }
          : { params: { name: 'call_tool', arguments: { toolName: 'demo::ping', arguments: {} } } },
        { sessionId: 'session-1' },
      );

    const getPrompt = () =>
      mcpService.handleGetPromptRequest(
        { params: { name: 'demo::greet' } },
        { sessionId: 'session-1' },
      );

    const startPendingCall = async () => {
      const started = deferred<void>();
      const completion = deferred<typeof result>();
      mockCallTool.mockImplementationOnce(() => {
        started.resolve();
        return completion.promise;
      });
      const pending = call();
      await started.promise;
      return { pending, completion };
    };

    beforeEach(() => {
      jest.useFakeTimers();
      process.env.MCPHUB_REPLICA_MODE = mode === 'replica' ? 'true' : 'false';
      mockFindAll.mockResolvedValue([config]);
      mcpService.setServerInfosForTest([
        createSleepingServerInfo({
          status: 'connected',
          client: mockClient,
          prompts: [{ name: 'demo::greet' }],
          config,
        }) as any,
      ]);
      mockFindById.mockResolvedValue(config);
    });

    afterEach(() => {
      jest.clearAllTimers();
      jest.useRealTimers();
    });

    const expectIdleShutdown = async () => {
      await jest.advanceTimersByTimeAsync(999);
      expect(mockClient.close).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(mockClient.close).toHaveBeenCalledTimes(1);
      expect(mcpService.getServerByName('demo')?.status).toBe('disconnected');
      expect(mcpService.getServerByName('demo')?.client).toBeUndefined();
      expect(mcpService.getServerByName('demo')?.tools.map((tool) => tool.name)).toContain(
        'demo::ping',
      );
    };

    it('keeps a new call alive past the previous idle deadline, then reclaims the idle child', async () => {
      await call();
      await jest.advanceTimersByTimeAsync(900);
      const active = await startPendingCall();
      try {
        // Also exceeds a full idle period: resetting the timer at call start is insufficient.
        await jest.advanceTimersByTimeAsync(2000);
        expect(mockClient.close).not.toHaveBeenCalled();
      } finally {
        active.completion.resolve(result);
        await active.pending;
      }
      await expectIdleShutdown();
    });

    it('keeps prompts/get alive past both a previous and an overlapping tool call', async () => {
      await call();
      await jest.advanceTimersByTimeAsync(900);
      const prompt = { messages: [{ role: 'user', content: { type: 'text', text: 'hello' } }] };
      const completion = deferred<typeof prompt>();
      mockClient.getPrompt.mockReturnValueOnce(completion.promise);
      const pending = getPrompt();
      try {
        await jest.advanceTimersByTimeAsync(200);
        expect(mockClient.getPrompt).toHaveBeenCalledTimes(1);
        expect(mockClient.close).not.toHaveBeenCalled();
        expect((await call()).isError).toBe(false);
        await jest.advanceTimersByTimeAsync(2000);
        expect(mockClient.close).not.toHaveBeenCalled();
      } finally {
        completion.resolve(prompt);
      }
      expect(await pending).toEqual(prompt);
      await expectIdleShutdown();
    });

    it('restarts the full idle period after prompts/get rejects', async () => {
      await call();
      await jest.advanceTimersByTimeAsync(900);
      mockClient.getPrompt.mockRejectedValueOnce(new Error('prompt failed'));
      const response = await getPrompt();
      expect(mockClient.getPrompt).toHaveBeenCalledTimes(1);
      expect(response.isError).toBe(true);
      await expectIdleShutdown();
    });

    it('waits for the last concurrent call before starting the idle period', async () => {
      const active = await startPendingCall();
      try {
        await jest.advanceTimersByTimeAsync(300);
        await call();
        await jest.advanceTimersByTimeAsync(2000);
        expect(mockClient.close).not.toHaveBeenCalled();
      } finally {
        active.completion.resolve(result);
        await active.pending;
      }
      await expectIdleShutdown();
    });

    it.each(['rejection', 'error result'])(
      'reclaims the child after a tool %s',
      async (failure) => {
        if (failure === 'rejection') {
          mockCallTool.mockRejectedValueOnce(new Error('tool failed'));
        } else {
          mockCallTool.mockResolvedValueOnce({ ...result, isError: true });
        }
        expect((await call()).isError).toBe(true);
        await expectIdleShutdown();
      },
    );

    it('preserves active calls and idle shutdown across a configuration reload', async () => {
      const active = await startPendingCall();
      try {
        mockFindAll.mockResolvedValue([config]);
        await mcpService.initializeClientsFromSettings(false, 'another-server');
        await call();
        await jest.advanceTimersByTimeAsync(2000);
        expect(mockClient.close).not.toHaveBeenCalled();
      } finally {
        active.completion.resolve(result);
        await active.pending;
      }
      await expectIdleShutdown();
    });

    it('clears the idle timer when the server is explicitly closed', async () => {
      await call();
      mcpService.closeServer('demo');
      expect(mcpService.getServerByName('demo')?.idleTimeoutId).toBeUndefined();
      await jest.advanceTimersByTimeAsync(2000);
      expect(mockClient.close).toHaveBeenCalledTimes(1);
    });

    it('does not rearm idle shutdown when a closed runtime finishes a call', async () => {
      const active = await startPendingCall();
      mcpService.closeServer('demo');
      active.completion.reject(new Error('Connection closed'));
      expect((await active.pending).isError).toBe(true);
      expect(mcpService.getServerByName('demo')?.idleTimeoutId).toBeUndefined();
      await jest.advanceTimersByTimeAsync(2000);
      expect(mockClient.close).toHaveBeenCalledTimes(1);
    });

    it('does not let discovery priming close a child being used by a tool call', async () => {
      const listing = deferred<void>();
      const prompts = deferred<{ prompts: [] }>();
      mockClient.getServerCapabilities.mockReturnValue({ tools: {}, prompts: {} } as any);
      mockClient.listPrompts.mockImplementationOnce(() => {
        listing.resolve();
        return prompts.promise;
      });
      mockFindAll.mockResolvedValue([config]);
      mcpService.setServerInfosForTest([]);
      const priming = mcpService.initializeClientsFromSettings(false, 'demo');
      await listing.promise;
      const active = await startPendingCall();
      try {
        prompts.resolve({ prompts: [] });
        await priming;
        await jest.advanceTimersByTimeAsync(2000);
        expect(mockClient.close).not.toHaveBeenCalled();
      } finally {
        prompts.resolve({ prompts: [] });
        active.completion.resolve(result);
        await Promise.all([priming, active.pending]);
        mockClient.getServerCapabilities.mockReturnValue({ tools: {} });
      }
      await expectIdleShutdown();
    });
  });

  it('does not select a disabled on-demand server for a tool call', async () => {
    const serverInfo = createSleepingServerInfo({ enabled: false });
    mcpService.setServerInfosForTest([serverInfo as any]);

    const result = await mcpService.handleCallToolRequest(
      { params: { name: 'demo::ping', arguments: {} } },
      { sessionId: 'session-1' },
    );

    // Disabled server is skipped by getServerByTool -> unified "not available".
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockCallTool).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Tool not available');
  });

  describe('prompts/get on a sleeping server', () => {
    const prompt = { messages: [{ role: 'user', content: { type: 'text', text: 'hello' } }] };
    const sleep = (overrides: Record<string, any> = {}) => {
      const info = createSleepingServerInfo({ prompts: [{ name: 'demo::greet' }], ...overrides });
      mcpService.setServerInfosForTest([info as any]);
      return info;
    };
    const getPrompt = (name = 'demo::greet', extra: Record<string, any> = {}) =>
      mcpService.handleGetPromptRequest(
        { params: { name, arguments: { who: 'you' } } },
        { sessionId: 'session-1', ...extra },
      );

    beforeEach(() => {
      jest.useFakeTimers();
      mockClient.getServerCapabilities.mockReturnValue({ tools: {}, prompts: {} } as any);
      mockClient.listPrompts.mockResolvedValue({ prompts: [{ name: 'greet' }] });
      mockClient.getPrompt.mockResolvedValue(prompt);
    });

    afterEach(() => {
      mcpService.closeServer('demo');
      mockClient.getServerCapabilities.mockReturnValue({ tools: {} });
      mockClient.listPrompts.mockResolvedValue({ prompts: [] });
      mockClient.getPrompt.mockReset();
      jest.clearAllTimers();
      jest.useRealTimers();
    });

    it.each([
      ['global', 'false', 'demo::greet', {}],
      ['server', 'false', 'greet', { server: 'demo' }],
      ['group', 'false', 'alias::greet', { group: 'solo' }],
      ['replica', 'true', 'demo::greet', {}],
    ])('wakes it on the %s route, then puts it back to sleep', async (_, replica, name, extra) => {
      process.env.MCPHUB_REPLICA_MODE = replica;
      const config = { ...ON_DEMAND_CONFIG, idleTimeoutMs: 1000 };
      mockFindById.mockResolvedValue(config);
      mockFindAll.mockResolvedValue([config]);
      sleep({ config });

      expect(await getPrompt(name, extra)).toMatchObject(prompt);
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(mockClient.getPrompt).toHaveBeenCalledWith({
        name: 'greet',
        arguments: { who: 'you' },
      });
      expect(mcpService.getServerByName('demo')?.status).toBe('connected');

      await jest.advanceTimersByTimeAsync(1000);
      expect(mockClient.close).toHaveBeenCalledTimes(1);
      expect(mcpService.getServerByName('demo')?.status).toBe('disconnected');
    });

    it('starts one child for concurrent requests', async () => {
      sleep();
      const results = await Promise.all([getPrompt(), getPrompt()]);
      expect(results).toEqual([expect.objectContaining(prompt), expect.objectContaining(prompt)]);
      expect(mockConnect).toHaveBeenCalledTimes(1);
    });

    it('returns an error when the wake fails and wakes again on the next request', async () => {
      const info = sleep();
      mockConnect.mockRejectedValueOnce(new Error('spawn failed'));
      expect((await getPrompt()).isError).toBe(true);
      expect(info.activeToolCalls).toBe(0);
      expect(info.idleTimeoutId).toBeUndefined();
      expect(await getPrompt()).toMatchObject(prompt);
    });

    it.each([
      ['a disabled server', { enabled: false }, ON_DEMAND_CONFIG],
      [
        'a disabled prompt',
        {},
        { ...ON_DEMAND_CONFIG, prompts: { 'demo::greet': { enabled: false } } },
      ],
      ['a disconnected always-on server', { config: { type: 'stdio' } }, ON_DEMAND_CONFIG],
    ])('does not wake %s', async (_, overrides, config) => {
      mockFindById.mockResolvedValue(config);
      sleep(overrides);
      const response = await getPrompt();
      expect(response.content[0].text).toBe('Error: Prompt not available: demo::greet');
      expect(mockConnect).not.toHaveBeenCalled();
    });
  });

  it('advertises a sleeping on-demand server cached tools via tools/list', async () => {
    const serverInfo = createSleepingServerInfo();
    mcpService.setServerInfosForTest([serverInfo as any]);
    jest
      .mocked(getSettingsPath)
      .mockImplementationOnce(() => path.join(os.tmpdir(), 'mcphub-test-settings.json'));

    const result = await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });

    const toolNames = result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('demo::ping');
  });

  it('coalesces an in-flight prime with tools/list so the cached tools are returned', async () => {
    // Simulate the startup prime mid-flight: spawningPromise set, tools still
    // empty, but the promise populates the cache when it resolves.
    const serverInfo = createSleepingServerInfo({ tools: [] });
    serverInfo.spawningPromise = Promise.resolve().then(() => {
      serverInfo.tools = [
        { name: 'demo::ping', description: 'ping', inputSchema: { type: 'object' } },
      ];
    });

    mcpService.setServerInfosForTest([serverInfo as any]);
    jest
      .mocked(getSettingsPath)
      .mockImplementationOnce(() => path.join(os.tmpdir(), 'mcphub-test-settings.json'));

    const result = await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });

    const toolNames = result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('demo::ping');
    // spawningPromise is cleared by ensureServerReady elsewhere; nothing to
    // assert here beyond the list reflecting the populated cache.
  });

  it.each(['edited', 'preserved'])(
    'does not restart an already primed queued runtime after the runtime is %s during reload',
    async (mode) => {
      const priorConcurrency = process.env.STARTUP_CONNECT_CONCURRENCY;
      process.env.STARTUP_CONNECT_CONCURRENCY = '1';
      const configs = [
        { ...ON_DEMAND_CONFIG, name: 'alpha', startOnDemand: false },
        { ...ON_DEMAND_CONFIG, name: 'beta', args: ['old.js'] },
      ];
      mockFindAll.mockImplementation(async () => configs);
      mockFindById.mockImplementation(async (name: string) =>
        configs.find((conf) => conf.name === name),
      );
      mockUpdate.mockImplementation(async (name: string, config: typeof ON_DEMAND_CONFIG) => {
        const index = configs.findIndex((conf) => conf.name === name);
        if (index < 0) return null;
        configs[index] = { ...config, name };
        return configs[index];
      });
      mcpService.setServerInfosForTest([]);
      createTransportSpy.mockImplementation(async (name: string) => ({ name }));
      const firstConnect = deferred<void>();
      const firstStarted = deferred<void>();
      mockConnect.mockImplementation((transport: { name: string }) => {
        if (transport.name === 'alpha') {
          firstStarted.resolve();
          return firstConnect.promise;
        }
        return Promise.resolve();
      });
      const flush = async () => {
        for (let i = 0; i < 100; i += 1) await Promise.resolve();
      };

      try {
        await mcpService.initializeClientsFromSettings(true);
        await firstStarted.promise;
        expect(mockConnect).toHaveBeenCalledTimes(1);
        const queued = mcpService.getServerByName('beta');
        expect(queued?.spawningPromise).toBeUndefined();
        if (mode === 'edited') {
          expect(
            await mcpService.addOrUpdateServer('beta', { ...configs[1], args: ['new.js'] }, true),
          ).toEqual({ success: true, message: 'Server updated successfully' });
        }
        await mcpService.initializeClientsFromSettings(
          false,
          mode === 'edited' ? 'beta' : 'unrelated',
        );
        if (mode === 'edited') expect(mcpService.getServerByName('beta')).not.toBe(queued);
        else expect(mcpService.getServerByName('beta')).toBe(queued);
        expect(mcpService.getServerByName('beta')?.tools.map((tool) => tool.name)).toEqual([
          'beta::ping',
        ]);
        expect(createTransportSpy.mock.calls.filter(([name]) => name === 'beta')).toHaveLength(1);

        firstConnect.resolve();
        await flush();
        expect(createTransportSpy.mock.calls.filter(([name]) => name === 'beta')).toHaveLength(1);
      } finally {
        firstConnect.resolve();
        await flush();
        mcpService.closeServer('alpha');
        mcpService.closeServer('beta');
        if (priorConcurrency === undefined) delete process.env.STARTUP_CONNECT_CONCURRENCY;
        else process.env.STARTUP_CONNECT_CONCURRENCY = priorConcurrency;
      }
    },
  );

  it('awaits prime on a targeted reload so the tool cache is populated before returning', async () => {
    // Regression for #1032: editing an already-connected server to enable
    // startOnDemand wiped its tool list (addOrUpdateServer removes the
    // serverInfo) and relied on fire-and-forget prime to repopulate it, so the
    // dashboard refresh that followed the PUT saw an empty list until the next
    // poll. A targeted initializeClientsFromSettings must await the prime so the
    // cache is populated by the time the caller (and the dashboard) reads it.
    mockFindAll.mockResolvedValue([ON_DEMAND_CONFIG]);
    mcpService.setServerInfosForTest([]);

    await mcpService.initializeClientsFromSettings(false, 'demo');

    const serverInfo = mcpService.getServerByName('demo');
    expect(serverInfo).toBeDefined();
    // Prime ran to completion (awaited): tools are cached and the child was put
    // back to sleep, so it is advertised as disconnected-with-cached-tools.
    expect(serverInfo?.tools.map((t) => t.name)).toContain('demo::ping');
    expect(serverInfo?.status).toBe('disconnected');
    expect(createTransportSpy).toHaveBeenCalledWith(
      'demo',
      expect.objectContaining({ command: 'node' }),
    );
  });
  describe('persisted tools (#1219)', () => {
    let directory: string;
    let settingsPath: string;
    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'on-demand-snapshots-'));
      settingsPath = path.join(directory, 'settings.json');
      jest.mocked(getSettingsPath).mockImplementation(() => settingsPath);
      mockFindAll.mockResolvedValue([ON_DEMAND_CONFIG]);
      mcpService.setServerInfosForTest([]);
    });
    afterEach(() => {
      mcpService.closeServer('demo');
      jest.mocked(getSettingsPath).mockImplementation(() => {
        throw new Error('No snapshot store');
      });
      fs.rmSync(directory, { recursive: true, force: true });
    });

    it.each([false, true])(
      'restores tools after runtime restart without spawning, empty=%s',
      async (empty) => {
        if (empty) mockListTools.mockResolvedValue({ tools: [] });
        await mcpService.initializeClientsFromSettings(false, 'demo');
        expect(mockConnect).toHaveBeenCalledTimes(1);
        const snapshot = JSON.parse(
          fs.readFileSync(`${settingsPath}.capabilities.json`, 'utf8'),
        )[0];
        expect(snapshot.tools.map((tool: { name: string }) => tool.name)).toEqual(
          empty ? [] : ['ping'],
        );
        expect(snapshot).not.toHaveProperty('config');
        mockConnect.mockClear();
        createTransportSpy.mockClear();
        mcpService.setServerInfosForTest([]);
        await mcpService.initializeClientsFromSettings(false, 'demo');
        const listed = await mcpService.handleListToolsRequest({}, { sessionId: 'restored' });
        expect(listed.tools.map((tool: { name: string }) => tool.name)).toEqual(
          empty ? [] : ['demo::ping'],
        );
        expect(mockConnect).not.toHaveBeenCalled();
        expect(createTransportSpy).not.toHaveBeenCalled();
        expect(mcpService.getServerByName('demo')?.capabilityCache).toEqual({
          state: 'fresh',
          capturedAt: snapshot.capturedAt,
        });
      },
    );

    it('invalidates changed configuration and retains live priming on a miss', async () => {
      await mcpService.initializeClientsFromSettings(false, 'demo');
      const changed = { ...ON_DEMAND_CONFIG, args: ['changed.js'] };
      mockFindAll.mockResolvedValue([changed]);
      mockFindById.mockResolvedValue(changed);
      mockConnect.mockClear();
      mcpService.setServerInfosForTest([]);
      await mcpService.initializeClientsFromSettings(false, 'demo');
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(createTransportSpy).toHaveBeenLastCalledWith(
        'demo',
        expect.objectContaining({ args: ['changed.js'] }),
      );
      expect(mcpService.getServerByName('demo')?.capabilityCache?.state).toBe('fresh');
    });

    describe('inherited HOSTNAME with the real config expander (#1550)', () => {
      const previous = { PATH: process.env.PATH, HOSTNAME: process.env.HOSTNAME };
      beforeEach(() => {
        const actual = jest.requireActual('../../src/config/index.js');
        jest.mocked(expandEnvVars).mockImplementation(actual.expandEnvVars);
        jest.mocked(replaceEnvVars).mockImplementation(actual.replaceEnvVars);
        process.env.HOSTNAME = 'container-a';
      });
      afterEach(() => {
        jest.mocked(expandEnvVars).mockImplementation((value: string) => value);
        jest.mocked(replaceEnvVars).mockImplementation((value: any) => value);
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      });
      const restartOnNewHost = async () => {
        await mcpService.initializeClientsFromSettings(false, 'demo');
        expect(mockConnect).toHaveBeenCalledTimes(1);
        mockConnect.mockClear();
        mcpService.setServerInfosForTest([]);
        process.env.HOSTNAME = 'container-b';
        await mcpService.initializeClientsFromSettings(false, 'demo');
      };

      it('invalidates when the stdio PATH expands HOSTNAME to a new directory', async () => {
        process.env.PATH = '/opt/$HOSTNAME/bin:/usr/bin';
        await restartOnNewHost();
        expect(mockConnect).toHaveBeenCalledTimes(1);
      });

      it('restores when HOSTNAME only appears in a literal env key', async () => {
        const labelled = { ...ON_DEMAND_CONFIG, env: { LABEL_$HOSTNAME: 'fixed' } };
        mockFindAll.mockResolvedValue([labelled]);
        mockFindById.mockResolvedValue(labelled);
        await restartOnNewHost();
        expect(mockConnect).not.toHaveBeenCalled();
        expect(mcpService.getServerByName('demo')?.capabilityCache?.state).toBe('fresh');
      });
    });

    it('never executes a cached tool after wake discovers its removal', async () => {
      await mcpService.initializeClientsFromSettings(false, 'demo');
      mcpService.setServerInfosForTest([]);
      await mcpService.initializeClientsFromSettings(false, 'demo');
      mockListTools.mockResolvedValue({ tools: [] });
      const result = await mcpService.handleCallToolRequest(
        { params: { name: 'demo::ping', arguments: {} } },
        { sessionId: 'removed' },
      );
      expect(result.isError).toBe(true);
      expect(mockCallTool).not.toHaveBeenCalled();
      expect(mcpService.getServerByName('demo')?.tools).toEqual([]);
      expect(
        JSON.parse(fs.readFileSync(`${settingsPath}.capabilities.json`, 'utf8'))[0].tools,
      ).toEqual([]);
    });

    it('returns a live removed-tool error, refreshes the snapshot, and does not replay the call', async () => {
      await mcpService.initializeClientsFromSettings(false, 'demo');
      await mcpService.handleCallToolRequest(
        { params: { name: 'demo::ping', arguments: {} } },
        { sessionId: 'awake' },
      );
      mockCallTool.mockClear();
      mockCallTool.mockRejectedValue(new Error('Unknown tool: ping'));
      mockListTools.mockResolvedValue({ tools: [] });
      const result = await mcpService.handleCallToolRequest(
        { params: { name: 'demo::ping', arguments: {} } },
        { sessionId: 'removed-live' },
      );
      expect(result.isError).toBe(true);
      expect(mockCallTool).toHaveBeenCalledTimes(1);
      expect(mcpService.getServerByName('demo')?.tools).toEqual([]);
      expect(
        JSON.parse(fs.readFileSync(`${settingsPath}.capabilities.json`, 'utf8'))[0].tools,
      ).toEqual([]);
    });

    it('does not announce an unchanged tool list after a failed call', async () => {
      await mcpService.initializeClientsFromSettings(false, 'demo');
      await mcpService.handleCallToolRequest(
        { params: { name: 'demo::ping', arguments: {} } },
        { sessionId: 'awake' },
      );
      mockListTools.mockClear();
      mockCallTool.mockResolvedValue({ content: [{ type: 'text', text: 'boom' }], isError: true });
      const publish = jest.spyOn(mcpEventBus, 'publish');
      try {
        const result = await mcpService.handleCallToolRequest(
          { params: { name: 'demo::ping', arguments: {} } },
          { sessionId: 'tool-error' },
        );
        expect(result.isError).toBe(true);
        expect(mockListTools).toHaveBeenCalledTimes(1);
        expect(publish).not.toHaveBeenCalledWith({ kind: 'tools_list_changed' });
      } finally {
        publish.mockRestore();
      }
    });
  });

  describe('on-demand wake on empty tool cache (#1563)', () => {
    const callTool = (
      operation: 'direct' | 'call_tool',
      name: string,
      extra: Record<string, any> = {},
    ) =>
      mcpService.handleCallToolRequest(
        operation === 'direct'
          ? { params: { name, arguments: {} } }
          : { params: { name: 'call_tool', arguments: { toolName: name, arguments: {} } } },
        { sessionId: 'empty-cache-session', ...extra },
      );

    describe.each(['direct', 'call_tool'] as const)(
      'recovery after failed startup prime on %s calls',
      (operation) => {
        it.each([
          ['per-server bare name', 'ping', { group: 'demo' }],
          ['per-server prefixed name', 'demo::ping', { group: 'demo' }],
          ['single-server group bare name', 'ping', { group: 'solo' }],
          ['single-server group alias-qualified name', 'alias::ping', { group: 'solo' }],
          ['multi-server group alias-qualified name', 'alias::ping', { group: 'pair' }],
          ['aggregate qualified name', 'demo::ping', {}],
        ])('wakes and succeeds via %s', async (_label, toolName, extra) => {
          // Simulate a failed startup prime: tools is [], status is disconnected,
          // and capabilityCache is missing (not fresh).
          const demoInfo = createSleepingServerInfo({
            tools: [],
            error: 'Failed to start on-demand server: transient startup failure',
            capabilityCache: { state: 'missing' },
          });
          const betaInfo = createSleepingServerInfo({
            name: 'beta',
            tools: [],
            capabilityCache: { state: 'missing' },
          });
          mcpService.setServerInfosForTest([demoInfo as any, betaInfo as any]);

          try {
            const result = await callTool(operation, toolName, extra);
            expect(result).toEqual(expect.objectContaining({ isError: false }));
            expect(result.content[0].text).toBe('pong');
            expect(mockConnect).toHaveBeenCalledTimes(1);
            expect(createTransportSpy).toHaveBeenCalledTimes(1);
            expect(createTransportSpy).toHaveBeenCalledWith('demo', expect.anything());
            expect(mockCallTool).toHaveBeenCalledWith(
              expect.objectContaining({ name: 'ping' }),
              expect.anything(),
            );
            expect(demoInfo.status).toBe('connected');
            expect(demoInfo.activeToolCalls).toBe(0);
            expect(demoInfo.idleTimeoutId).toBeTruthy();
            expect(betaInfo.status).toBe('disconnected');
          } finally {
            mcpService.closeServer('demo');
            mcpService.closeServer('beta');
          }
        });

        it('coalesces on an in-flight startup prime without double-spawning or premature shutdown', async () => {
          const connectStarted = deferred<void>();
          const finishConnect = deferred<void>();
          mockConnect.mockImplementationOnce(() => {
            connectStarted.resolve();
            return finishConnect.promise;
          });
          mockFindAll.mockResolvedValue([ON_DEMAND_CONFIG]);
          mcpService.setServerInfosForTest([]);

          // Start a startup prime in the background (fire-and-forget as on full startup).
          const primePromise = mcpService.initializeClientsFromSettings(false, 'demo');
          await connectStarted.promise;

          const demoInfo = mcpService.getServerByName('demo');
          expect(demoInfo).toBeDefined();
          expect(demoInfo?.tools).toEqual([]);
          expect(demoInfo?.spawningPromise).toBeDefined();

          // Issue a tool call while startup prime is still in flight.
          const callPromise = callTool(operation, 'ping', { group: 'demo' });
          // Let handleCallToolRequest reach the spawningPromise await and acquire activeToolCalls.
          await new Promise((resolve) => setImmediate(resolve));
          expect(demoInfo?.activeToolCalls).toBe(1);

          // Complete the prime; primeOnDemandServers' trailing shutdown must NOT close the server.
          finishConnect.resolve();
          const [callResult] = await Promise.all([callPromise, primePromise]);

          try {
            expect(callResult).toEqual(expect.objectContaining({ isError: false }));
            expect(callResult.content[0].text).toBe('pong');
            expect(mockConnect).toHaveBeenCalledTimes(1);
            expect(mockClient.close).not.toHaveBeenCalled();
            expect(mockCallTool).toHaveBeenCalledTimes(1);
            expect(demoInfo?.status).toBe('connected');
            expect(demoInfo?.activeToolCalls).toBe(0);
            expect(demoInfo?.idleTimeoutId).toBeTruthy();
          } finally {
            mcpService.closeServer('demo');
          }
        });

        it('does not re-spawn a server with a fresh empty capability snapshot', async () => {
          const demoInfo = createSleepingServerInfo({
            tools: [],
            capabilityCache: { state: 'fresh', capturedAt: Date.now() },
          });
          mcpService.setServerInfosForTest([demoInfo as any]);

          for (const [toolName, extra] of [
            ['ping', { group: 'demo' }],
            ['ping', { group: 'solo' }],
            ['demo::ping', {}],
          ] as const) {
            const result = await callTool(operation, toolName, extra);
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toBe(`Error: Tool not available: ${toolName}`);
          }
          expect(mockConnect).not.toHaveBeenCalled();
          expect(mockCallTool).not.toHaveBeenCalled();
        });

        it('never wakes disabled or hidden on-demand servers (#1103)', async () => {
          const disabledInfo = createSleepingServerInfo({
            enabled: false,
            tools: [],
            capabilityCache: { state: 'missing' },
          });
          mcpService.setServerInfosForTest([disabledInfo as any]);

          const disabledResult = await callTool(operation, 'demo::ping');
          expect(disabledResult.isError).toBe(true);
          expect(disabledResult.content[0].text).toBe('Error: Tool not available: demo::ping');
          expect(mockConnect).not.toHaveBeenCalled();

          // Now test a hidden server filtered out by DataService visibility.
          const hiddenInfo = createSleepingServerInfo({
            enabled: true,
            tools: [],
            capabilityCache: { state: 'missing' },
          });
          mcpService.setServerInfosForTest([hiddenInfo as any]);
          jest.mocked(getDataService).mockImplementation(
            () =>
              ({
                filterData: () => [],
              }) as any,
          );

          try {
            const hiddenAgg = await callTool(operation, 'demo::ping');
            expect(hiddenAgg.isError).toBe(true);
            expect(hiddenAgg.content[0].text).toBe('Error: Tool not available: demo::ping');

            const hiddenPerServer = await callTool(operation, 'ping', { group: 'demo' });
            expect(hiddenPerServer.isError).toBe(true);
            expect(hiddenPerServer.content[0].text).toBe('Error: Tool not available: ping');

            expect(mockConnect).not.toHaveBeenCalled();
            expect(mockCallTool).not.toHaveBeenCalled();
          } finally {
            jest.mocked(getDataService).mockImplementation(
              () =>
                ({
                  filterData: (data: any) => data,
                }) as any,
            );
          }
        });

        it('keeps disabled tools denied after waking an empty-cache server', async () => {
          const disabledToolConfig = {
            ...ON_DEMAND_CONFIG,
            tools: {
              'demo::ping': { enabled: false },
            },
          };
          mockFindById.mockResolvedValue(disabledToolConfig);
          const demoInfo = createSleepingServerInfo({
            tools: [],
            config: disabledToolConfig,
            capabilityCache: { state: 'missing' },
          });
          mcpService.setServerInfosForTest([demoInfo as any]);

          try {
            const result = await callTool(operation, 'demo::ping');
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toBe('Error: Tool not available: demo::ping');
            expect(mockConnect).toHaveBeenCalledTimes(1);
            expect(mockCallTool).not.toHaveBeenCalled();
            expect(demoInfo.activeToolCalls).toBe(0);
            expect(demoInfo.idleTimeoutId).toBeTruthy();
          } finally {
            mcpService.closeServer('demo');
          }
        });

        it('keeps group-excluded tools denied after waking an empty-cache server', async () => {
          const demoInfo = createSleepingServerInfo({
            tools: [],
            capabilityCache: { state: 'missing' },
          });
          mcpService.setServerInfosForTest([demoInfo as any]);

          try {
            const result = await callTool(operation, 'ping', { group: 'solo-restricted' });
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toBe('Error: Tool not available: ping');
            expect(mockConnect).toHaveBeenCalledTimes(1);
            expect(mockCallTool).not.toHaveBeenCalled();
            expect(demoInfo.activeToolCalls).toBe(0);
            expect(demoInfo.idleTimeoutId).toBeTruthy();
          } finally {
            mcpService.closeServer('demo');
          }
        });

        it('does not fan-out wake on an ambiguous bare tool name in a multi-server group', async () => {
          const demoInfo = createSleepingServerInfo({
            tools: [],
            capabilityCache: { state: 'missing' },
          });
          const betaInfo = createSleepingServerInfo({
            name: 'beta',
            tools: [],
            capabilityCache: { state: 'missing' },
          });
          mcpService.setServerInfosForTest([demoInfo as any, betaInfo as any]);

          const result = await callTool(operation, 'ping', { group: 'pair' });
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toBe('Error: Tool not available: ping');
          expect(mockConnect).not.toHaveBeenCalled();
          expect(mockCallTool).not.toHaveBeenCalled();
        });

        it('cleans up activeToolCalls and does not arm idle shutdown when wake fails', async () => {
          mockConnect.mockRejectedValueOnce(new Error('cold start failed'));
          const demoInfo = createSleepingServerInfo({
            tools: [],
            capabilityCache: { state: 'missing' },
          });
          mcpService.setServerInfosForTest([demoInfo as any]);

          const result = await callTool(operation, 'demo::ping');
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain('cold start failed');
          expect(demoInfo.status).toBe('disconnected');
          expect(demoInfo.activeToolCalls).toBe(0);
          expect(demoInfo.idleTimeoutId).toBeFalsy();
          expect(mockCallTool).not.toHaveBeenCalled();
        });
      },
    );
  });
});
