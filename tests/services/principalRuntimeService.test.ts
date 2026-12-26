import { PrincipalRuntimeService } from '../../src/services/principalRuntimeService.js';
import { credentialBindingEvents } from '../../src/services/credentialBindingService.js';
import { registerRequestScopedRuntimeStrategy } from '../../src/services/requestScopedRuntime.js';
import type { ServerConfig, ServerInfo, ServerConfigWithName } from '../../src/types/index.js';

const mockDefinition: ServerConfigWithName = {
  name: 'shared',
  type: 'stdio',
  owner: 'admin',
  visibility: 'public',
  credentialTemplate: [{ target: 'env', name: 'KEY' }],
};
let currentDefinition: ServerConfigWithName = mockDefinition;
let mockRevision = 'first';
let mockResolvedKey: string | undefined;
jest.mock('../../src/dao/DaoFactory.js', () => ({
  getUserDao: () => ({ findByUsername: async () => ({ isAdmin: true }) }),
  getServerDao: () => ({ findById: async () => currentDefinition }),
}));
jest.mock('../../src/services/credentialBindingService.js', () => ({
  credentialBindingEvents: new (jest.requireActual('node:events').EventEmitter)(),
  resolveCredentialBinding: async () => ({
    config: mockResolvedKey ? { ...mockDefinition, env: { KEY: mockResolvedKey } } : mockDefinition,
    revision: mockRevision,
  }),
}));

const info = (): ServerInfo => ({
  name: 'shared',
  status: 'connected',
  tools: [],
  prompts: [],
  resources: [],
  error: null,
  createTime: Date.now(),
});
const alice = { username: 'alice@example.com' };
beforeEach(() => {
  currentDefinition = mockDefinition;
  mockRevision = 'first';
  mockResolvedKey = undefined;
  mockDefinition.args = [];
});
afterEach(() => {
  credentialBindingEvents.removeAllListeners();
});

test('coalesces simultaneous creation and closes a pending child when a binding is changed', async () => {
  let connected!: (value: ServerInfo) => void;
  const connect = jest.fn(
    () =>
      new Promise<ServerInfo>((resolve) => {
        connected = resolve;
      }),
  );
  const close = jest.fn();
  const pool = new PrincipalRuntimeService(connect, close);
  const first = pool.acquire('shared', alice);
  const second = pool.acquire('shared', alice);
  const settled = Promise.allSettled([first, second]);
  await new Promise((resolve) => setImmediate(resolve));
  expect(connect).toHaveBeenCalledTimes(1);
  mockRevision = 'rotated';
  credentialBindingEvents.emit('invalidate', { serverName: 'shared', username: alice.username });
  const child = info();
  connected(child);
  expect((await settled).every((result) => result.status === 'rejected')).toBe(true);
  expect(close).toHaveBeenCalledWith(child);
  expect(close).toHaveBeenCalledTimes(1);
});

test('rechecks persistence after startup, including a change made by another process', async () => {
  const child = info();
  const close = jest.fn();
  const pool = new PrincipalRuntimeService(async () => {
    mockRevision = 'external-rotation';
    return child;
  }, close);
  await expect(pool.acquire('shared', alice)).rejects.toThrow('changed');
  expect(close).toHaveBeenCalledWith(child);
});

test('isolates users and never reuses a disconnected runtime', async () => {
  const connect = jest.fn(async () => info());
  const close = jest.fn();
  const pool = new PrincipalRuntimeService(connect, close);
  const [a, b] = await Promise.all([
    pool.acquire('shared', alice),
    pool.acquire('shared', { username: 'bob' }),
  ]);
  expect(a.info).not.toBe(b.info);
  a.info.status = 'disconnected';
  a.release();
  b.release();
  const next = await pool.acquire('shared', alice);
  expect(next.info).not.toBe(a.info);
  next.release();
  pool.invalidate();
});

test('reuses an unchanged runtime and replaces it after config or persisted binding changes', async () => {
  const connect = jest.fn(async () => info());
  const close = jest.fn();
  const pool = new PrincipalRuntimeService(connect, close);
  const first = await pool.acquire('shared', alice);
  first.release();
  const same = await pool.acquire('shared', alice);
  expect(same.info).toBe(first.info);
  same.release();

  mockDefinition.args!.push('--updated');
  const changedConfig = await pool.acquire('shared', alice);
  expect(changedConfig.info).not.toBe(first.info);
  expect(close).toHaveBeenCalledWith(first.info);
  changedConfig.release();

  mockRevision = 'external-rotation';
  const changedBinding = await pool.acquire('shared', alice);
  expect(changedBinding.info).not.toBe(changedConfig.info);
  expect(close).toHaveBeenCalledWith(changedConfig.info);
  expect(connect).toHaveBeenCalledTimes(3);
  changedBinding.release();
  pool.invalidate();
});

