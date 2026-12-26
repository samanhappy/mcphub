import { isApprovalGrantValid } from '../services/oauthApprovalService.js';
import { resolveUserSession } from '../utils/userSession.js';
import crypto from 'crypto';
import {
  getOAuthApprovalDao,
  getOAuthClientDao,
  getOAuthTokenDao,
  getSystemConfigDao,
} from '../dao/index.js';
import { IOAuthClient, IOAuthAuthorizationCode, IOAuthToken } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { LessThanOrEqual, MoreThan } from 'typeorm';
import { getAppDataSource } from '../db/connection.js';
import { runAfterTransactionCommit } from '../db/transactionContext.js';
import { OAuthState } from '../db/entities/OAuthState.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import {
  oauthAccessTokenMatches,
  oauthRefreshTokenMatches,
} from '../utils/oauthCredentialHash.js';

const stateRepository = () => getAppDataSource().getRepository<OAuthState>('oauth_state');
const tokenHash = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

/**
 * Default grace window (30 seconds) during which a concurrent refresh presenting
 * a just-rotated refresh token is rejected cleanly without revoking the grant
 * family, provided the family still holds a live refresh token.
 */
export const DEFAULT_REFRESH_TOKEN_REUSE_GRACE_MS = 30 * 1000;
let refreshTokenReuseGraceMs = DEFAULT_REFRESH_TOKEN_REUSE_GRACE_MS;

export const getRefreshTokenReuseGraceMs = (): number => refreshTokenReuseGraceMs;

export const setRefreshTokenReuseGraceMsForTests = (ms: number): void => {
  refreshTokenReuseGraceMs = ms;
};

// Track families compromised by concurrent replay so an in-flight saveToken()
// cannot resurrect access after replay detection. Entries expire automatically.
const COMPROMISED_FAMILY_TTL_MS = 10 * 60 * 1000;
const compromisedFamilies = new Map<string, number>();
const compromisedFamilyStateKey = (familyId: string): string =>
  tokenHash(`compromised-family:${familyId}`);

export const markTokenFamilyCompromised = async (
  familyId: string,
  clientId: string = 'oauth',
): Promise<void> => {
  const expiresAtMs = Date.now() + COMPROMISED_FAMILY_TTL_MS;
  compromisedFamilies.set(familyId, expiresAtMs);
  if (isReplicaMode()) {
    await stateRepository().manager.query(
      `
      INSERT INTO "oauth_state" ("token_hash", "kind", "client_id", "payload", "expires_at")
      VALUES ($1, 'compromised_family', $2, '{}'::jsonb, $3)
      ON CONFLICT ("token_hash") DO UPDATE
        SET "expires_at" = EXCLUDED."expires_at"
      `,
      [compromisedFamilyStateKey(familyId), clientId, new Date(expiresAtMs)],
    );
  }
};

export const isTokenFamilyCompromised = async (familyId?: string): Promise<boolean> => {
  if (!familyId) return false;
  const expiresAt = compromisedFamilies.get(familyId);
  if (expiresAt) {
    if (expiresAt > Date.now()) {
      return true;
    }
    compromisedFamilies.delete(familyId);
  }
  if (isReplicaMode()) {
    const row = await stateRepository().findOneBy({
      tokenHash: compromisedFamilyStateKey(familyId),
      kind: 'compromised_family',
      expiresAt: MoreThan(new Date()),
    });
    return Boolean(row);
  }
  return false;
};

export const clearCompromisedFamiliesForTests = (): void => {
  compromisedFamilies.clear();
};

// In-memory storage for authorization codes (short-lived, no persistence needed)
const authorizationCodes = new Map<string, IOAuthAuthorizationCode>();

// In-memory registration access tokens (RFC 7591 §3.2). Expiry is enforced
// lazily on verification; cleanupExpired() sweeps entries that are never used
// again so expired tokens do not accumulate for the lifetime of the process.
const registrationTokens = new Map<string, { clientId: string; expiresAt: Date }>();

const REGISTRATION_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Default idle TTL for dynamically-registered clients (see oauthServerDefaults).
const DEFAULT_DYNAMIC_CLIENT_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

/**
 * Get all OAuth clients from configuration
 */
