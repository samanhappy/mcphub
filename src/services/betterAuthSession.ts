import crypto from 'crypto';
import { Request } from 'express';
import {
  createUser,
  findUserByUsername,
  findUserByEmail,
  findUserBySsoUserId,
} from '../models/User.js';
import { IUser } from '../types/index.js';
import { getBetterAuthRuntimeConfig } from './betterAuthConfig.js';
import { getUserDao } from '../dao/index.js';
import { isForwardAuthUser } from './forwardAuthService.js';
import { logger } from '../utils/logger.js';
import { isSsoEmailAllowed } from './ssoEmailDomain.js';
import { isReadOnlyPreview } from './requestContextService.js';

export const getBetterAuthSession = async (req: Request): Promise<any | null> => {
  if (!(await getBetterAuthRuntimeConfig()).enabled) {
    return null;
  }

  try {
    const [{ auth }, { fromNodeHeaders }] = await Promise.all([
      import('../betterAuth.js'),
      import('better-auth/node'),
    ]);
    const headers = fromNodeHeaders(req.headers);
    const session = await auth.api.getSession({ headers });
    return session || null;
  } catch (error) {
    logger.warn('Better Auth session lookup failed:', error);
    return null;
  }
};

// Forward-auth users belong to the upstream gateway's identity provider and are
// never adopted by a Better Auth login.
const rejectForwardAuthUser = (user: IUser | undefined): IUser | null | undefined => {
  if (user && isForwardAuthUser(user)) {
    logger.warn(
      `Better Auth login refused: user "${user.username}" is bound to a forward-auth identity`,
    );
    return null;
  }
  return user;
};

export interface BetterAuthIdentityInput {
  id?: string;
  email?: string | null;
  name?: string | null;
  emailVerified?: boolean | null;
}

/**
 * Resolves or auto-provisions the MCPHub user bound to a Better Auth identity.
 * Shared by both request-time session resolution and OIDC sign-in callbacks so
 * strict ssoUserId matching, forward-auth rejection, and collision fail-closed
 * semantics stay identical across both paths.
 */
