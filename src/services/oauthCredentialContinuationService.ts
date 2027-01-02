import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { getServerDao, getSystemConfigDao } from '../dao/index.js';
import { getAppDataSource } from '../db/connection.js';
import type { OAuthState } from '../db/entities/OAuthState.js';
import { JWT_SECRET } from '../config/jwt.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import { findRouteGroup, isGroupRouteEnabled } from '../utils/routeGroup.js';
import { normalizeBasePath } from '../utils/basePath.js';
import { parseResourceTarget } from '../utils/oauthConsentResource.js';
import {
  CredentialBindingError,
  hasCredentialTemplate,
  validateCredentialTemplate,
} from '../utils/credentialTemplate.js';
import { authorizationService } from './authorizationService.js';
import { getCredentialBindingStatus } from './credentialBindingService.js';
import { logger } from '../utils/logger.js';
import type {
  CredentialSlot,
  IGroup,
  IUser,
  PendingOAuthCredentialContinuation,
} from '../types/index.js';
import type { ServerConfigWithName } from '../dao/ServerDao.js';

export const OAUTH_CREDENTIAL_CONTINUATION_TTL_MS = 10 * 60 * 1000;
const OAUTH_CREDENTIAL_CONTINUATION_AUDIENCE = 'mcphub-oauth-credential-continuation';
const CREDENTIAL_COOKIE_PREFIX = 'mcphub_cred';
const CREDENTIAL_COOKIE_NAME_PATTERN = /^mcphub_cred(?:_[0-9a-f]{16})?$/;
const CONSUMED_STATE_KIND = 'oauth_credential_continuation';

export interface OAuthCredentialTarget {
  kind: 'server' | 'group';
  name: string;
  servers: ServerConfigWithName[];
}

export interface OAuthCredentialMissingServer {
  server: ServerConfigWithName;
  slots: CredentialSlot[];
  partiallyConfigured: boolean;
}

export interface OAuthCredentialMissingTarget {
  kind: 'server' | 'group';
  name: string;
  servers: OAuthCredentialMissingServer[];
}

const continuationKey = (): Buffer =>
  createHmac('sha256', JWT_SECRET).update('mcphub:oauth-credential-continuation').digest();

export const hashCredentialBrowserNonce = (nonce: string): string =>
  createHash('sha256').update(nonce).digest('hex');

export const createCredentialBrowserNonce = (): {
  cookieId: string;
  nonce: string;
  hash: string;
} => {
  const cookieId = randomBytes(8).toString('hex');
  const nonce = randomBytes(32).toString('base64url');
  return { cookieId, nonce, hash: hashCredentialBrowserNonce(nonce) };
};

export const getCredentialContinuationCookieName = (cookieId?: string): string =>
  cookieId ? `${CREDENTIAL_COOKIE_PREFIX}_${cookieId}` : CREDENTIAL_COOKIE_PREFIX;

const getCredentialCookiePath = (): string => `${normalizeBasePath(process.env.BASE_PATH)}/oauth`;

const isSecureCookieRequest = (req: Request): boolean =>
  req.secure === true || req.protocol === 'https';

const readCookies = (req: Request): Map<string, string> => {
  const cookies = new Map<string, string>();
  const raw = req.headers?.cookie;
  if (typeof raw !== 'string' || !raw) return cookies;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!CREDENTIAL_COOKIE_NAME_PATTERN.test(name)) continue;
    const value = part.slice(eq + 1).trim();
    if (!value) continue;
    try {
      cookies.set(name, decodeURIComponent(value));
    } catch {
      cookies.set(name, value);
    }
  }
  return cookies;
};

export const setCredentialBrowserNonceCookie = (
  req: Request,
  res: Response,
  cookieId: string,
  nonce: string,
  maxAgeMs: number = OAUTH_CREDENTIAL_CONTINUATION_TTL_MS,
): void => {
  const cookie = [
    `${getCredentialContinuationCookieName(cookieId)}=${encodeURIComponent(nonce)}`,
    `Path=${getCredentialCookiePath()}`,
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(isSecureCookieRequest(req) ? ['Secure'] : []),
  ].join('; ');
  if (typeof res.append === 'function') {
    res.append('Set-Cookie', cookie);
    return;
  }
  const existing = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : undefined;
  if (Array.isArray(existing)) res.setHeader('Set-Cookie', [...existing, cookie]);
  else if (typeof existing === 'string') res.setHeader('Set-Cookie', [existing, cookie]);
  else res.setHeader('Set-Cookie', cookie);
};

