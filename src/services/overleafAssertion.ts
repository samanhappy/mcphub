import { createHmac, timingSafeEqual } from 'node:crypto';

export interface OverleafAssertion {
  id: string;
  nonce: string;
  ts: number;
  password: string;
}

// Single-process candidate only. No production key, cookies, or password is
// logged or returned. A restart cannot overwrite an existing identity.
export function makeOverleafVerifier(key: Buffer, clock = Date.now) {
  const seen = new Map<string, number>();
  return (input: unknown, signature: unknown): OverleafAssertion | null => {
    if (key.length !== 32 || !input || typeof input !== 'object' ||
        Array.isArray(input) || typeof signature !== 'string' ||
        !/^[a-f0-9]{64}$/.test(signature)) return null;
    const body = input as Record<string, unknown>;
    if (Object.keys(body).sort().join(',') !== 'id,nonce,password,ts') return null;
    const { id, nonce, ts, password } = body;
    if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id) ||
        typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce) ||
        typeof ts !== 'number' || !Number.isSafeInteger(ts) ||
        typeof password !== 'string' || !/^Aa9![A-Za-z0-9_-]{43}$/.test(password)) return null;
    const now = clock();
    if (Math.abs(now - ts) > 60_000) return null;
    const expected = createHmac('sha256', key)
      .update(['overleaf-provision-v1', id, nonce, String(ts), password].join('\n'))
      .digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return null;
    for (const [n, expiry] of seen) if (expiry < now) seen.delete(n);
    if (seen.has(nonce) || seen.size >= 10_000) return null;
    seen.set(nonce, ts + 60_000);
    return { id, nonce, ts, password };
  };
}
