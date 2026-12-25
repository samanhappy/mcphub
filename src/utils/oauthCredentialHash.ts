import { createHash } from 'node:crypto';
import type { IOAuthClient, IOAuthToken } from '../types/index.js';
import { safeCompare } from './safeCompare.js';

/**
 * Compute the SHA-256 hex digest of an OAuth credential (access token, refresh
 * token, or client secret). Generated credentials carry 256 bits of entropy, so
 * plain SHA-256 is sufficient for constant-time at-rest verification.
 */
export const hashOAuthCredential = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

/**
 * Return true when an OAuth client has a registered secret (either hashed at
 * rest or still in legacy plaintext prior to startup migration).
 */
export const isConfidentialOAuthClient = (
  client?: Pick<IOAuthClient, 'clientSecret' | 'clientSecretHash'> & {
    isConfidential?: boolean;
  },
): boolean => Boolean(client && (client.isConfidential || client.clientSecretHash || client.clientSecret));

/**
 * Constant-time match of a presented client secret against a stored client.
 * Legacy unmigrated clients (raw `clientSecret` still present without
 * `clientSecretHash`) continue to match until hashed in place.
 */
export const oauthClientSecretMatches = (
  client: Pick<IOAuthClient, 'clientSecret' | 'clientSecretHash'>,
  presented: string,
): boolean => {
  if (!presented) return false;
  if (client.clientSecretHash) {
    return safeCompare(client.clientSecretHash, hashOAuthCredential(presented));
  }
  return Boolean(client.clientSecret && safeCompare(client.clientSecret, presented));
};

/**
 * Constant-time match of a presented access token against a stored token.
 * Supports both hashed tokens and legacy unmigrated plaintext tokens.
 */
export const oauthAccessTokenMatches = (
  token: Pick<IOAuthToken, 'accessToken' | 'accessTokenHash'>,
  presented: string,
): boolean => {
  if (!presented) return false;
  if (token.accessTokenHash) {
    return safeCompare(token.accessTokenHash, hashOAuthCredential(presented));
  }
  return Boolean(token.accessToken && safeCompare(token.accessToken, presented));
};

/**
 * Constant-time match of a presented refresh token against a stored token.
 * Supports both hashed tokens and legacy unmigrated plaintext tokens.
 */
export const oauthRefreshTokenMatches = (
  token: Pick<IOAuthToken, 'refreshToken' | 'refreshTokenHash'>,
  presented: string,
): boolean => {
  if (!presented) return false;
  if (token.refreshTokenHash) {
    return safeCompare(token.refreshTokenHash, hashOAuthCredential(presented));
  }
  return Boolean(token.refreshToken && safeCompare(token.refreshToken, presented));
};

/**
 * Resolve the canonical SHA-256 digest for a client's secret (if any).
 */
export const resolveClientSecretHash = (
  client: Pick<IOAuthClient, 'clientSecret' | 'clientSecretHash'>,
): string | undefined => {
  if (client.clientSecret) {
    return hashOAuthCredential(client.clientSecret);
  }
  return client.clientSecretHash || undefined;
};

/**
 * Resolve the canonical SHA-256 digest for an access token (if any).
 */
export const resolveAccessTokenHash = (
  token: Pick<IOAuthToken, 'accessToken' | 'accessTokenHash'>,
): string | undefined => {
  if (token.accessToken) {
    return hashOAuthCredential(token.accessToken);
  }
  return token.accessTokenHash || undefined;
};

/**
 * Resolve the canonical SHA-256 digest for a refresh token (if any).
 */
export const resolveRefreshTokenHash = (
  token: Pick<IOAuthToken, 'refreshToken' | 'refreshTokenHash'>,
): string | undefined => {
  if (token.refreshToken) {
    return hashOAuthCredential(token.refreshToken);
  }
  return token.refreshTokenHash || undefined;
};

/**
 * Decide whether startup should automatically erase legacy plaintext OAuth
 * credentials after backfilling their SHA-256 hashes.
 *
 * In multi-replica or managed-schema deployments (`MCPHUB_REPLICA_MODE=true` or
 * `DB_SYNCHRONIZE=false`), serving replicas skip automatic destructive backfill
 * so older replicas sharing the database during a rolling upgrade never lose
 * legacy `client_secret` / token columns. Operators run the destructive
 * backfill explicitly via `MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS=true pnpm db:setup`
 * once all older replicas have been drained.
 */
export const shouldAutoHashLegacyOAuthCredentials = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => {
  if (env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS === 'true') {
    return true;
  }
  if (env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS === 'false') {
    return false;
  }
  return env.MCPHUB_REPLICA_MODE !== 'true' && env.DB_SYNCHRONIZE !== 'false';
};
