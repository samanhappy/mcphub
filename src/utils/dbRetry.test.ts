import { TypeORMError } from 'typeorm';
import { isRetryableDbError, withDbRetry } from './dbRetry.js';

describe('isRetryableDbError', () => {
  it('treats a disconnected TypeORM driver as retryable', () => {
    expect(isRetryableDbError(new TypeORMError('Driver not Connected'))).toBe(true);
  });
});

describe('withDbRetry', () => {
  it('falls back to defaults when explicit undefined options are passed', async () => {
    let calls = 0;
    const delays: number[] = [];

    const result = await withDbRetry(
      async () => {
        calls++;
        if (calls < 2) {
          throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        }
        return 'ok';
      },
      {
        maxRetries: undefined,
        initialDelayMs: 0,
        maxDelayMs: undefined,
        backoffMultiplier: undefined,
        jitter: undefined,
        onRetry: (_err, _attempt, delayMs) => {
          delays.push(delayMs);
        },
      },
    );

    expect(result).toBe('ok');
    expect(calls).toBe(2);
    expect(delays).toEqual([0]);
  });

  it('still executes the operation once when maxRetries is negative', async () => {
    let calls = 0;
    const result = await withDbRetry(
      async () => {
        calls++;
        return 'executed';
      },
      { maxRetries: -2 },
    );

    expect(result).toBe('executed');
    expect(calls).toBe(1);
  });

  it('does not retry when maxRetries is negative and the operation fails with a retryable error', async () => {
    let calls = 0;
    await expect(
      withDbRetry(
        async () => {
          calls++;
          throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        },
        { maxRetries: -1, initialDelayMs: 0 },
      ),
    ).rejects.toThrow('connection reset');

    expect(calls).toBe(1);
  });

  it('falls back to default retries when maxRetries is NaN', async () => {
    let calls = 0;
    const result = await withDbRetry(
      async () => {
        calls++;
        if (calls < 2) {
          throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        }
        return 'recovered';
      },
      { maxRetries: Number.NaN, initialDelayMs: 0, jitter: false },
    );

    expect(result).toBe('recovered');
    expect(calls).toBe(2);
  });

  it('produces finite non-negative retry delays when delay options are invalid or negative', async () => {
    let calls = 0;
    const delays: number[] = [];

    const result = await withDbRetry(
      async () => {
        calls++;
        if (calls < 3) {
          throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        }
        return 'ok';
      },
      {
        maxRetries: 3,
        initialDelayMs: -50,
        maxDelayMs: -10,
        backoffMultiplier: -2,
        jitter: false,
        onRetry: (_err, _attempt, delayMs) => {
          delays.push(delayMs);
        },
      },
    );

    expect(result).toBe('ok');
    expect(delays).toEqual([0, 0]);
    expect(delays.every((d) => Number.isFinite(d) && d >= 0)).toBe(true);
  });

  it('falls back to default initialDelayMs when initialDelayMs is undefined', async () => {
    let calls = 0;
    const delays: number[] = [];

    const result = await withDbRetry(
      async () => {
        calls++;
        if (calls < 2) {
          throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        }
        return 'ok';
      },
      {
        maxRetries: 1,
        initialDelayMs: undefined,
        maxDelayMs: 1,
        jitter: false,
        onRetry: (_err, _attempt, delayMs) => {
          delays.push(delayMs);
        },
      },
    );

    expect(result).toBe('ok');
    expect(delays).toEqual([1]);
  });

  it('keeps maxDelayMs: Infinity uncapped', async () => {
    jest.useFakeTimers();
    try {
      let calls = 0;
      const delays: number[] = [];

      const promise = withDbRetry(
        async () => {
          calls++;
          if (calls < 2) {
            throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
          }
          return 'ok';
        },
        {
          maxRetries: 1,
          initialDelayMs: 60000,
          maxDelayMs: Infinity,
          jitter: false,
          onRetry: (_err, _attempt, delayMs) => {
            delays.push(delayMs);
          },
        },
      );

      await jest.advanceTimersByTimeAsync(60000);
      await expect(promise).resolves.toBe('ok');
      expect(calls).toBe(2);
      expect(delays).toEqual([60000]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps maxRetries: Infinity retrying past the default retry limit', async () => {
    let calls = 0;

    const result = await withDbRetry(
      async () => {
        calls++;
        if (calls < 7) {
          throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        }
        return 'ok';
      },
      {
        maxRetries: Infinity,
        initialDelayMs: 0,
        jitter: false,
      },
    );

    expect(result).toBe('ok');
    expect(calls).toBe(7);
  });

  it('falls back to defaults when maxRetries or maxDelayMs is -Infinity', async () => {
    jest.useFakeTimers();
    try {
      let calls = 0;
      const delays: number[] = [];

      const promise = withDbRetry(
        async () => {
          calls++;
          if (calls < 2) {
            throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
          }
          return 'ok';
        },
        {
          maxRetries: -Infinity,
          initialDelayMs: 60000,
          maxDelayMs: -Infinity,
          jitter: false,
          onRetry: (_err, _attempt, delayMs) => {
            delays.push(delayMs);
          },
        },
      );

      await jest.advanceTimersByTimeAsync(30000);
      await expect(promise).resolves.toBe('ok');
      expect(calls).toBe(2);
      expect(delays).toEqual([30000]);
    } finally {
      jest.useRealTimers();
    }
  });
});
