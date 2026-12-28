import { getUserDao } from '../dao/index.js';
import { IUser } from '../types/index.js';
import { getBetterAuthRuntimeConfig } from './betterAuthConfig.js';
import { findBetterAuthIdentity } from './betterAuthSession.js';
import { isForwardAuthUser } from './forwardAuthService.js';
import { isSsoEmailAllowed } from './ssoEmailDomain.js';

export const LAST_SSO_ADMIN_MESSAGE =
  'Cannot remove the last administrator who can sign in with SSO while password login is disabled';

/**
 * An enabled administrator bound to a Better Auth identity whose provider
 * email passes the allowlist: someone who can still reach the dashboard when
 * password login is disabled.
 */
export const isUsableSsoAdmin = async (
  user: IUser,
  allowedEmailDomains: readonly string[],
): Promise<boolean> => {
  const ssoUserId = user.ssoUserId?.trim();
  if (!user.isAdmin || user.disabled || !ssoUserId || isForwardAuthUser(user)) return false;
  if (allowedEmailDomains.length === 0) return true;
  return isSsoEmailAllowed(await findBetterAuthIdentity(ssoUserId), allowedEmailDomains);
};

export const hasUsableSsoAdmin = async ({
  allowedEmailDomains,
  excludeUsername,
}: {
  allowedEmailDomains: readonly string[];
  excludeUsername?: string;
}): Promise<boolean> => {
  for (const user of await getUserDao().findAll()) {
    if (user.username === excludeUsername) continue;
    if (await isUsableSsoAdmin(user, allowedEmailDomains)) return true;
  }
  return false;
};

/**
 * True when password login is disabled and demoting, disabling or deleting
 * `user` would leave no usable SSO administrator. Callers run it under the
 * user-admin lock so concurrent changes cannot both pass.
 */
export const wouldRemoveLastUsableSsoAdmin = async (user: IUser): Promise<boolean> => {
  const runtime = await getBetterAuthRuntimeConfig();
  if (!runtime.disablePasswordLogin) return false;
  const allowedEmailDomains = runtime.allowedEmailDomains ?? [];
  if (!(await isUsableSsoAdmin(user, allowedEmailDomains))) return false;
  return !(await hasUsableSsoAdmin({ allowedEmailDomains, excludeUsername: user.username }));
};
