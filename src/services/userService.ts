import { isValidLocalUsername } from '../utils/username.js';
import { getExternalIdentityDao, getOAuthApprovalDao, getPasskeyDao, getTotpDao } from '../dao/index.js';
import { getAppDataSource } from '../db/connection.js';
import { databaseTransaction, runAfterTransactionCommit } from '../db/transactionContext.js';
import { UserDaoDbImpl } from '../dao/UserDaoDbImpl.js';
import { revokeUserAuthorizationCodes, revokeUserTokens } from '../models/OAuth.js';
import { IUser } from '../types/index.js';
import { getBearerKeyDao, getUserDao, getUserGroupDao, getGroupDao, getServerDao } from '../dao/index.js';
import { reconcileManualUserGroupsByNames } from './userGroupService.js';
import type { RequestPrincipal } from './authorizationService.js';
import { logger } from '../utils/logger.js';
import { userAccessEvents } from './userAccessEvents.js';
import { LAST_SSO_ADMIN_MESSAGE, wouldRemoveLastUsableSsoAdmin } from './ssoAdminGuard.js';

// Get all users
export const getAllUsers = async (): Promise<IUser[]> => {
  const userDao = getUserDao();
  return await userDao.findAll();
};

// Get user by username
export const getUserByUsername = async (username: string): Promise<IUser | undefined> => {
  const userDao = getUserDao();
  const user = await userDao.findByUsername(username);
  return user || undefined;
};

/** Usernames reserved for system use (case-insensitive). */
const RESERVED_USERNAMES = ['system', 'admin', 'guest', 'root'];

/**
 * Check if a username is reserved for system use.
 * Returns the reason string if reserved, or null if allowed.
 */
export const checkReservedUsername = (username: string): string | null => {
  if (!isValidLocalUsername(username)) return 'Invalid username';
  const lower = username.toLowerCase();
  if (RESERVED_USERNAMES.includes(lower)) {
    return `Username "${username}" is reserved and cannot be used`;
  }
  return null;
};

// Create a new user
export const createNewUser = async (
  username: string,
  password: string,
  isAdmin: boolean = false,
  email?: string,
  allowStdioInstall?: boolean,
): Promise<IUser | null> => {
  try {
    const reservedError = checkReservedUsername(username);
    if (reservedError) {
      logger.warn(`User creation blocked: ${reservedError}`);
      return null;
    }

    const userDao = getUserDao();
    const existingUser = await userDao.findByUsername(username);
    if (existingUser) {
      return null; // User already exists
    }

    if (allowStdioInstall !== undefined) {
      return await userDao.createWithHashedPassword(
        username,
        password,
        isAdmin,
        email || undefined,
        undefined,
        allowStdioInstall,
      );
    }
    return await userDao.createWithHashedPassword(username, password, isAdmin, email || undefined);
  } catch (error) {
    logger.error('Failed to create user:', error);
    return null;
  }
};

export class UserAdminConflict extends Error {}

let pendingFileMutation: Promise<unknown> = Promise.resolve();