export const getOAuthClients = async (): Promise<IOAuthClient[]> => {
  const clientDao = getOAuthClientDao();
  return clientDao.findAll();
};

/**
 * Find OAuth client by client ID
 */
export const findOAuthClientById = async (clientId: string): Promise<IOAuthClient | undefined> => {
  const clientDao = getOAuthClientDao();
  const client = await clientDao.findByClientId(clientId);
  return client || undefined;
};

/**
 * Create a new OAuth client
 */
export const createOAuthClient = async (client: IOAuthClient): Promise<IOAuthClient> => {
  const clientDao = getOAuthClientDao();

  // Check if client already exists
  const existing = await clientDao.findByClientId(client.clientId);
  if (existing) {
    throw new Error(`OAuth client with ID ${client.clientId} already exists`);
  }

  return clientDao.create(client);
};

/**
 * Update an existing OAuth client
 */
export const updateOAuthClient = async (
  clientId: string,
  updates: Partial<IOAuthClient>,
): Promise<IOAuthClient | null> => {
  const clientDao = getOAuthClientDao();
  return clientDao.update(clientId, updates);
};

/**
 * Delete an OAuth client
 */
export const deleteOAuthClient = async (clientId: string): Promise<boolean> => {
  const clientDao = getOAuthClientDao();
  await getOAuthApprovalDao().deleteByClientId(clientId);
  return clientDao.delete(clientId);
};

/**
 * Generate a registration access token for a dynamically-registered client
 * (RFC 7591 §3.2). The token is stored in memory and expires after `ttlMs`.
 */
export const createRegistrationToken = async (
  clientId: string,
  ttlMs: number = REGISTRATION_TOKEN_TTL_MS,
): Promise<string> => {
  const token = crypto.randomBytes(32).toString('hex');
  if (isReplicaMode()) {
    await stateRepository().insert({
      tokenHash: tokenHash(token), kind: 'registration', clientId, payload: {},
      expiresAt: new Date(Date.now() + ttlMs),
    });
    return token;
  }
  registrationTokens.set(token, {
    clientId,
    expiresAt: new Date(Date.now() + ttlMs),
  });
  return token;
};

/**
 * Verify a registration access token. Returns the client ID it was issued to,
 * or null if the token is unknown or expired (expired tokens are removed).
 */
export const verifyRegistrationToken = async (token: string): Promise<string | null> => {
  if (isReplicaMode()) {
    const row = await stateRepository().findOneBy({
      tokenHash: tokenHash(token), kind: 'registration', expiresAt: MoreThan(new Date()),
    });
    return row?.clientId ?? null;
  }
  const data = registrationTokens.get(token);
  if (!data) {
    return null;
  }

  if (new Date() > data.expiresAt) {
    registrationTokens.delete(token);
    return null;
  }

  return data.clientId;
};

/**
 * Delete a registration access token (e.g. when the client registration is deleted)
 */
export const deleteRegistrationToken = async (token: string): Promise<void> => {
  if (isReplicaMode()) {
    await stateRepository().delete({ tokenHash: tokenHash(token), kind: 'registration' });
    return;
  }
  registrationTokens.delete(token);
};

/**
 * Number of registration access tokens currently held in memory (for diagnostics/tests)
 */
export const countRegistrationTokens = (): number => registrationTokens.size;

/**
 * Generate a secure random token
 */
const generateToken = (length: number = 32): string => {
  return crypto.randomBytes(length).toString('hex');
};

/**
 * Save authorization code
 */
export const saveAuthorizationCode = async (
  code: Omit<IOAuthAuthorizationCode, 'code' | 'expiresAt'>,
  expiresIn: number = 300,
): Promise<string> => {
  const authCode = generateToken();
  const expiresAt = new Date(Date.now() + expiresIn * 1000);
  const familyId = code.familyId ?? crypto.randomUUID();
  const codeWithFamily = { ...code, familyId };
  if (isReplicaMode()) {
    await stateRepository().insert({
      tokenHash: tokenHash(authCode),
      kind: 'authorization_code',
      clientId: code.clientId,
      username: code.username,
      payload: codeWithFamily,
      expiresAt,
    });
    return authCode;
  }

  authorizationCodes.set(tokenHash(authCode), {
    code: authCode,
    expiresAt,
    ...codeWithFamily,
  });

  return authCode;
};

