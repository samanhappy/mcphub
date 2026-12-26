import { isAddressableUsername } from '../utils/username.js';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { IUser } from '../types/index.js';
import { getUserDao } from '../dao/index.js';
import { logger } from '../utils/logger.js';

const isDuplicateUserError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const err = error as {
    code?: string;
    message?: string;
    driverError?: { code?: string; detail?: string; message?: string };
  };

  if (err.code === '23505' || err.driverError?.code === '23505') {
    return true;
  }

  const message = `${err.message || ''} ${err.driverError?.message || ''} ${
    err.driverError?.detail || ''
  }`
    .toLowerCase()
    .trim();

  return message.includes('already exists') || message.includes('duplicate');
};

// Get all users
export const getUsers = async (): Promise<IUser[]> => {
  try {
    const userDao = getUserDao();
    return await userDao.findAll();
  } catch (error) {
    logger.error('Error reading users:', error);
    return [];
  }
};

// Create a new user
export const createUser = async (userData: IUser): Promise<IUser | null> => {
  if (!isAddressableUsername(userData.username)) return null;
  try {
    const userDao = getUserDao();
    return await userDao.createWithHashedPassword(
      userData.username,
      userData.password,
      userData.isAdmin,
      userData.email ?? undefined,
      userData.ssoUserId ?? undefined,
    );
  } catch (error) {
    if (!isDuplicateUserError(error)) {
      logger.error('Error creating user:', error);
    }
    return null;
  }
};

/**
 * Look up a user by exact username and propagate storage failures so callers
 * such as local sign-in auditing can distinguish missing users from DB outages.
 */
export const lookupUserByUsername = async (username: string): Promise<IUser | undefined> => {
  const userDao = getUserDao();
  const user = await userDao.findByUsername(username);
  return user || undefined;
};

// Find user by username (swallows storage errors for legacy callers)
export const findUserByUsername = async (username: string): Promise<IUser | undefined> => {
  try {
    return await lookupUserByUsername(username);
  } catch (error) {
    logger.error('Error finding user:', error);
    return undefined;
  }
};

// Find user by email
/** Users whose email matches ignoring case; more than one means ambiguous. */
export const findUsersByEmailInsensitive = async (email: string): Promise<IUser[]> => {
  try {
    return await getUserDao().findAllByEmailInsensitive(email);
  } catch (error) {
    logger.error('Error finding users by email:', error);
    return [];
  }
};

export const findUserByEmail = async (email: string): Promise<IUser | undefined> => {
  try {
    const userDao = getUserDao();
    const user = await userDao.findByEmail(email);
    return user || undefined;
  } catch (error) {
    logger.error('Error finding user by email:', error);
    return undefined;
  }
};

// Find user by SSO user ID (Better Auth user.id, stable across email changes)
export const findUserBySsoUserId = async (ssoUserId: string): Promise<IUser | undefined> => {
  try {
    const userDao = getUserDao();
    const user = await userDao.findBySsoUserId(ssoUserId);
    return user || undefined;
  } catch (error) {
    logger.error('Error finding user by ssoUserId:', error);
    return undefined;
  }
};

// Verify user password
export const verifyPassword = async (
  plainPassword: string,
  hashedPassword: string,
): Promise<boolean> => {
  return await bcrypt.compare(plainPassword, hashedPassword);
};

// Update user password
export const updateUserPassword = async (
  username: string,
  newPassword: string,
): Promise<boolean> => {
  try {
    const userDao = getUserDao();
    return await userDao.updatePassword(username, newPassword);
  } catch (error) {
    logger.error('Error updating password:', error);
    return false;
  }
};

/**
 * Generate a cryptographically random password.
 * The result is a 24-character base64url string (≈ 144 bits of entropy).
 */
const generateRandomPassword = (): string => {
  return crypto.randomBytes(18).toString('base64url');
};

// Initialize with default admin user if no users exist
export const initializeDefaultUser = async (): Promise<void> => {
  const userDao = getUserDao();
  const users = await userDao.findAll();

  if (users.length === 0) {
    const createDefaultAdmin = async (password: string): Promise<void> => {
      await userDao.createWithHashedPassword('admin', password, true);
      logger.log('Default admin user created');
    };

    const adminPasswordFromEnv = process.env.ADMIN_PASSWORD;
    if (adminPasswordFromEnv) {
      await createDefaultAdmin(adminPasswordFromEnv);
      return;
    }

    if (process.env.NODE_ENV === 'development') {
      await createDefaultAdmin('admin123');
      logger.log('Using development admin password: admin123');
      return;
    }

    const generatedPassword = generateRandomPassword();
    await createDefaultAdmin(generatedPassword);
    logger.log('========================================');
    logger.log('  Generated admin password: ' + generatedPassword);
    logger.log('  Please change this password after first login.');
    logger.log('========================================');
  }
};
