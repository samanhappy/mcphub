import crypto from 'node:crypto';
import { decodeJwt, decodeProtectedHeader, errors as joseErrors, jwtVerify } from 'jose';
import type {
  InboundIdentityRequest,
  InboundIdentityStrategy,
  InboundIdentityVerificationResult,
} from '../../services/inboundIdentity.js';
import { parseBearerAuthorization } from '../../utils/bearerAuth.js';
import { logger } from '../../utils/logger.js';

export const OPEN_WEBUI_STRATEGY_ID = 'ee-open-webui';

const DEFAULT_ISSUER = 'open-webui';
const DEFAULT_USER_JWT_HEADER = 'x-openwebui-user-jwt';
const DEFAULT_USERNAME_PREFIX = 'owui_';
const DEFAULT_INTROSPECT_CACHE_MS = 10_000;
const MAX_INTROSPECT_CACHE_MS = 60_000;
const DEFAULT_INTROSPECT_TIMEOUT_MS = 5_000;
const MIN_INTROSPECT_TIMEOUT_MS = 500;
const MAX_INTROSPECT_TIMEOUT_MS = 15_000;
const MAX_INTROSPECT_CACHE_ENTRIES = 1_000;
const CLOCK_TOLERANCE_SECONDS = 30;
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const ALLOWED_OPENWEBUI_ROLES = new Set(['user', 'admin']);

export interface OpenWebUIConnectorConfig {
  enabled: boolean;
  issuer: string;
  userJwtSecret?: string;
  userJwtHeader: string;
  baseUrl?: string;
  allowInternalHttp: boolean;
  sessionIntrospectCacheMs: number;
  sessionIntrospectTimeoutMs: number;
  usernamePrefix: string;
  autoCreate: boolean;
}

interface IntrospectedUser {
  id: string;
  email?: string;
  name?: string;
}

interface CacheEntry {
  user: IntrospectedUser;
  expiresAt: number;
}

const parseBooleanEnv = (value: string | undefined, fallback: boolean): boolean => {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return fallback;
};

const parseBoundedIntEnv = (
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number => {
  if (value === undefined || !value.trim()) return fallback;
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
};

const isAllowedBaseUrl = (rawUrl: string, allowInternalHttp: boolean): boolean => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password || parsed.hash) return false;
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol !== 'http:') return false;
    if (allowInternalHttp) return true;
    return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
};

export const resolveOpenWebUIConnectorConfig = (
  env: NodeJS.ProcessEnv = process.env,
): OpenWebUIConnectorConfig => {
  const enabledSetting = parseBooleanEnv(
    env.OPENWEBUI_CONNECTOR_ENABLED ?? env.EE_OPENWEBUI_CONNECTOR_ENABLED,
    false,
  );
  const issuer =
    (env.OPENWEBUI_ISSUER ?? env.EE_OPENWEBUI_ISSUER)?.trim() || DEFAULT_ISSUER;
  const userJwtSecret =
    (env.OPENWEBUI_USER_JWT_SECRET ?? env.EE_OPENWEBUI_USER_JWT_SECRET)?.trim() || undefined;
  const userJwtHeader = (
    (env.OPENWEBUI_USER_JWT_HEADER ?? env.EE_OPENWEBUI_USER_JWT_HEADER)?.trim() ||
    DEFAULT_USER_JWT_HEADER
  ).toLowerCase();
  const baseUrl =
    (env.OPENWEBUI_BASE_URL ?? env.EE_OPENWEBUI_BASE_URL)?.trim() || undefined;
  const allowInternalHttp = parseBooleanEnv(
    env.OPENWEBUI_ALLOW_INTERNAL_HTTP ?? env.EE_OPENWEBUI_ALLOW_INTERNAL_HTTP,
    false,
  );
  const sessionIntrospectCacheMs = parseBoundedIntEnv(
    env.OPENWEBUI_SESSION_INTROSPECT_CACHE_MS ?? env.EE_OPENWEBUI_SESSION_INTROSPECT_CACHE_MS,
    DEFAULT_INTROSPECT_CACHE_MS,
    0,
    MAX_INTROSPECT_CACHE_MS,
  );
  const sessionIntrospectTimeoutMs = parseBoundedIntEnv(
    env.OPENWEBUI_SESSION_INTROSPECT_TIMEOUT_MS ?? env.EE_OPENWEBUI_SESSION_INTROSPECT_TIMEOUT_MS,
    DEFAULT_INTROSPECT_TIMEOUT_MS,
    MIN_INTROSPECT_TIMEOUT_MS,
    MAX_INTROSPECT_TIMEOUT_MS,
  );
  const usernamePrefix =
    env.OPENWEBUI_USERNAME_PREFIX ?? env.EE_OPENWEBUI_USERNAME_PREFIX ?? DEFAULT_USERNAME_PREFIX;
  const autoCreate = parseBooleanEnv(
    env.OPENWEBUI_AUTO_CREATE ?? env.EE_OPENWEBUI_AUTO_CREATE,
    true,
  );

  let enabled = enabledSetting;
  if (enabled) {
    if (!userJwtSecret && !baseUrl) {
      logger.error(
        'Open WebUI connector disabled: configure OPENWEBUI_USER_JWT_SECRET and/or OPENWEBUI_BASE_URL',
      );
      enabled = false;
    } else if (!HEADER_NAME_PATTERN.test(userJwtHeader)) {
      logger.error(
        'Open WebUI connector disabled: OPENWEBUI_USER_JWT_HEADER must be a valid HTTP header name',
      );
      enabled = false;
    } else if (baseUrl && !isAllowedBaseUrl(baseUrl, allowInternalHttp)) {
      logger.error(
        'Open WebUI connector disabled: OPENWEBUI_BASE_URL must use https (or localhost http unless OPENWEBUI_ALLOW_INTERNAL_HTTP=true)',
      );
      enabled = false;
    } else if (/^\s|\s$/.test(usernamePrefix)) {
      logger.error(
        'Open WebUI connector disabled: OPENWEBUI_USERNAME_PREFIX must not have leading or trailing whitespace',
      );
      enabled = false;
    }
  }

  return {
    enabled,
    issuer,
    userJwtSecret,
    userJwtHeader,
    baseUrl,
    allowInternalHttp,
    sessionIntrospectCacheMs,
    sessionIntrospectTimeoutMs,
    usernamePrefix,
    autoCreate,
  };
};

