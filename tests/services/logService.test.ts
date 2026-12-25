describe('logService formatting', () => {
  let logService: typeof import('../../src/services/logService.js').default;

  beforeAll(async () => {
    ({ default: logService } = await import('../../src/services/logService.js'));
  });

  beforeEach(() => {
    logService.clearLogs();
  });

  it('captures info events with compact fields and escaped line breaks', () => {
    console.info('[123] [worker] start\r\nnext\u2028last\u2029end', {
      jobId: 4,
      token: 'top-secret',
    });

    expect(logService.getLogs()).toEqual([
      expect.objectContaining({
        type: 'info',
        source: 'worker',
        processId: '123',
        message: 'start\\r\\nnext\\u2028last\\u2029end {"jobId":4,"token":"[REDACTED]"}',
      }),
    ]);
  });

  it('keeps nested Error details when logging structured objects', () => {
    const error = new Error('structured failure');
    (error as Error & { code?: string }).code = 'E_STRUCTURED';

    console.error('Structured log failure', {
      requestId: 'req-123',
      error,
    });

    const lastLog = logService.getLogs().at(-1);

    expect(lastLog).toBeDefined();
    expect(lastLog?.message).toContain('Structured log failure');
    expect(lastLog?.message).toContain('structured failure');
    expect(lastLog?.message).toContain('E_STRUCTURED');
    expect(lastLog?.message).toContain('"stack":"Error: structured failure\\n');
    expect(lastLog?.message).not.toMatch(/[\r\n]/);
  });

  it('redacts direct remote HTTP errors when logging Error instances', () => {
    const error = Object.assign(new Error('oauth access_token=top-secret'), {
      code: 'ERR_BAD_REQUEST',
      response: {
        status: 400,
        data: {
          access_token: 'top-secret',
        },
        headers: {
          'x-request-id': 'req-remote',
        },
      },
    });

    console.error('OAuth exchange failed:', error);

    const lastLog = logService.getLogs().at(-1);

    expect(lastLog).toBeDefined();
    expect(lastLog?.message).toContain('OAuth exchange failed:');
    expect(lastLog?.message).toContain('oauth access_token=[REDACTED]');
    expect(lastLog?.message).toContain('"status":400');
    expect(lastLog?.message).toContain('"requestId":"req-remote"');
    expect(lastLog?.message).not.toContain('top-secret');
  });
});

describe('logService console timestamp formatting', () => {
  let logService: typeof import('../../src/services/logService.js').default;

  beforeAll(async () => {
    ({ default: logService } = await import('../../src/services/logService.js'));
  });

  it('renders console timestamps as ISO 8601 with the local UTC offset', () => {
    const formatTimestamp = (
      logService as unknown as { formatTimestamp(t: number): string }
    ).formatTimestamp.bind(logService);
    const ts = Date.UTC(2026, 8, 11, 8, 15, 59, 327); // 2026-09-11T08:15:59.327Z

    const output = formatTimestamp(ts);

    // Explicit numeric offset, never the bare `Z` form of the old toISOString() output.
    expect(output).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);

    // Wall clock must match an independent ICU reference computed in the process timezone.
    const parts = new Intl.DateTimeFormat('en-CA', {
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(ts));
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === type)?.value ?? '';
    const referenceWallClock =
      `${get('year')}-${get('month')}-${get('day')}` +
      `T${get('hour')}:${get('minute')}:${get('second')}.327`;

    // Offset must reflect the same process timezone at that instant.
    const offsetMinutes = -new Date(ts).getTimezoneOffset();
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const absOffset = Math.abs(offsetMinutes);
    const offsetHH = String(Math.floor(absOffset / 60)).padStart(2, '0');
    const offsetMM = String(absOffset % 60).padStart(2, '0');

    expect(output).toBe(`${referenceWallClock}${sign}${offsetHH}:${offsetMM}`);

    // Round-trips through Date.parse back to the exact original instant.
    expect(Date.parse(output)).toBe(ts);
  });
});

