import { QueryEmbeddingCache } from '../../src/services/queryEmbeddingCache.js';

const deferredVector = () => {
  let resolve!: (vector: number[]) => void;
  const promise = new Promise<number[]>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

describe('QueryEmbeddingCache', () => {
  it('recomputes at the TTL boundary even after a hit', async () => {
    let now = 0;
    const cache = new QueryEmbeddingCache({ ttlMs: 100, now: () => now });
    const load = jest.fn().mockResolvedValueOnce([1]).mockResolvedValueOnce([2]);

    await expect(cache.getOrCreate('query', load)).resolves.toEqual([1]);
    now = 99;
    await expect(cache.getOrCreate('query', load)).resolves.toEqual([1]);
    expect(load).toHaveBeenCalledTimes(1);

    now = 100;
    await expect(cache.getOrCreate('query', load)).resolves.toEqual([2]);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used entry and refreshes recency on a hit', async () => {
    const cache = new QueryEmbeddingCache({ capacity: 2 });
    const load = jest.fn().mockResolvedValue([1]);

    await cache.getOrCreate('first', load);
    await cache.getOrCreate('second', load);
    await cache.getOrCreate('first', load);
    await cache.getOrCreate('third', load);
    await cache.getOrCreate('first', load);
    expect(load).toHaveBeenCalledTimes(3);

    await cache.getOrCreate('second', load);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('discards expired entries before evicting live entries at capacity', async () => {
    let now = 0;
    const cache = new QueryEmbeddingCache({ capacity: 2, ttlMs: 100, now: () => now });
    const load = jest.fn().mockResolvedValue([1]);

    await cache.getOrCreate('expiring', load);
    now = 10;
    await cache.getOrCreate('live', load);
    now = 99;
    await cache.getOrCreate('expiring', load);
    expect(load).toHaveBeenCalledTimes(2);

    now = 100;
    await cache.getOrCreate('new', load);
    await cache.getOrCreate('live', load);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('coalesces concurrent loads and gives each caller an independent copy', async () => {
    const cache = new QueryEmbeddingCache();
    const sourceVector = [1, 2];
    const load = jest.fn().mockResolvedValue(sourceVector);
    const [first, second] = await Promise.all([
      cache.getOrCreate('query', load),
      cache.getOrCreate('query', load),
    ]);

    first[0] = 3;
    expect(second).toEqual([1, 2]);
    second[0] = 4;
    sourceVector[0] = 5;
    const hit = await cache.getOrCreate('query', load);
    expect(hit).toEqual([1, 2]);
    hit[0] = 6;
    await expect(cache.getOrCreate('query', load)).resolves.toEqual([1, 2]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('shares provider errors with waiting callers and allows a retry', async () => {
    const cache = new QueryEmbeddingCache();
    const error = new Error('Provider unavailable');
    const load = jest.fn().mockRejectedValueOnce(error).mockResolvedValueOnce([1]);

    await Promise.all([
      expect(cache.getOrCreate('query', load)).rejects.toBe(error),
      expect(cache.getOrCreate('query', load)).rejects.toBe(error),
    ]);
    expect(load).toHaveBeenCalledTimes(1);
    await expect(cache.getOrCreate('query', load)).resolves.toEqual([1]);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps a cleared request from repopulating the cache or replacing a new request', async () => {
    const cache = new QueryEmbeddingCache();
    const original = deferredVector();
    const replacement = deferredVector();
    const load = jest
      .fn()
      .mockReturnValueOnce(original.promise)
      .mockReturnValueOnce(replacement.promise)
      .mockResolvedValueOnce([3]);

    const originalRequest = cache.getOrCreate('query', load);
    cache.clear();
    const replacementRequest = cache.getOrCreate('query', load);
    original.resolve([1]);
    await expect(originalRequest).resolves.toEqual([1]);

    const joinedRequest = cache.getOrCreate('query', load);
    replacement.resolve([2]);
    await expect(Promise.all([replacementRequest, joinedRequest])).resolves.toEqual([[2], [2]]);
    expect(load).toHaveBeenCalledTimes(2);

    cache.clear();
    await expect(cache.getOrCreate('query', load)).resolves.toEqual([3]);
    expect(load).toHaveBeenCalledTimes(3);
  });
});