const readHeaderString = (
  headers: InboundIdentityRequest['headers'],
  lowerHeaderName: string,
): string | undefined => {
  const raw = headers[lowerHeaderName];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return value ? value : undefined;
};

const readOptionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

const sha256Hex = (value: string): string =>
  crypto.createHash('sha256').update(value).digest('hex');

const buildNamespacedUsername = (
  prefix: string,
  name: string | undefined,
  email: string | undefined,
  subject: string,
): string => {
  const shortHash = sha256Hex(subject).slice(0, 8);
  const rawBase = (name || email?.split('@')[0] || 'user')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return `${prefix}${rawBase || 'user'}_${shortHash}`;
};

/**
 * Narrowly identifies Open WebUI HS256 session JWTs (`{ id, jti, [typ: "session"] }`
 * with no `iss`) so static bearer keys, OAuth tokens, and external IdP JWTs are never
 * claimed by this strategy.
 */
const isLikelyOpenWebUISessionJwt = (token: string): boolean => {
  if (token.split('.').length !== 3) return false;
  try {
    const header = decodeProtectedHeader(token);
    if (header.alg !== 'HS256') return false;
    const payload = decodeJwt(token) as Record<string, unknown>;
    if (payload.iss !== undefined) return false;
    if (payload.typ !== undefined && payload.typ !== 'session') return false;
    return (
      typeof payload.id === 'string' &&
      payload.id.trim().length > 0 &&
      typeof payload.jti === 'string' &&
      payload.jti.trim().length > 0
    );
  } catch {
    return false;
  }
};

export interface OpenWebUIStrategyHandle {
  readonly strategy: InboundIdentityStrategy;
  dispose(): void;
}