describe('logService server attribution', () => {
  let logService: typeof import('../../src/services/logService.js').default;
  let withServerLogContext: typeof import('../../src/utils/serverLogContext.js').withServerLogContext;

  beforeAll(async () => {
    ({ default: logService } = await import('../../src/services/logService.js'));
    ({ withServerLogContext } = await import('../../src/utils/serverLogContext.js'));
  });

  beforeEach(() => {
    logService.clearLogs();
  });

  it('stamps the server of the current context and leaves other entries as they were', () => {
    withServerLogContext('alpha', () => console.log('connecting'));
    console.log('hub started');

    const [serverEntry, hubEntry] = logService.getLogs();
    expect(serverEntry).toEqual(
      expect.objectContaining({ message: 'connecting', serverName: 'alpha' }),
    );
    expect(hubEntry.message).toBe('hub started');
    expect(hubEntry).not.toHaveProperty('serverName');
  });

  it('stamps the tool of the current call', () => {
    withServerLogContext('alpha', () => console.info('calling'), 'search');
    withServerLogContext('alpha', () => console.info('connecting'));

    const [callEntry, serverEntry] = logService.getLogs('alpha');
    expect(callEntry).toMatchObject({ serverName: 'alpha', toolName: 'search' });
    expect(serverEntry).not.toHaveProperty('toolName');
  });

  it('keeps a server history that other servers cannot push out of the shared buffer', () => {
    withServerLogContext('quiet', () => console.log('quiet connected'));
    withServerLogContext('busy', () => {
      for (let i = 0; i < 1000; i += 1) console.log(`busy ${i}`);
    });

    expect(logService.getLogs().some((log) => log.serverName === 'quiet')).toBe(false);
    expect(logService.getLogs('quiet').map((log) => log.message)).toEqual(['quiet connected']);
    expect(logService.getLogs('busy')).toHaveLength(100);
    expect(logService.getLogs('busy').at(-1)?.message).toBe('busy 999');
    expect(logService.getLogs('unknown')).toEqual([]);
  });

  it('drops the histories of servers that are not retained', () => {
    withServerLogContext('kept', () => console.log('kept line'));
    withServerLogContext('removed', () => console.log('removed line'));

    logService.retainServerLogs(['kept', 'never-logged']);

    expect(logService.getLogs('kept').map((log) => log.message)).toEqual(['kept line']);
    expect(logService.getLogs('removed')).toEqual([]);
    // The shared buffer is history of the hub, not of the server.
    expect(logService.getLogs().map((log) => log.message)).toContain('removed line');
  });

  it('clears the server histories with the shared buffer', () => {
    withServerLogContext('alpha', () => console.log('connecting'));

    logService.clearLogs();

    expect(logService.getLogs('alpha')).toEqual([]);
  });
});

describe('logService per-server limit', () => {
  const loadWithLimit = async (limit: string) => {
    process.env.MCPHUB_SERVER_LOG_LIMIT = limit;
    try {
      let loaded!: {
        logService: typeof import('../../src/services/logService.js').default;
        withServerLogContext: typeof import('../../src/utils/serverLogContext.js').withServerLogContext;
      };
      await jest.isolateModulesAsync(async () => {
        loaded = {
          logService: (await import('../../src/services/logService.js')).default,
          withServerLogContext: (await import('../../src/utils/serverLogContext.js'))
            .withServerLogContext,
        };
      });
      return loaded;
    } finally {
      delete process.env.MCPHUB_SERVER_LOG_LIMIT;
    }
  };

  const originalConsole = { ...console };
  afterEach(() => {
    // Each isolated load wraps console again; undo it so suites stay independent.
    Object.assign(console, originalConsole);
  });

  it('honours MCPHUB_SERVER_LOG_LIMIT', async () => {
    const { logService, withServerLogContext } = await loadWithLimit('3');

    withServerLogContext('alpha', () => {
      for (let i = 0; i < 5; i += 1) console.log(`line ${i}`);
    });

    expect(logService.getLogs('alpha').map((log) => log.message)).toEqual([
      'line 2',
      'line 3',
      'line 4',
    ]);
  });

  it('falls back to the shared buffer when the per-server history is off', async () => {
    const { logService, withServerLogContext } = await loadWithLimit('0');

    withServerLogContext('alpha', () => console.log('alpha line'));
    console.log('hub line');

    expect(logService.getLogs('alpha').map((log) => log.message)).toEqual(['alpha line']);
  });

  it('ignores a value that is not a non-negative integer', async () => {
    const { logService, withServerLogContext } = await loadWithLimit('-1');

    withServerLogContext('alpha', () => {
      for (let i = 0; i < 150; i += 1) console.log(`line ${i}`);
    });

    expect(logService.getLogs('alpha')).toHaveLength(100);
  });

  it('caps the entries kept across servers, taking them from the longest histories', async () => {
    // Thousands of lines: keep them out of the test output.
    console.log = () => undefined;
    const { logService, withServerLogContext } = await loadWithLimit('5000');
    const busy = Array.from({ length: 5 }, (_, index) => `busy-${index}`);

    withServerLogContext('quiet', () => console.log('quiet connected'));
    for (const name of busy) {
      withServerLogContext(name, () => {
        for (let i = 0; i < 5000; i += 1) console.log(`${name} ${i}`);
      });
    }

    const counts = busy.map((name) => logService.getLogs(name).length);
    expect(counts.reduce((sum, count) => sum + count, 1)).toBe(20_000);
    expect(Math.min(...counts)).toBeGreaterThan(3_000);
    for (const name of busy) {
      expect(logService.getLogs(name).at(-1)?.message).toBe(`${name} 4999`);
    }
    expect(logService.getLogs('quiet').map((log) => log.message)).toEqual(['quiet connected']);
  });
});
