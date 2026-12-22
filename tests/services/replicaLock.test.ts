import { withKeyedLock } from '../../src/services/replicaLock.js';

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

test('serializes concurrent actions with the same key in FIFO order', async () => {
  const order: string[] = [];
  const first = deferred<void>();
  const second = deferred<void>();
  const run = (label: string, gate: Promise<void>) =>
    withKeyedLock('server-a', async () => {
      order.push(`${label}-start`);
      await gate;
      order.push(`${label}-end`);
    });
  const a = run('a', first.promise);
  const b = run('b', second.promise);
  first.resolve();
  await a;
  second.resolve();
  await b;
  expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
});

test('does not serialize actions with different keys', async () => {
  const gate = deferred<void>();
  const a = withKeyedLock('server-a', async () => gate.promise);
  const b = withKeyedLock('server-b', async () => 'done');
  await expect(b).resolves.toBe('done');
  gate.resolve();
  await expect(a).resolves.toBeUndefined();
});

test('a rejected action does not poison the queue', async () => {
  const run = withKeyedLock('server-a', async () => {
    throw new Error('boom');
  });
  await expect(run).rejects.toThrow('boom');
  const next = withKeyedLock('server-a', async () => 'recovered');
  await expect(next).resolves.toBe('recovered');
});

test('nested acquisition of the same key is reentrant', async () => {
  const outer = withKeyedLock('server-a', async () =>
    withKeyedLock('server-a', async () => 'nested'),
  );
  await expect(outer).resolves.toBe('nested');
});

test.each([false, true])(
  'a task from a nested lock queues after outer release (outer throws: %s)',
  async (throws) => {
    const resume = deferred<void>();
    const queued = deferred<void>();
    const holderStarted = deferred<void>();
    const finishHolder = deferred<void>();
    const order: string[] = [];
    let task: Promise<void> | undefined;

    const outer = withKeyedLock('server-a', async () => {
      await withKeyedLock('server-b', async () => {
        task = resume.promise.then(() => {
          const acquisition = withKeyedLock('server-a', async () => {
            order.push('task');
          });
          queued.resolve();
          return acquisition;
        });
      });
      if (throws) throw new Error('outer failed');
    });
    if (throws) await expect(outer).rejects.toThrow('outer failed');
    else await outer;

    const holder = withKeyedLock('server-a', async () => {
      holderStarted.resolve();
      await finishHolder.promise;
      order.push('holder-end');
    });
    await holderStarted.promise;
    resume.resolve();
    await queued.promise;
    finishHolder.resolve();
    await Promise.all([holder, task]);

    expect(order).toEqual(['holder-end', 'task']);
  },
);

test('a waiter that times out gives its turn up without blocking the queue', async () => {
  const holder = deferred<void>();
  const order: string[] = [];
  const held = withKeyedLock('server-a', async () => {
    order.push('holder');
    await holder.promise;
  });
  const timedOut = withKeyedLock('server-a', async () => order.push('timed-out'), {
    timeoutMs: 20,
  });
  const later = withKeyedLock('server-a', async () => order.push('later'));
  await expect(timedOut).rejects.toThrow('Timed out waiting for a lock held in this process');
  holder.resolve();
  await held;
  await later;
  expect(order).toEqual(['holder', 'later']);
  // The queue is empty again.
  await expect(withKeyedLock('server-a', async () => 'free', { timeoutMs: 20 })).resolves.toBe(
    'free',
  );
});

test('a task started inside a non-reentrant holder queues behind it', async () => {
  const order: string[] = [];
  let task: Promise<unknown> | undefined;
  await withKeyedLock(
    'server-a',
    async () => {
      order.push('holder-start');
      task = withKeyedLock('server-a', async () => order.push('task'), { reentrant: false });
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push('holder-end');
    },
    { reentrant: false },
  );
  await task;
  expect(order).toEqual(['holder-start', 'holder-end', 'task']);
});