export const createOpenWebUIInboundStrategy = (
  config: OpenWebUIConnectorConfig,
  fetchImpl: typeof fetch = fetch,
): OpenWebUIStrategyHandle => {
  const secretKey = config.userJwtSecret
    ? new TextEncoder().encode(config.userJwtSecret)
    : undefined;
  const authEndpointUrl = config.baseUrl
    ? new URL('/api/v1/auths/', config.baseUrl.endsWith('/') ? config.baseUrl : `${config.baseUrl}/`)
    : undefined;
  const lifetime = new AbortController();
  const introspectCache = new Map<string, CacheEntry>();

  const setCache = (key: string, entry: CacheEntry): void => {
    if (config.sessionIntrospectCacheMs <= 0) return;
    if (introspectCache.size >= MAX_INTROSPECT_CACHE_ENTRIES) {
      const oldestKey = introspectCache.keys().next().value;
      if (oldestKey !== undefined) {
        introspectCache.delete(oldestKey);
      }
    }
    introspectCache.set(key, entry);
  };

  const getUserJwt = (request: InboundIdentityRequest): string | undefined => {
    if (!secretKey) return undefined;
    const headerVal = readHeaderString(request.headers, config.userJwtHeader);
    if (!headerVal) return undefined;
    return parseBearerAuthorization(headerVal) ?? headerVal;
  };

  const getSessionBearer = (request: InboundIdentityRequest): string | undefined => {
    if (!authEndpointUrl) return undefined;
    const authHeader = readHeaderString(request.headers, 'authorization');
    const bearer = parseBearerAuthorization(authHeader);
    if (!bearer || !isLikelyOpenWebUISessionJwt(bearer)) return undefined;
    return bearer;
  };

  const verifyUserJwt = async (rawToken: string): Promise<InboundIdentityVerificationResult> => {
    if (!secretKey) {
      return { status: 'rejected', reason: 'user_jwt_not_configured' };
    }
    try {
      const { payload } = await jwtVerify(rawToken, secretKey, {
        algorithms: ['HS256'],
        issuer: config.issuer,
        requiredClaims: ['sub', 'exp'],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      });
      const subject = readOptionalString(payload.sub);
      if (!subject) {
        return { status: 'rejected', reason: 'missing_subject' };
      }
      const role = readOptionalString(payload.role);
      if (!role || !ALLOWED_OPENWEBUI_ROLES.has(role)) {
        return { status: 'rejected', reason: 'user_role_not_allowed' };
      }
      const email = readOptionalString(payload.email);
      const name = readOptionalString(payload.name);
      return {
        status: 'authenticated',
        identity: {
          issuer: config.issuer,
          subject,
          username: buildNamespacedUsername(config.usernamePrefix, name, email, subject),
          ...(email ? { email } : {}),
          ...(typeof payload.iat === 'number' ? { issuedAt: payload.iat } : {}),
          actor: {
            type: 'oidc_client',
            id: 'open-webui',
            issuer: config.issuer,
          },
          credentialFingerprint: sha256Hex(rawToken),
          autoCreate: config.autoCreate,
        },
      };
    } catch (error) {
      if (error instanceof joseErrors.JWTExpired) {
        return { status: 'rejected', reason: 'user_jwt_expired' };
      }
      if (error instanceof joseErrors.JWTClaimValidationFailed) {
        return { status: 'rejected', reason: 'user_jwt_claim_invalid' };
      }
      return { status: 'rejected', reason: 'user_jwt_invalid' };
    }
  };

  const verifySessionToken = async (
    sessionToken: string,
    requestSignal?: AbortSignal,
  ): Promise<InboundIdentityVerificationResult> => {
    if (!authEndpointUrl) {
      return { status: 'rejected', reason: 'session_introspection_not_configured' };
    }
    const tokenHash = sha256Hex(sessionToken);
    let issuedAt: number | undefined;
    try {
      const decoded = decodeJwt(sessionToken);
      if (typeof decoded.iat === 'number') issuedAt = decoded.iat;
      if (typeof decoded.exp === 'number' && decoded.exp * 1000 <= Date.now() - CLOCK_TOLERANCE_SECONDS * 1000) {
        introspectCache.delete(tokenHash);
        return { status: 'rejected', reason: 'session_token_expired' };
      }
    } catch {
      return { status: 'rejected', reason: 'session_token_malformed' };
    }

    const cached = introspectCache.get(tokenHash);
    let user: IntrospectedUser | undefined;
    if (cached && cached.expiresAt > Date.now()) {
      user = cached.user;
    } else {
      introspectCache.delete(tokenHash);
      const signals: AbortSignal[] = [
        lifetime.signal,
        AbortSignal.timeout(config.sessionIntrospectTimeoutMs),
      ];
      if (requestSignal) signals.push(requestSignal);
      const combinedSignal = AbortSignal.any(signals);

      try {
        const response = await fetchImpl(authEndpointUrl, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${sessionToken}`,
            accept: 'application/json',
          },
          redirect: 'error',
          signal: combinedSignal,
        });
        if (!response.ok) {
          return { status: 'rejected', reason: 'session_introspection_rejected' };
        }
        const data = (await response.json()) as Record<string, unknown>;
        const id = readOptionalString(data?.id);
        if (!id) {
          return { status: 'rejected', reason: 'session_introspection_missing_id' };
        }
        const role = readOptionalString(data.role);
        if (!role || !ALLOWED_OPENWEBUI_ROLES.has(role)) {
          return { status: 'rejected', reason: 'session_role_not_allowed' };
        }
        user = {
          id,
          email: readOptionalString(data.email),
          name: readOptionalString(data.name),
        };
        setCache(tokenHash, {
          user,
          expiresAt: Date.now() + config.sessionIntrospectCacheMs,
        });
      } catch {
        return { status: 'rejected', reason: 'session_introspection_unavailable' };
      }
    }

    return {
      status: 'authenticated',
      identity: {
        issuer: config.issuer,
        subject: user.id,
        username: buildNamespacedUsername(config.usernamePrefix, user.name, user.email, user.id),
        ...(user.email ? { email: user.email } : {}),
        ...(issuedAt !== undefined ? { issuedAt } : {}),
        actor: {
          type: 'oidc_client',
          id: 'open-webui',
          issuer: config.issuer,
        },
        credentialFingerprint: tokenHash,
        autoCreate: config.autoCreate,
      },
    };
  };

  const strategy: InboundIdentityStrategy = {
    id: OPEN_WEBUI_STRATEGY_ID,
    supportedSurfaces: ['mcp'],
    matches: (request) => Boolean(getUserJwt(request) || getSessionBearer(request)),
    verify: async (request) => {
      const userJwt = getUserJwt(request);
      if (userJwt) {
        return verifyUserJwt(userJwt);
      }
      const sessionToken = getSessionBearer(request);
      if (sessionToken) {
        return verifySessionToken(sessionToken, request.signal);
      }
      return { status: 'rejected', reason: 'missing_openwebui_credential' };
    },
  };

  return {
    strategy,
    dispose: () => {
      lifetime.abort();
      introspectCache.clear();
    },
  };
};
