const DEFAULT_CAPACITY = 256;
const DEFAULT_TTL_MS = 5 * 60 * 1000;

interface QueryEmbeddingCacheOptions {
  capacity?: number;
  ttlMs?: number;
  now?: () => number;
}

interface QueryEmbeddingCacheEntry {
  vector: number[];
  expiresAt: number;
}

/** Stores recent query embeddings and shares pending loads for identical keys. */
export class QueryEmbeddingCache {
  private readonly entries = new Map<string, QueryEmbeddingCacheEntry>();
  private readonly inFlight = new Map<string, Promise<number[]>>();
  private readonly capacity: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor({
    capacity = DEFAULT_CAPACITY,
    ttlMs = DEFAULT_TTL_MS,
    now = () => Date.now(),
  }: QueryEmbeddingCacheOptions = {}) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError('Query embedding cache capacity must be a positive integer');
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError('Query embedding cache TTL must be a positive finite number');
    }
    this.capacity = capacity;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  /** Returns an independent copy of an embedding, loading it if needed. */
  async getOrCreate(key: string, load: () => Promise<number[]>): Promise<number[]> {
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      if (cached.expiresAt > this.now()) {
        this.entries.set(key, cached);
        return [...cached.vector];
      }
    }

    const pending = this.inFlight.get(key);
    if (pending) return [...(await pending)];

    const request = Promise.resolve()
      .then(load)
      .then((vector) => [...vector]);
    this.inFlight.set(key, request);
    try {
      const vector = await request;
      // Clearing the cache detaches pending loads from the current entries.
      if (this.inFlight.get(key) === request) this.store(key, vector);
      return [...vector];
    } finally {
      if (this.inFlight.get(key) === request) this.inFlight.delete(key);
    }
  }

  private store(key: string, vector: number[]): void {
    const now = this.now();
    this.entries.set(key, { vector, expiresAt: now + this.ttlMs });
    if (this.entries.size <= this.capacity) return;

    for (const [entryKey, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(entryKey);
    }
    if (this.entries.size > this.capacity) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
  }

  /** Drops cached entries and prevents pending loads from populating them later. */
  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }
}