export const withUserAdminLock = async <T>(
  run: (afterCommit: (action: () => void | Promise<void>) => void) => Promise<T>,
): Promise<T> => {
  if (!(getUserDao() instanceof UserDaoDbImpl)) {
    const mutation = pendingFileMutation.then(async () => {
      const committed: Array<() => void | Promise<void>> = [];
      const result = await run((action) => committed.push(action));
      for (const action of committed) {
        try {
          await action();
        } catch (error) {
          logger.error('Post-commit user cleanup hook failed:', error);
        }
      }
      return result;
    });
    pendingFileMutation = mutation.catch(() => undefined);
    return mutation;
  }

  const existing = databaseTransaction.getStore();
  if (existing?.isTransactionActive) {
    await existing.query('SELECT pg_advisory_xact_lock(1527, 0)');
    const committed: Array<() => void | Promise<void>> = [];
    const result = await run((action) => committed.push(action));
    for (const action of committed) {
      await runAfterTransactionCommit(action);
    }
    return result;
  }

  const runner = getAppDataSource().createQueryRunner();
  try {
    await runner.startTransaction();
    await runner.query('SELECT pg_advisory_xact_lock(1527, 0)');
    const committed: Array<() => void | Promise<void>> = [];
    const result = await databaseTransaction.run(runner, () =>
      run((action) => committed.push(action)),
    );
    await runner.commitTransaction();
    for (const action of committed) {
      try {
        await action();
      } catch (error) {
        logger.error('Post-commit user cleanup hook failed:', error);
      }
    }
    return result;
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
};

const requireOtherEnabledAdmin = async (user: IUser): Promise<void> => {
  if (
    user.isAdmin &&
    !user.disabled &&
    !(await getUserDao().findAll()).some(
      (other) => other.username !== user.username && other.isAdmin && !other.disabled,
    )
  ) {
    throw new UserAdminConflict('Cannot remove the last enabled administrator');
  }
};

// Update user information
export const updateUser = async (
  username: string,
  data: {
    isAdmin?: boolean;
    allowStdioInstall?: boolean;
    newPassword?: string;
    email?: string;
    userGroups?: string[];
    disabled?: boolean;
  },
  actor?: RequestPrincipal,
  options?: { onBeforeUpdate?: (before: IUser) => void },
): Promise<IUser | null> => {
  return withUserAdminLock(async (afterCommit) => {
    const userDao = getUserDao();
    const user = await userDao.findByUsername(username);
    if (!user) return null;

    const beforeSnapshot: IUser = { ...user };
    const hadStdioPermission =
      !user.disabled && Boolean(user.isAdmin || user.allowStdioInstall);

    if (actor && actor.credentialEligible !== false) {
      const currentActor = await userDao.findByUsername(actor.username);
      if (!currentActor?.isAdmin || currentActor.disabled) {
        throw new UserAdminConflict('Administrator access changed');
      }
    }
    if (data.disabled && actor?.username === username) {
      throw new UserAdminConflict('Cannot suspend your own account');
    }
    if (data.disabled || data.isAdmin === false) {
      await requireOtherEnabledAdmin(user);
      if (await wouldRemoveLastUsableSsoAdmin(user)) {
        throw new UserAdminConflict(LAST_SSO_ADMIN_MESSAGE);
      }
    }

    if (data.userGroups !== undefined) {
      await reconcileManualUserGroupsByNames(username, data.userGroups, actor?.username);
    }

    // Update email if provided
    if (data.email !== undefined) {
      const result = await userDao.update(username, { email: data.email || null });
      if (!result) {
        return null;
      }
    }

    // Update password if provided
    if (data.newPassword) {
      const success = await userDao.updatePassword(username, data.newPassword);
      if (!success) {
        return null;
      }
    }

    const accessUpdate: Partial<IUser> = {};
    if (data.isAdmin !== undefined) accessUpdate.isAdmin = data.isAdmin;
    if (data.allowStdioInstall !== undefined) accessUpdate.allowStdioInstall = data.allowStdioInstall;
    const statusChanged = data.disabled !== undefined && data.disabled !== Boolean(user.disabled);
    if (statusChanged) {
      accessUpdate.disabled = data.disabled;
      if (data.disabled) {
        await revokeUserAuthorizationCodes(username);
        accessUpdate.suspendedAt = new Date(
          Math.max(Date.now(), (Date.parse(user.suspendedAt ?? '') || 0) + 1),
        ).toISOString();
      }
    }
    const hasStdioPermission = !(
      accessUpdate.disabled ?? user.disabled
    ) && Boolean(
      (accessUpdate.isAdmin ?? user.isAdmin) || (accessUpdate.allowStdioInstall ?? user.allowStdioInstall),
    );
    const passwordChanged = Boolean(data.newPassword);
    const shouldRevokeSessions =
      passwordChanged || data.disabled === true || data.isAdmin === false;

    if (Object.keys(accessUpdate).length === 0) {
      if (shouldRevokeSessions) {
        afterCommit(() => {
          userAccessEvents.emit('sessionRevoked', username);
        });
      }
      const currentUser = await userDao.findByUsername(username);
      if (currentUser) {
        options?.onBeforeUpdate?.(beforeSnapshot);
      }
      return currentUser;
    }
    const updated = await userDao.update(username, accessUpdate);
    if (!updated) return null;

    if (hadStdioPermission && !hasStdioPermission) {
      afterCommit(() => {
        userAccessEvents.emit('stdioRevoked', username);
      });
    }
    if (shouldRevokeSessions) {
      afterCommit(() => {
        userAccessEvents.emit('sessionRevoked', username);
      });
    }
    if (data.allowStdioInstall !== undefined && data.allowStdioInstall !== Boolean(user.allowStdioInstall)) {
      logger.log('User stdio installation permission changed', {
        actor: actor?.username,
        target: username,
        allowStdioInstall: data.allowStdioInstall,
      });
    }
    if (statusChanged) {
      logger.log('User account status changed', {
        actor: actor?.username,
        target: username,
        disabled: data.disabled,
      });
    }
    const resultUser = statusChanged ? updated : await userDao.findByUsername(username);
    if (resultUser) {
      options?.onBeforeUpdate?.(beforeSnapshot);
    }
    return resultUser;
  });
};

// Delete a user
export const deleteUser = async (
  username: string,
  actor?: RequestPrincipal,
  options?: { onBeforeDelete?: (before: IUser) => void },
): Promise<boolean> => {
  return withUserAdminLock(async (afterCommit) => {
    const userDao = getUserDao();
    if (actor && actor.credentialEligible !== false) {
      const currentActor = await userDao.findByUsername(actor.username);
      if (!currentActor?.isAdmin || currentActor.disabled) return false;
    }
    const userToDelete = (await userDao.findAll()).find((user) => user.username === username);
    if (userToDelete) {
      await requireOtherEnabledAdmin(userToDelete);
      if (await wouldRemoveLastUsableSsoAdmin(userToDelete)) {
        throw new UserAdminConflict(LAST_SSO_ADMIN_MESSAGE);
      }
    }

    const visibilityUpdates: Array<{
      name: string;
      visibility: 'private' | 'group' | 'public' | undefined;
      sharedWithUsers: string[];
      sharedWithUserGroups: string[] | undefined;
    }> = [];

    if (userToDelete) {
      await getBearerKeyDao().deleteByOwner(username);
      await revokeUserTokens(username);
      await getOAuthApprovalDao().deleteByUsername(username);
      await getPasskeyDao().deleteByUsername(username);
      await getTotpDao().deleteByUsername(username);
      await getExternalIdentityDao().deleteByUsername(username);
      if (typeof getUserGroupDao === 'function') {
        await getUserGroupDao().deleteMembershipsByUsername(username);
      }
      const groupDao = getGroupDao();
      for (const group of await groupDao.findAll()) {
        if (group.sharedWithUsers?.includes(username)) {
          await groupDao.update(group.id, {
            sharedWithUsers: group.sharedWithUsers.filter((name) => name !== username),
          });
        }
      }
      const serverDao = getServerDao();
      const allServers = await serverDao.findAll();
      for (const server of allServers) {
        if (server.sharedWithUsers?.includes(username)) {
          const sharedWithUsers = server.sharedWithUsers.filter((name) => name !== username);
          await serverDao.update(server.name, { sharedWithUsers });
          visibilityUpdates.push({
            name: server.name,
            visibility: server.visibility,
            sharedWithUsers,
            sharedWithUserGroups: server.sharedWithUserGroups,
          });
        }
      }
    }
    if (!userToDelete) return false;
    const beforeSnapshot: IUser = { ...userToDelete };
    const deleted = await userDao.delete(username);
    if (deleted) {
      options?.onBeforeDelete?.(beforeSnapshot);
      if (visibilityUpdates.length > 0) {
        afterCommit(async () => {
          const { updateServerInfoVisibility } = await import('./mcpService.js');
          for (const item of visibilityUpdates) {
            updateServerInfoVisibility(
              item.name,
              item.visibility,
              item.sharedWithUsers,
              item.sharedWithUserGroups,
            );
          }
        });
      }
      afterCommit(async () => {
        const { removeUserFromSkillShares } = await import('./hostedSkillCatalog.js');
        if (removeUserFromSkillShares(username)) {
          const { broadcastToolListChanged } = await import('./mcpService.js');
          broadcastToolListChanged();
        }
      });
      afterCommit(() => {
        userAccessEvents.emit('stdioRevoked', username);
        userAccessEvents.emit('sessionRevoked', username);
      });
    }
    return deleted;
  }).catch((error) => {
    // Admin-protection refusals carry a message the caller shows as a conflict
    if (error instanceof UserAdminConflict) throw error;
    logger.error('Failed to delete user:', error);
    return false;
  });
};

// Check if user has admin permissions
export const isUserAdmin = async (username: string): Promise<boolean> => {
  const userDao = getUserDao();
  const user = await userDao.findByUsername(username);
  return user?.isAdmin || false;
};

// Get user count
export const getUserCount = async (): Promise<number> => {
  const userDao = getUserDao();
  return await userDao.count();
};

// Get admin count
export const getAdminCount = async (): Promise<number> => {
  const userDao = getUserDao();
  const admins = await userDao.findAdmins();
  return admins.length;
};
