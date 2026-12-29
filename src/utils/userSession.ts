import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../config/jwt.js';
import { getUserDao } from '../dao/index.js';
import { IUser } from '../types/index.js';
import { safeCompare } from './safeCompare.js';

// Salted password hashes change on password reset and account recreation.
export const getUserSessionVersion = (user: IUser): string =>
  createHash('sha256').update(`${user.username}\0${user.password}`).digest('hex');

export const DASHBOARD_TOKEN_EXPIRY = '24h';

/** Signs the dashboard session token returned by every local sign-in method. */
export const signDashboardToken = (user: IUser): string =>
  jwt.sign(
    {
      user: {
        username: user.username,
        sessionVersion: getUserSessionVersion(user),
        suspendedAt: user.suspendedAt,
        isAdmin: user.isAdmin || false,
      },
    },
    JWT_SECRET,
    { expiresIn: DASHBOARD_TOKEN_EXPIRY },
  );

// Better Auth users stay subject to the email-domain allowlist after sign-in,
// so tokens issued to them stop working once their domain is no longer allowed.
// Loaded lazily: only SSO-bound users pay for the lookup.
const passesSsoEmailDomainPolicy = async (user: IUser): Promise<boolean> => {
  const ssoUserId = user.ssoUserId?.trim();
  if (!ssoUserId) return true;
  const { isForwardAuthUser } = await import('../services/forwardAuthService.js');
  if (isForwardAuthUser(user)) return true;
  const [{ getBetterAuthRuntimeConfig }, { findBetterAuthIdentity }, { isSsoEmailAllowed }] =
    await Promise.all([
      import('../services/betterAuthConfig.js'),
      import('../services/betterAuthSession.js'),
      import('../services/ssoEmailDomain.js'),
    ]);
  const allowedEmailDomains = (await getBetterAuthRuntimeConfig()).allowedEmailDomains ?? [];
  if (allowedEmailDomains.length === 0) return true;
  return isSsoEmailAllowed(await findBetterAuthIdentity(ssoUserId), allowedEmailDomains);
};

/**
 * Shared gate for credentials bound to a user (personal keys, marketplace
 * keys): the account exists, is not disabled, and an SSO account still passes
 * the email-domain allowlist.
 */
export const isUserAccessAllowed = async (user: IUser | null | undefined): Promise<boolean> =>
  Boolean(user && !user.disabled && (await passesSsoEmailDomainPolicy(user)));

export const resolveUserSession = async (session: unknown): Promise<IUser | null> => {
  if (!session || typeof session !== 'object') return null;
  const { username, sessionVersion } = session as Record<string, unknown>;
  if (typeof username !== 'string' || typeof sessionVersion !== 'string') return null;
  const user = await getUserDao().findByUsername(username);
  return user &&
    !user.disabled &&
    user.password &&
    safeCompare(getUserSessionVersion(user), sessionVersion) &&
    (await passesSsoEmailDomainPolicy(user))
    ? user
    : null;
};

export const resolveJwtUser = async (token: string): Promise<IUser | null> => {
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return null;
  }
  if (typeof payload !== 'object') return null;
  const user = await resolveUserSession(payload.user);
  return user && user.suspendedAt === payload.user.suspendedAt ? user : null;
};