const resolveIdentityBinding = async (
  identity: BetterAuthIdentityInput | null | undefined,
  options?: { sessionCreatedAt?: number },
): Promise<{ user: IUser | null } | null> => {
  const sessionCreatedAt = options?.sessionCreatedAt ?? Date.now();
  const isAvailable = (user: IUser) =>
    !user.disabled && (!user.suspendedAt || sessionCreatedAt > Date.parse(user.suspendedAt));

  // Better Auth user.id is stable — linked to OIDC sub via account.accountId.
  // Require a non-empty ssoUserId; never fall back to email or username adoption.
  const ssoUserId = typeof identity?.id === 'string' ? identity.id : '';
  if (!ssoUserId.trim()) {
    logger.warn('Better Auth login refused: session has no usable user ID');
    return null;
  }

  // Checked on every request, so narrowing the allowlist cuts off existing
  // sessions, not only new sign-ins.
  const runtimeConfig = await getBetterAuthRuntimeConfig();
  if (!isSsoEmailAllowed(identity, runtimeConfig.allowedEmailDomains)) {
    logger.warn('Better Auth login refused: email domain is not allowed');
    return null;
  }

  const email =
    typeof identity?.email === 'string' && identity.email ? identity.email : undefined;

  // Priority 1: strict ssoUserId match (stable, survives email changes)
  const ssoMatch = rejectForwardAuthUser(await findUserBySsoUserId(ssoUserId));
  if (ssoMatch === null) {
    return null;
  }
  if (ssoMatch) {
    if (!isAvailable(ssoMatch)) return null;
    // Backfill email if missing
    if (email && !ssoMatch.email && !isReadOnlyPreview()) {
      try {
        const userDao = getUserDao();
        await userDao.update(ssoMatch.username, { email });
      } catch (backfillError) {
        logger.warn('Email backfill failed (non-critical):', backfillError);
      }
    }
    return { user: ssoMatch };
  }

  // Priority 2: auto-create new non-admin user (unless disabled)
  const username = email || identity?.name || ssoUserId;
  if (!username) {
    return null;
  }

  if (runtimeConfig.disableAutoCreate) {
    logger.warn(`SSO auto-creation disabled: user "${username}" not found in system`);
    return null;
  }

  // Fail closed on username or email collision: never adopt or mutate an
  // existing local, admin, forward-auth, or other SSO account.
  // Re-check by ssoUserId before rejecting so a concurrent first login for the
  // same SSO identity does not fail with a spurious 401.
  if (await findUserByUsername(username)) {
    const concurrentUser = rejectForwardAuthUser(await findUserBySsoUserId(ssoUserId));
    if (concurrentUser === null) {
      return null;
    }
    if (concurrentUser) {
      return { user: concurrentUser };
    }
    logger.warn(
      `Better Auth login refused: username "${username}" already belongs to another account`,
    );
    return null;
  }
  if (email && (await findUserByEmail(email))) {
    const concurrentUser = rejectForwardAuthUser(await findUserBySsoUserId(ssoUserId));
    if (concurrentUser === null) {
      return null;
    }
    if (concurrentUser) {
      return { user: concurrentUser };
    }
    logger.warn(
      `Better Auth login refused: email "${email}" already belongs to another account`,
    );
    return null;
  }

  // Only a mapping that would create a non-admin must preempt other credentials in preview.
  if (isReadOnlyPreview()) return { user: null };

  const generatedPassword = crypto.randomUUID();
  const createdUser = await createUser({
    username,
    password: generatedPassword,
    isAdmin: false,
    email,
    ssoUserId,
  });
  if (createdUser) {
    return { user: createdUser };
  }

  // Handle race condition: another concurrent request for the same SSO identity
  // may have created the user between our check and createUser.
  const refreshedUser = rejectForwardAuthUser(await findUserBySsoUserId(ssoUserId));
  return refreshedUser && isAvailable(refreshedUser) ? { user: refreshedUser } : null;
};

export const ensureBetterAuthMappedUser = async (
  identity: BetterAuthIdentityInput | null | undefined,
  options?: { sessionCreatedAt?: number },
): Promise<IUser | null> => (await resolveIdentityBinding(identity, options))?.user ?? null;

/**
 * Loads the provider-reported email of a Better Auth user (the `ssoUserId` of
 * an MCPHub user), or null when Better Auth is unavailable or the user is gone.
 */
export const findBetterAuthIdentity = async (
  ssoUserId: string,
): Promise<{ email: string | null; emailVerified: boolean } | null> => {
  try {
    const { auth } = await import('../betterAuth.js');
    const context = await auth.$context;
    const user = await context.internalAdapter.findUserById(ssoUserId);
    return user ? { email: user.email ?? null, emailVerified: user.emailVerified === true } : null;
  } catch (error) {
    logger.warn('Better Auth identity lookup failed:', error);
    return null;
  }
};

/**
 * Provider ids of the Better Auth accounts linked to `ssoUserId`, or null when
 * Better Auth is unavailable or the lookup fails.
 */
export const findBetterAuthAccountProviderIds = async (
  ssoUserId: string,
): Promise<string[] | null> => {
  try {
    const { auth } = await import('../betterAuth.js');
    const context = await auth.$context;
    const accounts = await context.internalAdapter.findAccounts(ssoUserId);
    return accounts.map((account) => account.providerId);
  } catch (error) {
    logger.warn('Better Auth account lookup failed:', error);
    return null;
  }
};

/** A missing or rejected binding leaves other authentication methods available. */
export const resolveBetterAuthBinding = async (req: Request) => {
  const session = await getBetterAuthSession(req);
  if (!session) {
    return null;
  }

  const sessionCreatedAt = new Date(session.session?.createdAt).getTime();
  return resolveIdentityBinding(session.user, { sessionCreatedAt });
};

export const resolveBetterAuthUser = async (req: Request): Promise<IUser | null> =>
  (await resolveBetterAuthBinding(req))?.user ?? null;