const handleAuthorizationCodeReplay = async (
  familyId: string | undefined,
  clientId: string,
  username: string,
): Promise<void> => {
  logger.warn(
    `OAuth authorization code replay detected for client ${clientId} (user ${username}); revoking token family ${familyId ?? 'unknown'}`,
  );
  if (familyId) {
    await markTokenFamilyCompromised(familyId, clientId);
    await revokeTokenFamily(familyId);
  }
};

/**
 * Get authorization code.
 * If the code was already consumed, triggers RFC 6749 §4.1.2 replay revocation
 * for its grant family and returns undefined.
 */
export const getAuthorizationCode = async (
  code: string,
): Promise<IOAuthAuthorizationCode | undefined> => {
  const now = new Date();
  const hash = tokenHash(code);
  if (isReplicaMode()) {
    const row = await stateRepository().findOneBy({
      tokenHash: hash,
      kind: 'authorization_code',
      expiresAt: MoreThan(now),
    });
    if (!row) return undefined;
    const payload = row.payload as Record<string, unknown>;
    if (payload.usedAt) {
      await handleAuthorizationCodeReplay(
        typeof payload.familyId === 'string' ? payload.familyId : undefined,
        row.clientId,
        row.username ?? '',
      );
      return undefined;
    }
    return {
      ...payload,
      code,
      expiresAt: row.expiresAt,
    } as IOAuthAuthorizationCode;
  }
  const authCode = authorizationCodes.get(hash);
  if (!authCode) {
    return undefined;
  }

  // Check if expired
  if (authCode.expiresAt < now) {
    authorizationCodes.delete(hash);
    return undefined;
  }

  // Already consumed: replay detected (RFC 6749 §4.1.2)
  if (authCode.usedAt) {
    authCode.compromised = true;
    await handleAuthorizationCodeReplay(authCode.familyId, authCode.clientId, authCode.username);
    return undefined;
  }

  return authCode;
};

/**
 * Atomically consume an authorization code so it can be redeemed at most once.
 * Consumed codes are retained until expiry so any replay revokes the issued
 * token family (RFC 6749 §4.1.2).
 */
export const revokeAuthorizationCode = async (code: string): Promise<boolean> => {
  const now = new Date();
  const hash = tokenHash(code);
  if (isReplicaMode()) {
    // TypeORM's Postgres driver returns `[rows, rowCount]` for UPDATE ... RETURNING.
    const rawResult = (await stateRepository().manager.query(
      `
      UPDATE "oauth_state"
      SET "payload" = jsonb_set("payload", '{usedAt}', to_jsonb($1::text), true)
      WHERE "token_hash" = $2
        AND "kind" = 'authorization_code'
        AND "expires_at" > $3
        AND ("payload"->>'usedAt') IS NULL
      RETURNING "payload"
      `,
      [now.toISOString(), hash, now],
    )) as unknown;
    const rows = (
      Array.isArray(rawResult) && Array.isArray(rawResult[0])
        ? rawResult[0]
        : Array.isArray(rawResult)
          ? rawResult
          : []
    ) as Array<{ payload: Record<string, unknown> }>;

    if (rows.length === 1) {
      return true;
    }

    // Check whether the code existed and was already consumed (replay!)
    const existing = await stateRepository().findOneBy({
      tokenHash: hash,
      kind: 'authorization_code',
      expiresAt: MoreThan(now),
    });
    if (existing && (existing.payload as Record<string, unknown>).usedAt) {
      const payload = existing.payload as Record<string, unknown>;
      await handleAuthorizationCodeReplay(
        typeof payload.familyId === 'string' ? payload.familyId : undefined,
        existing.clientId,
        existing.username ?? '',
      );
    }
    return false;
  }

  const authCode = authorizationCodes.get(hash);
  if (!authCode || authCode.expiresAt < now) {
    if (authCode) authorizationCodes.delete(hash);
    return false;
  }

  if (authCode.usedAt) {
    authCode.compromised = true;
    await handleAuthorizationCodeReplay(authCode.familyId, authCode.clientId, authCode.username);
    return false;
  }

  // Synchronous state mutation before any await prevents same-process races.
  authCode.usedAt = now;
  return true;
};

