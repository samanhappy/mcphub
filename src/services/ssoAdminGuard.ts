import { getUserDao } from '../dao/index.js';
import { IUser } from '../types/index.js';
import { getBetterAuthRuntimeConfig } from './betterAuthConfig.js';
import { findBetterAuthAccountProviderIds, findBetterAuthIdentity } from './betterAuthSession.js';
import { isForwardAuthUser } from './forwardAuthService.js';
import { getEnabledSsoProviderIds, isPasswordLoginLockArmed } from './passwordLoginLock.js';
import { isSsoEmailAllowed } from './ssoEmailDomain.js';

export const LAST_SSO_ADMIN_MESSAGE =
  'Cannot remove the last administrator who can sign in with SSO while password login is disabled';

/**
 * An enabled administrator bound to a Better Auth identity whose provider
 * email passes the allowlist: someone who can still reach the dashboard when
 * password login is disabled. With `enabledProviderIds`, the identity must
 * also be linked to one of those providers.
 */
export const isUsableSsoAdmin = async (
  user: IUser,
  allowedEmailDomains: readonly string[],
  enabledProviderIds?: readonly string[],
): Promise<boolean> => {
  const ssoUserId = user.ssoUserId?.trim();
  if (!user.isAdmin || user.disabled || !ssoUserId || isForwardAuthUser(user)) return false;
  if (enabledProviderIds) {
    const linked = await findBetterAuthAccountProviderIds(ssoUserId);
    if (!linked?.some((providerId) => enabledProviderIds.includes(providerId))) return false;
  }
  if (allowedEmailDomains.length === 0) return true;
  return isSsoEmailAllowed(await findBetterAuthIdentity(ssoUserId), allowedEmailDomains);
};

export const hasUsableSsoAdmin = async ({
  allowedEmailDomains,
  enabledProviderIds,
  excludeUsername,
}: {
  allowedEmailDomains: readonly string[];
  enabledProviderIds?: readonly string[];
  excludeUsername?: string;
}): Promise<boolean> => {
  for (const user of await getUserDao().findAll()) {
    if (user.username === excludeUsername) continue;
    if (await isUsableSsoAdmin(user, allowedEmailDomains, enabledProviderIds)) return true;
  }
  return false;
};

/**
 * True when password login is disabled, or will be once an enabled provider
 * applies it, and demoting, disabling or deleting `user` would leave no usable
 * SSO administrator. Callers run it under the user-admin lock so concurrent
 * changes cannot both pass.
 */
export const wouldRemoveLastUsableSsoAdmin = async (user: IUser): Promise<boolean> => {
  const runtime = await getBetterAuthRuntimeConfig();
  if (!isPasswordLoginLockArmed(runtime)) return false;
  const allowedEmailDomains = runtime.allowedEmailDomains ?? [];
  const enabledProviderIds = getEnabledSsoProviderIds(runtime);
  if (!(await isUsableSsoAdmin(user, allowedEmailDomains, enabledProviderIds))) return false;
  return !(await hasUsableSsoAdmin({
    allowedEmailDomains,
    enabledProviderIds,
    excludeUsername: user.username,
  }));
};
