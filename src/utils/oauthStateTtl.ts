/**
 * How long a shared upstream OAuth authorization (its `state` + PKCE verifier)
 * stays redeemable after it was started. The callback rejects older states, so
 * anything that hands out a stored authorization URL must respect the same limit.
 */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/** Milliseconds left before a pending authorization started at `createdAt` expires. */
export const oauthStateRemainingMs = (createdAt: number | undefined, now = Date.now()): number =>
  createdAt === undefined ? OAUTH_STATE_TTL_MS : OAUTH_STATE_TTL_MS - (now - createdAt);

/** True when a pending authorization started at `createdAt` is past the callback TTL. */
export const isOAuthStateExpired = (createdAt: number | undefined, now = Date.now()): boolean =>
  oauthStateRemainingMs(createdAt, now) < 0;