/**
 * Save access token and optionally refresh token
 */
export const saveToken = async (
  tokenData: Omit<IOAuthToken, 'accessToken' | 'accessTokenHash' | 'accessTokenExpiresAt'>,
  accessTokenLifetime: number = 3600,
  refreshTokenLifetime?: number,
): Promise<IOAuthToken & { accessToken: string }> => {
  const accessToken = generateToken();
  const accessTokenExpiresAt = new Date(Date.now() + accessTokenLifetime * 1000);

  let refreshToken: string | undefined;
  let refreshTokenExpiresAt: Date | undefined;

  if (refreshTokenLifetime) {
    refreshToken = generateToken();
    refreshTokenExpiresAt = new Date(Date.now() + refreshTokenLifetime * 1000);
  }

  const familyId = tokenData.familyId ?? crypto.randomUUID();
  const token: IOAuthToken & { accessToken: string } = {
    accessToken,
    accessTokenExpiresAt,
    refreshToken,
    refreshTokenExpiresAt,
    ...tokenData,
    familyId,
  };

  await getOAuthTokenDao().create(token);

  return token;
};

/**
 * Get live token by access token or refresh token.
 * Rotated-out refresh tokens are not returned as live tokens.
 */
export const getToken = async (token: string): Promise<IOAuthToken | undefined> => {
  // Read through the DAO so revocation on another instance takes effect immediately.
  const tokenDao = getOAuthTokenDao();
  const byAccess = await tokenDao.findByAccessToken(token);
  const tokenData = byAccess || (await tokenDao.findByRefreshToken(token));

  if (!tokenData) {
    return undefined;
  }

  // Check if access token is expired
  if (oauthAccessTokenMatches(tokenData, token) && tokenData.accessTokenExpiresAt < new Date()) {
    return undefined;
  }

  // Check if refresh token is rotated or expired
  if (oauthRefreshTokenMatches(tokenData, token)) {
    if (tokenData.rotatedAt) {
      return undefined;
    }
    if (tokenData.refreshTokenExpiresAt && tokenData.refreshTokenExpiresAt < new Date()) {
      return undefined;
    }
  }

  return (await resolveUserSession(tokenData)) &&
    (await isApprovalGrantValid(tokenData, tokenData.clientId, tokenData.resource))
    ? tokenData
    : undefined;
};

/**
 * Look up the raw stored refresh token record (including rotated-out tokens so
 * reuse detection can inspect `rotatedAt` and `familyId`).
 */
export const getRefreshTokenRecord = async (
  refreshToken: string,
): Promise<IOAuthToken | undefined> => {
  const tokenData = await getOAuthTokenDao().findByRefreshToken(refreshToken);
  return tokenData ?? undefined;
};

/**
 * Revoke every token belonging to a grant family.
 */
export const revokeTokenFamily = async (familyId: string): Promise<number> => {
  const tokenDao = getOAuthTokenDao();
  if (typeof tokenDao.revokeFamily === 'function') {
    return await tokenDao.revokeFamily(familyId);
  }
  return 0;
};

// Short window (2s) during which a winning concurrent refresh may still be
// between consumeRefreshToken() and saveToken() before its successor row exists.
const IN_FLIGHT_ROTATION_WINDOW_MS = 2 * 1000;

/**
 * Handle a presentation of an already-rotated refresh token (RFC 9700 §4.14).
 *
 * Within the configured grace window (default 30s) while the family still holds
 * a live refresh token (or while the winning concurrent refresh is still
 * completing its successor insert), reject cleanly without revoking the grant
 * so concurrent refreshes from one client do not log it out. Outside the grace
 * window (or if no live refresh token remains), revoke the entire grant family.
 */
