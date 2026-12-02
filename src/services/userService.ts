import { getOAuthApprovalDao, getPasskeyDao } from '../dao/index.js';
import { getAppDataSource } from '../db/connection.js';
import { databaseTransaction } from '../db/transactionContext.js';
import { UserDaoDbImpl } from '../dao/UserDaoDbImpl.js';
import { revokeUserAuthorizationCodes, revokeUserTokens } from '../models/OAuth.js';
import { IUser } from '../types/index.js';
import { getBearerKeyDao, getUserDao, getGroupDao, getServerDao } from '../dao/index.js';
import type { RequestPrincipal } from './authorizationService.js';
import { logger } from '../utils/logger.js';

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

const withUserAdminLock = async <T>(
  run: (afterCommit: (action: () => void) => void) => Promise<T>,
): Promise<T> => {
  if (!(getUserDao() instanceof UserDaoDbImpl)) {
    const mutation = pendingFileMutation.then(() => run((action) => action()));
    pendingFileMutation = mutation.catch(() => undefined);
    return mutation;
  }

  const existing = databaseTransaction.getStore();
  if (existing?.isTransactionActive) {
    await existing.query('SELECT pg_advisory_xact_lock(1527, 0)');
    // Replica reconciliation closes affected runtimes after the request commits.
    return run(() => undefined);
  }

  const runner = getAppDataSource().createQueryRunner();
  try {
    await runner.startTransaction();
    await runner.query('SELECT pg_advisory_xact_lock(1527, 0)');
    const committed: Array<() => void> = [];
    const result = await databaseTransaction.run(runner, () => run((action) => committed.push(action)));
    await runner.commitTransaction();
    for (const action of committed) action();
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
): Promise<IUser | null> => {
  return withUserAdminLock(async (afterCommit) => {
    const userDao = getUserDao();
    const user = await userDao.findByUsername(username);
    if (!user) return null;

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
    if (data.disabled || data.isAdmin === false) await requireOtherEnabledAdmin(user);

    if (data.userGroups !== undefined) {
      if (!(await userDao.update(username, { userGroups: data.userGroups }))) return null;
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
    const mcpService = hadStdioPermission && !hasStdioPermission
      ? await import('./mcpService.js')
      : undefined;
    if (Object.keys(accessUpdate).length === 0) return userDao.findByUsername(username);
    const updated = await userDao.update(username, accessUpdate);
    if (!updated) return null;

    afterCommit(() => mcpService?.disconnectStdioServersForUser?.(username));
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
    return statusChanged ? updated : userDao.findByUsername(username);
  });
};

// Delete a user
export const deleteUser = async (username: string, actor?: RequestPrincipal): Promise<boolean> => {
  return withUserAdminLock(async (afterCommit) => {
    const userDao = getUserDao();
    if (actor && actor.credentialEligible !== false) {
      const currentActor = await userDao.findByUsername(actor.username);
      if (!currentActor?.isAdmin || currentActor.disabled) return false;
    }
    const userToDelete = (await userDao.findAll()).find((user) => user.username === username);
    if (userToDelete) await requireOtherEnabledAdmin(userToDelete);

    let mcpService: typeof import('./mcpService.js') | undefined;
    if (userToDelete) {
      await getBearerKeyDao().deleteByOwner(username);
      await revokeUserTokens(username);
      await getOAuthApprovalDao().deleteByUsername(username);
      await getPasskeyDao().deleteByUsername(username);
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
      if (allServers.some((server) => server.owner === username && server.requiresStdioOwnerGrant === true)) {
        mcpService = await import('./mcpService.js');
      }
      for (const server of allServers) {
        if (server.sharedWithUsers?.includes(username)) {
          const sharedWithUsers = server.sharedWithUsers.filter((name) => name !== username);
          await serverDao.update(server.name, { sharedWithUsers });
          const { updateServerInfoVisibility } = await import('./mcpService.js');
          updateServerInfoVisibility(
            server.name,
            server.visibility,
            sharedWithUsers,
            server.sharedWithUserGroups,
          );
        }
      }
      const { removeUserFromSkillShares } = await import('./hostedSkillCatalog.js');
      if (removeUserFromSkillShares(username)) {
        const { broadcastToolListChanged } = await import('./mcpService.js');
        broadcastToolListChanged();
      }
    }
    if (!userToDelete) return false;
    const deleted = await userDao.delete(username);
    if (deleted && mcpService) {
      afterCommit(() => mcpService?.disconnectStdioServersForUser?.(username));
    }
    return deleted;
  }).catch((error) => {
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
