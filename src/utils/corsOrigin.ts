/**
 * Resolve the CORS origin policy for incoming requests.
 *
 * By default only same-host origins (and origins listed in the
 * `ALLOWED_ORIGINS` environment variable) are reflected. Non-browser
 * requests without an `Origin` header receive no CORS headers, which keeps
 * MCP clients and server-to-server traffic working unchanged.
 */

const parseAllowedOrigins = (raw: string | undefined): string[] =>
  (raw || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

const STRICT_HTTP_ORIGIN_PATTERN = /^https?:\/\/[^\s/@?#\\]+$/i;

const parseOrigin = (origin: string): URL | null => {
  if (!STRICT_HTTP_ORIGIN_PATTERN.test(origin) || origin.endsWith(':')) {
    return null;
  }
  try {
    const parsed = new URL(origin);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

/**
 * Read the Host header the way URL reads the origin's host: lowercased, and
 * without the scheme's default port, so `MCPHub.example.com:443` matches
 * `https://mcphub.example.com`.
 */
const normalizeRequestHost = (requestHost: string, protocol: string): string | null => {
  if (!requestHost || /[\s/@?#\\]/.test(requestHost) || requestHost.endsWith(':')) {
    return null;
  }
  try {
    const parsed = new URL(`${protocol}//${requestHost}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    return parsed.host;
  } catch {
    return null;
  }
};

/**
 * Returns the value to pass back to the `cors` middleware callback:
 * - a string: reflect this exact origin (allowed)
 * - `false`: do not emit CORS headers (denied or not applicable)
 */
export const resolveCorsOrigin = (
  requestOrigin: string | undefined,
  requestHost: string | undefined,
  allowedOriginsEnv: string | undefined,
): string | false => {
  if (!requestOrigin) {
    return false;
  }

  const allowed = parseAllowedOrigins(allowedOriginsEnv);
  if (allowed.includes(requestOrigin)) {
    return requestOrigin;
  }

  // Allow same-host requests regardless of scheme/port mismatch behind
  // reverse proxies, as long as the effective host matches.
  const origin = parseOrigin(requestOrigin);
  if (origin && origin.host && requestHost) {
    if (origin.host === normalizeRequestHost(requestHost, origin.protocol)) {
      return requestOrigin;
    }
  }

  return false;
};
