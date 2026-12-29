import type { IUser } from '../types';

/**
 * The server only accepts turning password login off from an administrator's
 * SSO session, which proves an administrator can still sign in afterwards.
 */
export const canEnablePasswordLoginLock = (user: IUser | null | undefined): boolean =>
  user?.isAdmin === true && user.authVia === 'sso';