export const handleRefreshTokenReuse = async (
  tokenData: Pick<IOAuthToken, 'familyId' | 'rotatedAt' | 'clientId' | 'username'>,
  presentedRefreshToken?: string,
  now: Date = new Date(),
): Promise<'grace' | 'revoked'> => {
  const tokenDao = getOAuthTokenDao();
  const graceMs = getRefreshTokenReuseGraceMs();
  const elapsedMs = tokenData.rotatedAt ? now.getTime() - tokenData.rotatedAt.getTime() : Infinity;
  const withinGrace = graceMs > 0 && elapsedMs <= graceMs;
  const inFlight =
    withinGrace &&
    Boolean(tokenData.familyId) &&
    elapsedMs <= Math.min(graceMs, IN_FLIGHT_ROTATION_WINDOW_MS);
  const hasLiveSuccessor =
    withinGrace &&
    (inFlight ||
      (Boolean(tokenData.familyId) &&
        typeof tokenDao.hasActiveRefreshTokenInFamily === 'function' &&
        (await tokenDao.hasActiveRefreshTokenInFamily(tokenData.familyId!, now))));

  if (withinGrace && hasLiveSuccessor) {
    logger.warn(
      `Concurrent OAuth refresh within ${Math.round(graceMs / 1000)}s grace window for client ${tokenData.clientId} (user ${tokenData.username}); rejecting without revoking family ${tokenData.familyId}`,
    );
    return 'grace';
  }

  logger.warn(
    `OAuth refresh token reuse detected for client ${tokenData.clientId} (user ${tokenData.username}); revoking token family ${tokenData.familyId ?? 'legacy'}`,
  );
  if (tokenData.familyId) {
    await markTokenFamilyCompromised(tokenData.familyId, tokenData.clientId);
    await revokeTokenFamily(tokenData.familyId);
  } else if (presentedRefreshToken) {
    await tokenDao.revokeToken(presentedRefreshToken);
  }
  return 'revoked';
};

/**
 * Atomically rotate out a live refresh token during a refresh_token grant.
 * Returns true if this request won the rotation and may mint a successor;
 * returns false if the token was already rotated (applying grace-window vs
 * family revocation) or is invalid/expired.
 */
export const rotateRefreshToken = async (
  refreshToken: string,
  familyId?: string,
  meta?: { clientId?: string; username?: string },
): Promise<boolean> => {
  const tokenDao = getOAuthTokenDao();
  if (typeof tokenDao.consumeRefreshToken !== 'function') {
    await tokenDao.revokeToken(refreshToken);
    return true;
  }

  const now = new Date();
  const result = await tokenDao.consumeRefreshToken(
    refreshToken,
    now,
    familyId ?? crypto.randomUUID(),
  );
  if (result.consumed) {
    return true;
  }

  if (result.rotatedAt) {
    await handleRefreshTokenReuse(
      {
        familyId: result.familyId ?? familyId,
        rotatedAt: result.rotatedAt,
        clientId: meta?.clientId ?? 'unknown',
        username: meta?.username ?? 'unknown',
      },
      refreshToken,
      now,
    );
  }
  return false;
};

/**
 * Revoke token (both access and refresh tokens)
 */
export const revokeToken = async (token: string): Promise<void> => {
  await getOAuthTokenDao().revokeToken(token);
};

export const revokeUserAuthorizationCodes = async (username: string): Promise<void> => {
  if (isReplicaMode()) await stateRepository().delete({ username, kind: 'authorization_code' });
  await runAfterTransactionCommit(() => {
    for (const [code, authorization] of authorizationCodes) {
      if (authorization.username === username) authorizationCodes.delete(code);
    }
  });
};

/** Revoke the user's persisted tokens and pending authorization state. */
export const revokeUserTokens = async (username: string): Promise<void> => {
  if (isReplicaMode()) await stateRepository().delete({ username });
  await revokeUserAuthorizationCodes(username);
  await getOAuthTokenDao().revokeUserTokens(username);
};

/**
 * Clean up expired codes and tokens (should be called periodically)
 */
