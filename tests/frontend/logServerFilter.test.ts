const apiGet = jest.fn();

jest.mock('../../frontend/src/utils/fetchInterceptor', () => ({
  apiGet: (...args: unknown[]) => apiGet(...args),
  apiDelete: jest.fn(),
}));

jest.mock('../../frontend/src/utils/runtime', () => ({
  getApiUrl: (path: string) => `http://localhost:3000/api${path}`,
}));

jest.mock('../../frontend/src/utils/interceptors', () => ({
  getToken: () => 'test-token',
}));

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }

  close() {
    this.closed = true;
  }
}

describe('per-server log filtering in the dashboard log service', () => {
  beforeEach(() => {
    jest.resetModules();
    apiGet.mockReset();
    FakeEventSource.instances = [];
    (global as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  });

  afterEach(() => {
    delete (global as unknown as { EventSource?: unknown }).EventSource;
  });

  it('adds an encoded server parameter only when a server is given', async () => {
    const { withServerParam } = await import('../../frontend/src/services/logService');

    expect(withServerParam('/logs')).toBe('/logs');
    expect(withServerParam('/logs', '')).toBe('/logs');
    expect(withServerParam('/logs', 'github')).toBe('/logs?server=github');
    expect(withServerParam('/logs', 'my server/1&x')).toBe('/logs?server=my%20server%2F1%26x');
    expect(withServerParam('/logs/stream?token=t', 'github')).toBe(
      '/logs/stream?token=t&server=github',
    );
  });

  it('fetches every log without a server and one server’s logs with one', async () => {
    apiGet.mockResolvedValue({ success: true, data: [] });
    const { fetchLogs } = await import('../../frontend/src/services/logService');

    await fetchLogs();
    await fetchLogs('github');

    expect(apiGet).toHaveBeenNthCalledWith(1, '/logs');
    expect(apiGet).toHaveBeenNthCalledWith(2, '/logs?server=github');
  });

  it('streams one server through its own connection and keeps the shared one unfiltered', async () => {
    const { getLogStreamManager, logStreamManager } = await import(
      '../../frontend/src/services/logService'
    );

    expect(getLogStreamManager()).toBe(logStreamManager);
    expect(getLogStreamManager('')).toBe(logStreamManager);

    const unsubscribeAll = logStreamManager.subscribe(() => {});
    const unsubscribeGithub = getLogStreamManager('github').subscribe(() => {});

    expect(FakeEventSource.instances.map((source) => source.url)).toEqual([
      'http://localhost:3000/api/logs/stream?token=test-token',
      'http://localhost:3000/api/logs/stream?token=test-token&server=github',
    ]);

    unsubscribeGithub();
    unsubscribeAll();
  });

  it('shares a server’s connection between subscribers and drops it after the last one leaves', async () => {
    const { getLogStreamManager } = await import('../../frontend/src/services/logService');

    const first = getLogStreamManager('github');
    const unsubscribeA = first.subscribe(() => {});
    const unsubscribeB = getLogStreamManager('github').subscribe(() => {});

    expect(getLogStreamManager('github')).toBe(first);
    expect(FakeEventSource.instances).toHaveLength(1);

    unsubscribeA();
    expect(FakeEventSource.instances[0].closed).toBe(false);
    unsubscribeB();
    expect(FakeEventSource.instances[0].closed).toBe(true);

    // A later subscriber gets a fresh manager and connection.
    expect(getLogStreamManager('github')).not.toBe(first);
  });

  it('delivers a server stream’s messages only to that server’s subscribers', async () => {
    const { getLogStreamManager } = await import('../../frontend/src/services/logService');

    const githubMessages: string[] = [];
    const slackMessages: string[] = [];
    const unsubscribeGithub = getLogStreamManager('github').subscribe((event) =>
      githubMessages.push(event.data),
    );
    const unsubscribeSlack = getLogStreamManager('slack').subscribe((event) =>
      slackMessages.push(event.data),
    );

    const githubSource = FakeEventSource.instances.find((source) =>
      source.url.endsWith('server=github'),
    )!;
    githubSource.onmessage?.({ data: 'from github' } as MessageEvent);

    expect(githubMessages).toEqual(['from github']);
    expect(slackMessages).toEqual([]);

    unsubscribeGithub();
    unsubscribeSlack();
  });
});
