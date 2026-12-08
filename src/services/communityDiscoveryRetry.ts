// Retry only side-effect-free modern tools/list discovery, never tool calls.
// No raw exception messages, headers, URLs or token values leave this helper.
const TRANSIENT_HTTP = new Set([408, 500, 502, 503, 504]);
const NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'REQUEST_TIMEOUT',
]);

export type DiscoveryFailureKind =
  | 'transient-http'
  | 'transient-network'
  | 'authorization'
  | 'rate-limit'
  | 'cancelled'
  | 'other';

// The wrapper can preserve a finite, non-secret category without retaining the
// raw upstream error. A WeakMap avoids serializing the category or cause.
const safeCategories = new WeakMap<object, DiscoveryFailureKind>();

export function rememberDiscoveryFailure(safeError: Error, original: unknown): void {
  safeCategories.set(safeError, discoveryFailureKind(original));
}

type ErrorRecord = {
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  name?: unknown;
  response?: { status?: unknown };
  cause?: { code?: unknown };
};

export function discoveryFailureKind(error: unknown): DiscoveryFailureKind {
  if (!error || typeof error !== 'object') return 'other';
  const remembered = safeCategories.get(error);
  if (remembered !== undefined) return remembered;
  const record = error as ErrorRecord;
  if (record.name === 'AbortError' || record.name === 'TimeoutError' && record.code === 'ABORT_ERR') {
    return 'cancelled';
  }
  if (record.name === 'UnauthorizedError' || record.name === 'ForbiddenError') return 'authorization';
  const status = [record.status, record.statusCode, record.response?.status, record.code]
    .map((value) => typeof value === 'string' && /^[1-5][0-9]{2}$/.test(value) ? Number(value) : value)
    .find((value): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599);
  if (status !== undefined) {
    if (status === 401 || status === 403) return 'authorization';
    if (status === 429) return 'rate-limit';
    return TRANSIENT_HTTP.has(status) ? 'transient-http' : 'other';
  }
  if (record.code === 'ABORT_ERR') return 'cancelled';
  // Unknown SDK validation or protocol errors must never be treated as network failures.
  const network = [record.code, record.cause?.code].some(
    (code) => typeof code === 'string' && NETWORK_CODES.has(code),
  );
  if (network || (error instanceof TypeError && error.message === 'fetch failed')) {
    return 'transient-network';
  }
  return 'other';
}

type RetryOptions = {
  current: () => boolean;
  onRetry?: (kind: DiscoveryFailureKind) => void;
  pause?: (ms: number) => Promise<void>;
  now?: () => number;
};

// Keep the retry inside the existing per-client in-flight discovery promise.
// The 8 s cutoff gates starting another attempt; configured SDK timeouts still
// govern the request duration. No stale catalogue is used on persistent failure.
export async function retryToolDiscovery<T>(list: () => Promise<T>, options: RetryOptions): Promise<T> {
  const now = options.now ?? (() => performance.now());
  const pause = options.pause ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const started = now();
  try {
    return await list();
  } catch (error) {
    const kind = discoveryFailureKind(error);
    if ((kind !== 'transient-http' && kind !== 'transient-network') ||
        !options.current() || now() - started >= 8000) throw error;
    options.onRetry?.(kind);
    await pause(250);
    if (!options.current() || now() - started >= 8000) throw error;
    return list();
  }
}