export const cleanupExpired = async (): Promise<void> => {
  const now = new Date();
  if (isReplicaMode()) await stateRepository().delete({ expiresAt: LessThanOrEqual(now) });

  // Clean up expired authorization codes
  for (const [code, authCode] of authorizationCodes.entries()) {
    if (authCode.expiresAt < now) {
      authorizationCodes.delete(code);
    }
  }

  // Sweep expired compromised family markers
  const nowMs = now.getTime();
  for (const [familyId, expiresAtMs] of compromisedFamilies.entries()) {
    if (expiresAtMs <= nowMs) {
      compromisedFamilies.delete(familyId);
    }
  }

  // Clean up expired tokens from DAO
  try {
    const tokenDao = getOAuthTokenDao();
    await tokenDao.cleanupExpired();
  } catch (error) {
    logger.error('Failed to cleanup persisted OAuth tokens:', error);
  }

  // Sweep expired registration access tokens that were never verified again
  for (const [token, data] of registrationTokens.entries()) {
    if (data.expiresAt < now) {
      registrationTokens.delete(token);
    }
  }

  await cleanupIdleDynamicClients(now);
};

/**
 * Reap dynamically-registered OAuth clients that are idle: older than the
 * configured `oauthServer.dynamicRegistration.clientTtl` with no live token and
 * no in-progress authorization flow. Reclaimed clients must register again.
 * Legacy records without `clientIdIssuedAt` are never treated as expired.
 * A `clientTtl` of 0 disables cleanup entirely.
 */
const cleanupIdleDynamicClients = async (now: Date): Promise<void> => {
  try {
    // Client IDs that are still in use: they have a live token or an unexpired
    // authorization code (an in-progress authorization flow).
    const liveClientIds = new Set<string>();
    if (isReplicaMode()) {
      const pending = await stateRepository().findBy({ kind: 'authorization_code', expiresAt: MoreThan(now) });
      for (const state of pending) liveClientIds.add(state.clientId);
    }

    for (const [, authCode] of authorizationCodes.entries()) {
      liveClientIds.add(authCode.clientId);
    }
    const persistedTokens = await getOAuthTokenDao().findAll();
    for (const token of persistedTokens) {
      liveClientIds.add(token.clientId);
    }

    // Read the configured idle-client TTL. 0 disables cleanup entirely.
    const systemConfig = await getSystemConfigDao().get();
    const clientTtl = systemConfig?.oauthServer?.dynamicRegistration?.clientTtl;
    if (clientTtl !== undefined && clientTtl <= 0) {
      return;
    }
    const ttlSeconds = clientTtl ?? DEFAULT_DYNAMIC_CLIENT_TTL_SECONDS;

    const clientDao = getOAuthClientDao();
    const dynamicClients = await clientDao.findByOwner('dynamic-registration');
    const cutoff = Math.floor(now.getTime() / 1000) - ttlSeconds;

    const stale = dynamicClients.filter(
      (client) =>
        typeof client.clientIdIssuedAt === 'number' &&
        client.clientIdIssuedAt < cutoff &&
        !liveClientIds.has(client.clientId),
    );

    for (const client of stale) {
      await deleteOAuthClient(client.clientId);
    }
    if (stale.length > 0) {
      logger.log(`Reaped ${stale.length} idle dynamically-registered OAuth client(s)`);
    }
  } catch (error) {
    logger.error('Failed to cleanup idle dynamically-registered OAuth clients:', error);
  }
};

// Run cleanup every 5 minutes in production
let cleanupIntervalId: NodeJS.Timeout | null = null;
if (process.env.NODE_ENV !== 'test') {
  cleanupIntervalId = setInterval(
    () => {
      cleanupExpired().catch(logger.error);
    },
    5 * 60 * 1000,
  );
  // Allow the interval to not keep the process alive
  cleanupIntervalId.unref();
}

/**
 * Stop the cleanup interval (for graceful shutdown)
 */
export const stopCleanup = (): void => {
  if (cleanupIntervalId) {
    clearInterval(cleanupIntervalId);
    cleanupIntervalId = null;
  }
};

/** Invalidate pending codes when an application is revoked. */
export const revokeUserClientAuthorizationCodes = async (
  username: string,
  clientId: string,
): Promise<void> => {
  if (isReplicaMode()) {
    await stateRepository().delete({ username, clientId, kind: 'authorization_code' });
    return;
  }
  for (const [value, code] of authorizationCodes) {
    if (code.username === username && code.clientId === clientId) authorizationCodes.delete(value);
  }
};
