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
  // Current writers never store both. A raw secret next to a hash was written by an
  // older version after the hash (rotation during a rollback), so it is the newer one.
  if (client.clientSecret) {
    return safeCompare(client.clientSecret, presented);
  }
  return Boolean(
    client.clientSecretHash &&
      safeCompare(client.clientSecretHash, hashOAuthCredential(presented)),
  );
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
 * Supports active hashed tokens, rotated-out hashed tokens, and legacy unmigrated plaintext tokens.
 */
export const oauthRefreshTokenMatches = (
  token: Pick<IOAuthToken, 'refreshToken' | 'refreshTokenHash' | 'rotatedRefreshTokenHash'>,
  presented: string,
): boolean => {
  if (!presented) return false;
  if (token.refreshTokenHash) {
    return safeCompare(token.refreshTokenHash, hashOAuthCredential(presented));
  }
  if (token.rotatedRefreshTokenHash) {
    return safeCompare(token.rotatedRefreshTokenHash, hashOAuthCredential(presented));
  }
  return Boolean(token.refreshToken && safeCompare(token.refreshToken, presented));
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
 * Decide whether OAuth credentials are stored as SHA-256 hashes only.
 *
 * v1.4.2 and earlier treat a client whose `clientSecret` is empty as public and
 * cannot find hashed tokens. Reads accept both formats, but the raw format stays
 * the default for one release so that upgrades, rolling upgrades and rollbacks
 * need no extra steps. `MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS=true` switches writes
 * to hashes and converts existing records at startup.
 */
export const shouldStoreHashedOAuthCredentials = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS === 'true';

/**
 * Values to store for a credential. At most one of the two is set, so a record
 * never carries a stale hash next to a newer raw value.
 */
export const toStoredOAuthCredential = (
  value?: string | null,
  hash?: string | null,
): { value: string | null; hash: string | null } => {
  if (!value) return { value: null, hash: hash ?? null };
  return shouldStoreHashedOAuthCredentials()
    ? { value: null, hash: hashOAuthCredential(value) }
    : { value, hash: null };
};