export const clearCredentialBrowserNonceCookie = (
  req: Request,
  res: Response,
  cookieId: string,
): void => {
  const name = getCredentialContinuationCookieName(cookieId);
  if (!CREDENTIAL_COOKIE_NAME_PATTERN.test(name)) return;
  const cookie = [
    `${name}=`,
    `Path=${getCredentialCookiePath()}`,
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
    'SameSite=Lax',
    ...(isSecureCookieRequest(req) ? ['Secure'] : []),
  ].join('; ');
  if (typeof res.append === 'function') {
    res.append('Set-Cookie', cookie);
    return;
  }
  const existing = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : undefined;
  if (Array.isArray(existing)) res.setHeader('Set-Cookie', [...existing, cookie]);
  else if (typeof existing === 'string') res.setHeader('Set-Cookie', [existing, cookie]);
  else res.setHeader('Set-Cookie', cookie);
};

export const verifyCredentialBrowserNonce = (
  req: Request,
  continuation: Pick<PendingOAuthCredentialContinuation, 'cookieId' | 'browserNonceHash'>,
): boolean => {
  const value = readCookies(req).get(getCredentialContinuationCookieName(continuation.cookieId));
  if (!value) return false;
  const actual = Buffer.from(hashCredentialBrowserNonce(value), 'hex');
  const expected = Buffer.from(continuation.browserNonceHash, 'hex');
  return actual.length === expected.length && actual.equals(expected);
};

export const buildCredentialTemplateFingerprint = (config: ServerConfigWithName): string => {
  const slots = validateCredentialTemplate(config) ?? [];
  return createHash('sha256').update(JSON.stringify(slots)).digest('hex');
};

export const signOAuthCredentialContinuation = (
  payload: PendingOAuthCredentialContinuation,
): string =>
  jwt.sign(payload, continuationKey(), {
    algorithm: 'HS256',
    audience: OAUTH_CREDENTIAL_CONTINUATION_AUDIENCE,
    expiresIn: Math.floor(OAUTH_CREDENTIAL_CONTINUATION_TTL_MS / 1000),
  });

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isOptionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === 'string';

export const verifyOAuthCredentialContinuation = (
  token: unknown,
): PendingOAuthCredentialContinuation | null => {
  if (!isNonEmptyString(token)) return null;
  let decoded: unknown;
  try {
    decoded = jwt.verify(token, continuationKey(), {
      algorithms: ['HS256'],
      audience: OAUTH_CREDENTIAL_CONTINUATION_AUDIENCE,
    });
  } catch {
    return null;
  }
  if (!decoded || typeof decoded !== 'object') return null;
  const value = decoded as Record<string, unknown>;
  if (
    !isNonEmptyString(value.jti) ||
    !isNonEmptyString(value.clientId) ||
    !isNonEmptyString(value.redirectUri) ||
    value.responseType !== 'code' ||
    !isNonEmptyString(value.resource) ||
    !isNonEmptyString(value.username) ||
    !isNonEmptyString(value.sessionVersion) ||
    !isNonEmptyString(value.cookieId) ||
    !/^[0-9a-f]{16}$/.test(value.cookieId) ||
    !isNonEmptyString(value.csrfToken) ||
    !isNonEmptyString(value.browserNonceHash) ||
    !/^[0-9a-f]{64}$/.test(value.browserNonceHash) ||
    (value.targetKind !== 'server' && value.targetKind !== 'group') ||
    !isNonEmptyString(value.targetName) ||
    !isOptionalString(value.scope) ||
    !isOptionalString(value.state) ||
    !isOptionalString(value.codeChallenge) ||
    !isOptionalString(value.codeChallengeMethod) ||
    !isOptionalString(value.suspendedAt) ||
    !isOptionalString(value.approvalId) ||
    typeof value.expiresAt !== 'number' ||
    value.expiresAt <= Date.now() ||
    !Array.isArray(value.servers) ||
    value.servers.length === 0 ||
    value.servers.some(
      (entry) =>
        !entry ||
        typeof entry !== 'object' ||
        !isNonEmptyString((entry as Record<string, unknown>).name) ||
        !isNonEmptyString((entry as Record<string, unknown>).templateFingerprint),
    )
  ) {
    return null;
  }
  if (
    value.approvalContext !== undefined &&
    (!value.approvalContext ||
      typeof value.approvalContext !== 'object' ||
      !isNonEmptyString((value.approvalContext as Record<string, unknown>).redirectUri) ||
      typeof (value.approvalContext as Record<string, unknown>).resource !== 'string')
  ) {
    return null;
  }
  return value as unknown as PendingOAuthCredentialContinuation;
};

const consumedContinuations = new Map<string, number>();

const pruneConsumedContinuations = (): void => {
  const now = Date.now();
  for (const [jti, expiresAt] of consumedContinuations) {
    if (expiresAt <= now) consumedContinuations.delete(jti);
  }
};

/**
 * Accept a credential continuation at most once. Replicas share the spent
 * record through oauth_state so a one-time token cannot be redeemed twice.
 */
