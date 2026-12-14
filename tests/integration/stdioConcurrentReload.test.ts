import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { ServerConfigWithName } from '../../src/types/index.js';
import {
  cleanupAllServers,
  drainStdioTerminations,
  getServerByName,
  initializeClientsFromSettings,
  reconnectServer,
  waitForServerConnect,
} from '../../src/services/mcpService.js';
import { getServerEnvironment } from '../../src/services/serverConfigEnvironment.js';

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
}));
jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  registerOAuthClient: jest.fn(),
}));
jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(),
}));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
}));

const mockFindById = jest.fn();
const mockFindAll = jest.fn();
jest.mock('../../src/dao/index.js', () => ({
  ...jest.requireActual('../../src/dao/index.js'),
  getServerDao: () => ({ findById: mockFindById, findAll: mockFindAll }),
}));
jest.mock('../../src/services/serverConfigEnvironment.js', () => {
  const actual = jest.requireActual('../../src/services/serverConfigEnvironment.js');
  return { ...actual, getServerEnvironment: jest.fn(actual.getServerEnvironment) };
});

// Keep the real transport and record test-owned instances so a failure cannot
// leave a child running, even if the hub has lost the runtime that owned it.
const mockTransports: StdioClientTransport[] = [];
jest.mock('@modelcontextprotocol/client/stdio', () => {
  const actual = jest.requireActual<typeof import('@modelcontextprotocol/client/stdio')>(
    '@modelcontextprotocol/client/stdio',
  );
  return {
    ...actual,
    StdioClientTransport: class extends actual.StdioClientTransport {
      constructor(config: ConstructorParameters<typeof actual.StdioClientTransport>[0]) {
        super(config);
        mockTransports.push(this);
      }
    },
  };
});

const fixture: ServerConfigWithName = {
  name: 'stdio-reload-fixture',
  type: 'stdio',
  enabled: true,
  command: process.execPath,
  args: [path.resolve('tests/fixtures/credential-server.mjs')],
};

const waitUntil = async (
  predicate: () => boolean,
  timeoutMs: number,
  description: string,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await delay(20);
  }
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
};

const fixturePid = (transport: unknown): number => {
  const pid = mockTransports.find((candidate) => candidate === transport)?.pid;
  if (typeof pid !== 'number') throw new Error('No running test-owned stdio child');
  return pid;
};

const disconnectWithMinimumBackoff = async (
  transport: NonNullable<ReturnType<typeof getServerByName>>['transport'],
) => {
  const jitter = jest.spyOn(Math, 'random').mockReturnValue(0);
  try {
    await transport!.close();
  } finally {
    jitter.mockRestore();
  }
};

afterEach(async () => {
  cleanupAllServers();
  await Promise.allSettled(mockTransports.splice(0).map((transport) => transport.close()));
  await drainStdioTerminations();
  jest.restoreAllMocks();
});

test('manual reload retires a child recovered while it waits for configuration', async () => {
  mockFindById.mockResolvedValue(fixture);
  mockFindAll.mockResolvedValue([fixture]);
  await initializeClientsFromSettings(false);
  expect(await waitForServerConnect(fixture.name)).toBe(true);
  const first = getServerByName(fixture.name)!;
  expect(first.status).toBe('connected');
  const firstPid = fixturePid(first.transport);
  expect(isAlive(firstPid)).toBe(true);

  await disconnectWithMinimumBackoff(first.transport);
  expect(first.status).toBe('disconnected');
  let releaseConfig!: (config: ServerConfigWithName) => void;
  mockFindById.mockReturnValueOnce(
    new Promise((resolve) => {
      releaseConfig = resolve;
    }),
  );
  const manualReload = reconnectServer(fixture.name);
  try {
    await waitUntil(
      () => {
        const current = getServerByName(fixture.name);
        return current !== first && current?.status === 'connected';
      },
      12000,
      'the automatic recovery to connect',
    );
    const recoveredPid = fixturePid(getServerByName(fixture.name)?.transport);
    expect(recoveredPid).not.toBe(firstPid);
    expect(isAlive(recoveredPid)).toBe(true);

    releaseConfig(fixture);
    await manualReload;
    expect(await waitForServerConnect(fixture.name)).toBe(true);
    const current = getServerByName(fixture.name)!;
    expect(current.status).toBe('connected');
    const currentPid = fixturePid(current.transport);
    expect(currentPid).not.toBe(recoveredPid);

    const result = await current.client!.callTool({ name: 'identity', arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result).toMatchObject({ content: [{ type: 'text' }] });
    const [identity] = result.content as { text: string }[];
    expect(JSON.parse(identity.text)).toMatchObject({ pid: currentPid });
    await waitUntil(() => !isAlive(recoveredPid), 5000, 'the recovered child to exit');
    expect([firstPid, recoveredPid, currentPid].filter(isAlive)).toEqual([currentPid]);
    expect(mockTransports).toHaveLength(3);
  } finally {
    releaseConfig(fixture);
    await manualReload.catch(() => undefined);
  }
}, 25000);

test('full initialization closes the child recovered while it builds a replacement', async () => {
  mockFindById.mockResolvedValue(fixture);
  mockFindAll.mockResolvedValue([fixture]);
  await initializeClientsFromSettings(false);
  expect(await waitForServerConnect(fixture.name)).toBe(true);
  const first = getServerByName(fixture.name)!;
  expect(first.status).toBe('connected');
  const firstPid = fixturePid(first.transport);

  await disconnectWithMinimumBackoff(first.transport);
  expect(first.status).toBe('disconnected');
  mockFindById.mockClear();
  let releaseRecoveryConfig!: (config: ServerConfigWithName) => void;
  mockFindById.mockReturnValueOnce(
    new Promise((resolve) => {
      releaseRecoveryConfig = resolve;
    }),
  );
  let releaseFullInitialization!: (env: Record<string, string>) => void;
  const paused = new Promise<Record<string, string>>((resolve) => {
    releaseFullInitialization = resolve;
  });
  let fullInitialization: ReturnType<typeof initializeClientsFromSettings> | undefined;
  try {
    await waitUntil(
      () => mockFindById.mock.calls.length > 0,
      12000,
      'recovery configuration lookup',
    );
    const getEnvironment = jest.mocked(getServerEnvironment);
    getEnvironment.mockClear();
    getEnvironment.mockReturnValueOnce(paused);
    fullInitialization = initializeClientsFromSettings(false);
    await waitUntil(
      () => getEnvironment.mock.calls.length > 0,
      4000,
      'full transport construction',
    );
    expect(getServerByName(fixture.name)).toBe(first);

    releaseRecoveryConfig(fixture);
    await waitUntil(
      () => {
        const current = getServerByName(fixture.name);
        return current !== first && current?.status === 'connected';
      },
      5000,
      'the automatic recovery to connect',
    );
    const recoveredPid = fixturePid(getServerByName(fixture.name)?.transport);
    expect(isAlive(recoveredPid)).toBe(true);

    releaseFullInitialization({});
    await fullInitialization;
    expect(await waitForServerConnect(fixture.name)).toBe(true);
    const current = getServerByName(fixture.name)!;
    expect(current.status).toBe('connected');
    const currentPid = fixturePid(current.transport);
    expect(currentPid).not.toBe(recoveredPid);
    await waitUntil(() => !isAlive(recoveredPid), 5000, 'the displaced child to exit');
    expect([firstPid, recoveredPid, currentPid].filter(isAlive)).toEqual([currentPid]);
  } finally {
    releaseRecoveryConfig(fixture);
    releaseFullInitialization({});
    await fullInitialization?.catch(() => undefined);
  }
}, 30000);