test('rejects a config mutated during startup against the original snapshot', async () => {
  const child = info();
  const close = jest.fn();
  const pool = new PrincipalRuntimeService(async () => {
    mockDefinition.args!.push('--changed-during-connect');
    return child;
  }, close);
  await expect(pool.acquire('shared', alice)).rejects.toThrow('changed');
  expect(close).toHaveBeenCalledWith(child);
  pool.invalidate();
});

test('preserves upstream errors and evicts failed connection attempts', async () => {
  const failure = Object.assign(new Error('upstream timed out'), { code: 'ETIMEDOUT' });
  const connect = jest.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(info());
  const pool = new PrincipalRuntimeService(connect, jest.fn());
  await expect(pool.acquire('shared', alice)).rejects.toBe(failure);
  const lease = await pool.acquire('shared', alice);
  expect(connect).toHaveBeenCalledTimes(2);
  lease.release();
  pool.invalidate();
});

test('tools-only acquisition restores a directory without creating a child, but calls still connect', async () => {
  const connect = jest.fn(async () => info());
  const cached = { ...info(), status: 'disconnected' as const };
  const restore = jest.fn(async () => cached);
  const pool = new PrincipalRuntimeService(connect, jest.fn(), restore);
  const directory = await pool.acquire('shared', alice, 'tools');
  expect(directory.info).toBe(cached);
  expect(connect).not.toHaveBeenCalled();
  expect(restore).toHaveBeenCalledWith('shared', mockDefinition, {
    username: alice.username,
    revision: 'first',
  });
  directory.release();
  const live = await pool.acquire('shared', alice);
  expect(connect).toHaveBeenCalledTimes(1);
  const repeatedList = await pool.acquire('shared', alice, 'tools');
  expect(repeatedList.info).toBe(live.info);
  expect(restore).toHaveBeenCalledTimes(1);
  repeatedList.release();
  live.release();
  pool.invalidate();
});

test('tools-only restoration rejects a binding rotation during cache lookup', async () => {
  const pool = new PrincipalRuntimeService(
    async () => info(),
    jest.fn(),
    async () => {
      mockRevision = 'rotated';
      return info();
    },
  );
  await expect(pool.acquire('shared', alice, 'tools')).rejects.toThrow('changed');
});

test('idle dashboard catalogs require a matching resolved configuration', async () => {
  jest.useFakeTimers();
  const connect = jest.fn(async (_name: string, config: ServerConfig) => ({ ...info(), config }));
  const pool = new PrincipalRuntimeService(connect, jest.fn());
  try {
    mockResolvedKey = 'first-key';
    const first = await pool.acquire('shared', alice, 'dashboard');
    first.release();
    await jest.advanceTimersByTimeAsync(300_000);

    const cached = await pool.acquire('shared', alice, 'dashboard');
    expect(cached.info.status).toBe('disconnected');
    expect(cached.info.config).toBeUndefined();
    expect(connect).toHaveBeenCalledTimes(1);
    cached.release();

    mockResolvedKey = 'changed-key';
    const refreshed = await pool.acquire('shared', alice, 'dashboard');
    expect(refreshed.info.status).toBe('connected');
    expect(connect).toHaveBeenCalledTimes(2);
    refreshed.release();
  } finally {
    pool.invalidate();
    jest.useRealTimers();
  }
});