export const consumeOAuthCredentialContinuation = async (
  continuation: Pick<PendingOAuthCredentialContinuation, 'jti' | 'expiresAt'>,
): Promise<boolean> => {
  const expiresAt = Math.max(continuation.expiresAt, Date.now() + 1000);
  if (isReplicaMode()) {
    const states = getAppDataSource().getRepository<OAuthState>('oauth_state');
    const tokenHash = createHash('sha256')
      .update(`oauth-credential-continuation:${continuation.jti}`)
      .digest('hex');
    try {
      await states.insert({
        tokenHash,
        kind: 'oauth_credential_continuation',
        clientId: 'mcphub-oauth-credential-continuation',
        payload: {},
        expiresAt: new Date(expiresAt),
      });
      return true;
    } catch {
      return false;
    }
  }
  pruneConsumedContinuations();
  if (consumedContinuations.has(continuation.jti)) return false;
  consumedContinuations.set(continuation.jti, expiresAt);
  return true;
};

export const resetOAuthCredentialContinuationsForTests = (): void => {
  consumedContinuations.clear();
};

/**
 * Resolve an explicit single-server or group resource to the servers that are
 * enabled, require personal credentials and that `user` may use on that route.
 * Aggregate `/mcp`, global `$smart`, admin and unknown resources return null.
 */
export const resolveOAuthCredentialTarget = async (
  rawResource: string | undefined,
  user: IUser,
): Promise<OAuthCredentialTarget | null> => {
  if (!rawResource || !user?.username) return null;
  try {
    const systemConfig = await getSystemConfigDao().get();
    const parsed = parseResourceTarget(rawResource, systemConfig);
    let targetKind: 'server' | 'group';
    let targetName: string;
    let groupRouteKind: 'mcp_group' | 'mcp_smart' = 'mcp_group';
    let routeKey: string;

    if (parsed.user && parsed.user !== user.username) return null;
    if (parsed.kind === 'smart') {
      if (!parsed.smartGroup) return null;
      routeKey = parsed.smartGroup;
      groupRouteKind = 'mcp_smart';
    } else if (parsed.kind === 'target' && parsed.name) {
      routeKey = parsed.name;
    } else {
      return null;
    }

    // Resolve group routes the same way runtime routing does: group UUIDs are
    // valid route keys, and group name routes honor enableGroupNameRoute and
    // group/server name-conflict policy.
    const routeGroup = await findRouteGroup(routeKey);
    if (routeGroup) {
      if (
        !canAccessGroupRoute(routeGroup as IGroup, user) ||
        !(await isGroupRouteEnabled(routeGroup, routeKey, systemConfig?.routing))
      ) {
        return null;
      }
      targetKind = 'group';
      targetName = routeGroup.name;
    } else {
      if (parsed.kind === 'smart') return null;
      const server = await getServerDao().findById(routeKey);
      if (!server) return null;
      targetKind = 'server';
      targetName = server.name;
    }

    if (targetKind === 'server') {
      const server = await getServerDao().findById(targetName);
      if (
        !server ||
        server.enabled === false ||
        !hasCredentialTemplate(server) ||
        !(await authorizationService.canAsync('server.discover', server, user, {
          routeKind: 'mcp_server',
        }))
      ) {
        return null;
      }
      return { kind: 'server', name: targetName, servers: [server] };
    }

    const group = routeGroup!;
    const entryNames = (group.servers ?? []).map((entry) =>
      typeof entry === 'string' ? entry : entry?.name,
    );
    const uniqueNames = [
      ...new Set(
        entryNames.filter(
          (name): name is string => typeof name === 'string' && name.trim().length > 0,
        ),
      ),
    ];
    const servers: ServerConfigWithName[] = [];
    for (const name of uniqueNames) {
      const server = await getServerDao().findById(name);
      if (
        !server ||
        server.enabled === false ||
        !hasCredentialTemplate(server) ||
        !(await authorizationService.canAsync('server.discover', server, user, {
          routeKind: groupRouteKind,
          routeGroupId: group.id,
        }))
      ) {
        continue;
      }
      servers.push(server);
    }
    return servers.length > 0 ? { kind: 'group', name: group.name, servers } : null;
  } catch (error) {
    logger.warn('Failed to resolve OAuth credential target:', error);
    return null;
  }
};

export const findMissingOAuthCredentialServers = async (
  target: OAuthCredentialTarget,
  username: string,
): Promise<OAuthCredentialMissingTarget | null> => {
  const missing: OAuthCredentialMissingServer[] = [];
  for (const server of target.servers) {
    let slots: CredentialSlot[];
    try {
      slots = validateCredentialTemplate(server) ?? [];
      if (slots.length === 0) continue;
      const status = await getCredentialBindingStatus(server.name, username, server, false);
      if (!status.configured) {
        missing.push({
          server,
          slots,
          partiallyConfigured: status.configuredSlots.length > 0,
        });
      }
    } catch (error) {
      logger.warn('Failed to inspect personal credential binding for OAuth sign-in:', {
        serverName: server.name,
        error: error instanceof CredentialBindingError ? error.message : String(error),
      });
    }
  }
  return missing.length > 0 ? { kind: target.kind, name: target.name, servers: missing } : null;
};
