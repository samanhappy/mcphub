import { IncomingHttpHeaders } from 'node:http';
import { SystemConfig } from '../types/index.js';
import { logger } from './logger.js';

type HeaderValue = string | string[] | undefined;

export const DEFAULT_BEARER_AUTH_HEADER_NAME = 'Authorization';
export const DEFAULT_JSON_BODY_LIMIT = '1mb';

export const resolveBearerAuthHeaderName = (systemConfig?: SystemConfig | null): string => {
  const rawHeaderName = systemConfig?.routing?.bearerAuthHeaderName?.trim();
  return rawHeaderName || DEFAULT_BEARER_AUTH_HEADER_NAME;
};

export const MIN_JSON_BODY_LIMIT_BYTES = 1024;
export const MAX_JSON_BODY_LIMIT_BYTES = 100 * 1024 * 1024;

const BYTE_UNITS: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };

/**
 * Parse a body size such as `1mb`, `512kb` or `2048` into bytes, or null when
 * the value is not a plain size. The accepted forms are a subset of what
 * Express's body parser reads, and give the same number of bytes.
 */
export const parseJsonBodyLimit = (value: string): number | null => {
  const match = /^(\d+(?:\.\d+)?) *(b|kb|mb|gb)?$/i.exec(value.trim());
  if (!match) {
    return null;
  }
  return Math.floor(Number(match[1]) * BYTE_UNITS[(match[2] ?? 'b').toLowerCase()]);
};

/** Whether a JSON body limit is a size from 1kb to 100mb. */
export const isValidJsonBodyLimit = (value: string): boolean => {
  const bytes = parseJsonBodyLimit(value);
  return bytes !== null && bytes >= MIN_JSON_BODY_LIMIT_BYTES && bytes <= MAX_JSON_BODY_LIMIT_BYTES;
};

let lastIgnoredJsonBodyLimit: string | undefined;

/**
 * JSON body limit for the request parser. A stored value that does not parse,
 * or is under 1kb, falls back to the default: the parser would otherwise fail
 * every request, login included, so the setting could not be fixed.
 */
export const resolveJsonBodyLimit = (systemConfig?: SystemConfig | null): string => {
  const rawLimit = systemConfig?.routing?.jsonBodyLimit?.trim();
  if (!rawLimit) {
    return DEFAULT_JSON_BODY_LIMIT;
  }

  const bytes = parseJsonBodyLimit(rawLimit);
  if (bytes === null || bytes < MIN_JSON_BODY_LIMIT_BYTES) {
    if (lastIgnoredJsonBodyLimit !== rawLimit) {
      lastIgnoredJsonBodyLimit = rawLimit;
      logger.warn(
        `Ignoring invalid routing.jsonBodyLimit "${rawLimit}", using ${DEFAULT_JSON_BODY_LIMIT}`,
      );
    }
    return DEFAULT_JSON_BODY_LIMIT;
  }
  return rawLimit;
};

const findHeaderValue = (
  headers: IncomingHttpHeaders | Record<string, HeaderValue>,
  headerName: string,
): HeaderValue => {
  if (!headers) {
    return undefined;
  }

  if (headers[headerName]) {
    return headers[headerName];
  }

  const lowerHeaderName = headerName.toLowerCase();
  if (headers[lowerHeaderName]) {
    return headers[lowerHeaderName];
  }

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerHeaderName) {
      return value;
    }
  }

  return undefined;
};

export const getBearerAuthHeaderValue = (
  headers: IncomingHttpHeaders | Record<string, HeaderValue>,
  systemConfig?: SystemConfig | null,
): string | undefined => {
  const headerValue = findHeaderValue(headers, resolveBearerAuthHeaderName(systemConfig));
  return Array.isArray(headerValue) ? headerValue[0] : headerValue;
};

/**
 * Parse an Authorization header value of the form `Bearer <token>`.
 * The auth-scheme is matched case-insensitively (RFC 7235 section 2.1).
 */
export const parseBearerAuthorization = (value: string | undefined | null): string | null => {
  const match = /^bearer[ \t]+(.*)$/i.exec(value ?? '');
  return match?.[1].trim() || null;
};

export const getBearerTokenFromHeaders = (
  headers: IncomingHttpHeaders | Record<string, HeaderValue>,
  systemConfig?: SystemConfig | null,
): string | null => {
  const authHeader = getBearerAuthHeaderValue(headers, systemConfig);

  return parseBearerAuthorization(authHeader);
};

/**
 * Header that carries the forward-auth JWT instead of the bearer auth header,
 * for gateways that send it raw (e.g. Cloudflare Access `Cf-Access-Jwt-Assertion`).
 */
export const resolveForwardAuthTokenHeaderName = (
  systemConfig?: SystemConfig | null,
): string | undefined =>
  process.env.FORWARD_AUTH_TOKEN_HEADER?.trim() ||
  systemConfig?.auth?.forwardAuth?.jwks?.tokenHeader?.trim() ||
  undefined;

/**
 * Read the forward-auth JWT: from the configured token header, sent raw or as
 * `Bearer <jwt>`, otherwise from the bearer auth header.
 */
export const getForwardAuthTokenFromHeaders = (
  headers: IncomingHttpHeaders | Record<string, HeaderValue>,
  systemConfig?: SystemConfig | null,
): string | null => {
  const tokenHeader = resolveForwardAuthTokenHeaderName(systemConfig);
  if (!tokenHeader) {
    return getBearerTokenFromHeaders(headers, systemConfig);
  }

  const headerValue = findHeaderValue(headers, tokenHeader);
  const value = (Array.isArray(headerValue) ? headerValue[0] : headerValue)?.trim();
  if (!value) {
    return null;
  }
  return parseBearerAuthorization(value) ?? value;
};