describe('acquireRequestScoped', () => {
  const cleanups: Array<() => void> = [];
  const grants = new Map<string, unknown>([['req-strategy', { sub: 'alice' }]]);

  afterEach(() => {
    while (cleanups.length) {
      cleanups.pop()?.();
    }
    delete process.env.TEST_REQ_SCOPED_URL;
  });

  test.each(['sse', 'stdio', 'openapi'] as const)(
    'rejects non-streamable-http (%s) targets before authorizing or connecting',
    async (serverType) => {
      const authorize = jest.fn();
      const connect = jest.fn();
      cleanups.push(
        registerRequestScopedRuntimeStrategy({
          id: 'req-strategy',
          isTarget: (config) => config.id === 'non-streamable-id',
          grantFromToken: () => ({ sub: 'alice' }),
          authorize,
        }),
      );
      currentDefinition = {
        name: 'non-streamable',
        id: 'non-streamable-id',
        type: serverType,
        url: serverType === 'stdio' ? undefined : 'https://upstream.example.test/mcp',
        command: serverType === 'stdio' ? 'echo' : undefined,
        owner: 'admin',
        visibility: 'public',
        enabled: true,
      };
      const pool = new PrincipalRuntimeService(connect, jest.fn());
      await expect(
        pool.acquireRequestScoped('non-streamable', alice, grants, new AbortController().signal),
      ).rejects.toThrow('Request-scoped access denied');
      expect(authorize).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    },
  );

  test('matches and authorizes consistently against expanded configuration', async () => {
    process.env.TEST_REQ_SCOPED_URL = 'https://expanded.example.test/mcp';
    const authorize = jest.fn(async (_name, definition, _principal, _grant, signal) => {
      expect(definition.url).toBe('https://expanded.example.test/mcp');
      return { value: 'minted-tok', expiresAt: Date.now() + 60_000, signal };
    });
    const runtimeInfo = { ...info(), name: 'expanded-srv', requestScoped: true };
    const connect = jest.fn(async (_name, config) => {
      expect(config.url).toBe('https://expanded.example.test/mcp');
      return runtimeInfo;
    });
    const close = jest.fn();
    cleanups.push(
      registerRequestScopedRuntimeStrategy({
        id: 'req-strategy',
        isTarget: (config) => config.url === 'https://expanded.example.test/mcp',
        grantFromToken: () => ({ sub: 'alice' }),
        authorize,
      }),
    );
    currentDefinition = {
      name: 'expanded-srv',
      id: 'expanded-id',
      type: 'streamable-http',
      url: '${TEST_REQ_SCOPED_URL}',
      owner: 'admin',
      visibility: 'public',
      enabled: true,
    };

    const pool = new PrincipalRuntimeService(connect, close);
    const lease = await pool.acquireRequestScoped(
      'expanded-srv',
      alice,
      grants,
      new AbortController().signal,
    );
    expect(lease.info).toBe(runtimeInfo);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
    await lease.release();
    expect(close).toHaveBeenCalledWith(runtimeInfo);
  });

  test('closes newly connected runtime when definition is disabled or changed during connect', async () => {
    const runtimeInfo = { ...info(), name: 'racing-srv', requestScoped: true };
    const close = jest.fn();
    cleanups.push(
      registerRequestScopedRuntimeStrategy({
        id: 'req-strategy',
        isTarget: (config) => config.id === 'racing-id',
        grantFromToken: () => ({ sub: 'alice' }),
        authorize: async (_name, _def, _principal, _grant, signal) => ({
          value: 'minted-tok',
          expiresAt: Date.now() + 60_000,
          signal,
        }),
      }),
    );
    currentDefinition = {
      name: 'racing-srv',
      id: 'racing-id',
      type: 'streamable-http',
      url: 'https://racing.example.test/mcp',
      owner: 'admin',
      visibility: 'public',
      enabled: true,
    };

    const pool = new PrincipalRuntimeService(async () => {
      // Simulate server being disabled while the upstream handshake/discovery is in flight.
      currentDefinition = { ...currentDefinition, enabled: false };
      return runtimeInfo;
    }, close);

    await expect(
      pool.acquireRequestScoped('racing-srv', alice, grants, new AbortController().signal),
    ).rejects.toThrow('changed');
    expect(close).toHaveBeenCalledWith(runtimeInfo);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

test('keeps an idle runtime until an idleTimeoutMs beyond the timer range has elapsed', async () => {
  jest.useFakeTimers();
  const idleTimeoutMs = 30 * 24 * 60 * 60 * 1000;
  currentDefinition = { ...mockDefinition, idleTimeoutMs };
  const close = jest.fn();
  const pool = new PrincipalRuntimeService(async () => info(), close);
  try {
    const lease = await pool.acquire('shared', alice);
    lease.release();
    // Past 2^31 - 1 ms (about 24.9 days), Node's largest timer delay.
    await jest.advanceTimersByTimeAsync(idleTimeoutMs - 1);
    expect(close).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledWith(lease.info);
  } finally {
    pool.invalidate();
    jest.useRealTimers();
  }
});
