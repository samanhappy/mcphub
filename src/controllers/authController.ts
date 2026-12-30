import { isValidLocalUsername } from '../utils/username.js';
import {
  DASHBOARD_TOKEN_EXPIRY,
  getUserSessionVersion,
  signDashboardToken,
} from '../utils/userSession.js';
import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { validationResult } from 'express-validator';
import {
  findUserByUsername,
  lookupUserByUsername,
  verifyPassword,
  createUser,
  updateUserPassword,
} from '../models/User.js';
import { getSystemConfigDao, getTotpDao } from '../dao/DaoFactory.js';
import {
  issueTotpLoginChallenge,
  verifyTotpForUser,
} from '../services/totpService.js';
import { isRegistrationUsernameReserved } from '../services/registrationService.js';
import { getDataService } from '../services/services.js';
import { DataService } from '../services/dataService.js';
import { JWT_SECRET } from '../config/jwt.js';
import { validatePasswordStrength, isDefaultPassword } from '../utils/passwordValidation.js';
import { getPackageVersion } from '../utils/version.js';
import { logger } from '../utils/logger.js';
import { getBetterAuthRuntimeConfig } from '../services/betterAuthConfig.js';
import { userAccessEvents } from '../services/userAccessEvents.js';
import {
  extractSafeAuditErrorCode,
  recordLoginAuditEvent,
} from '../services/auditService.js';

const dataService: DataService = getDataService();

const TOKEN_EXPIRY = DASHBOARD_TOKEN_EXPIRY;

// Login user
export const login = async (req: Request, res: Response): Promise<void> => {
  // Get translation function from request
  const t = (req as any).t;

  if ((await getBetterAuthRuntimeConfig()).disablePasswordLogin) {
    res.status(403).json({ success: false, message: t('api.errors.password_login_disabled') });
    return;
  }

  // Validate request
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({
      success: false,
      message: t('api.errors.validation_failed'),
      errors: errors.array(),
    });
    return;
  }

  const { username, password } = req.body;

  try {
    if (typeof username !== 'string') {
      await recordLoginAuditEvent(req, {
        outcome: 'failure',
        reason: 'unknown_user',
      });
      res.status(401).json({
        success: false,
        message: t('api.errors.invalid_credentials'),
      });
      return;
    }

    // Find user by username without masking DB lookup failures as unknown_user
    let user;
    try {
      user = await lookupUserByUsername(username);
    } catch (lookupError) {
      const reqId = (req as Request & { requestId?: unknown }).requestId;
      const errorName = lookupError instanceof Error ? lookupError.name : 'UnknownError';
      const errorCode = extractSafeAuditErrorCode(lookupError);
      logger.error('Login user lookup failed', {
        requestId: typeof reqId === 'string' && reqId.trim() ? reqId.trim().slice(0, 128) : 'none',
        errorName,
        ...(errorCode ? { errorCode } : {}),
      });
      await recordLoginAuditEvent(req, {
        outcome: 'failure',
        reason: 'lookup_error',
      });
      res.status(401).json({
        success: false,
        message: t('api.errors.invalid_credentials'),
      });
      return;
    }

    if (!user) {
      await recordLoginAuditEvent(req, {
        outcome: 'failure',
        reason: 'unknown_user',
      });
      res.status(401).json({
        success: false,
        message: t('api.errors.invalid_credentials'),
      });
      return;
    }

    if (user.disabled) {
      await recordLoginAuditEvent(req, {
        outcome: 'failure',
        reason: 'account_disabled',
        verifiedTargetUsername: user.username,
      });
      res.status(401).json({
        success: false,
        message: t('api.errors.invalid_credentials'),
      });
      return;
    }

    // Verify password
    const isPasswordValid =
      typeof password === 'string' && (await verifyPassword(password, user.password));

    if (!isPasswordValid) {
      await recordLoginAuditEvent(req, {
        outcome: 'failure',
        reason: 'invalid_password',
        verifiedTargetUsername: user.username,
      });
      res.status(401).json({
        success: false,
        message: t('api.errors.invalid_credentials'),
      });
      return;
    }

    // Check if user is admin with default password
    const version = getPackageVersion();
    const isUsingDefaultPassword =
      user.username === 'admin' && user.isAdmin && isDefaultPassword(password) && version !== 'dev';

    // Require second factor when TOTP 2FA is enabled for this account
    const totpRecord = await getTotpDao().findByUsername(user.username);
    if (totpRecord) {
      const { totpCode, recoveryCode } = req.body ?? {};
      const hasInlineSecondFactor =
        (typeof totpCode === 'string' && totpCode.trim() !== '') ||
        (typeof recoveryCode === 'string' && recoveryCode.trim() !== '');

      if (!hasInlineSecondFactor) {
        const twoFactorToken = issueTotpLoginChallenge(user, Boolean(isUsingDefaultPassword));
        res.json({
          success: true,
          requiresTwoFactor: true,
          twoFactorToken,
          methods: ['totp', 'recovery'],
        });
        return;
      }

      const totpResult = await verifyTotpForUser(user, {
        code: totpCode,
        recoveryCode,
      });
      if (totpResult.status === 'locked') {
        await recordLoginAuditEvent(req, {
          outcome: 'failure',
          reason: 'totp_locked',
          verifiedTargetUsername: user.username,
        });
        res.status(429).json({
          success: false,
          code: 'totp_locked',
          lockedUntil: totpResult.lockedUntil,
          message: t('api.errors.totp_locked'),
        });
        return;
      }
      if (totpResult.status !== 'ok') {
        await recordLoginAuditEvent(req, {
          outcome: 'failure',
          reason: 'invalid_totp',
          verifiedTargetUsername: user.username,
        });
        res.status(401).json({
          success: false,
          code: 'totp_code_invalid',
          message: t('api.errors.totp_code_invalid'),
        });
        return;
      }

      const token = signDashboardToken(user);
      await recordLoginAuditEvent(req, {
        outcome: 'success',
        verifiedUsername: user.username,
      });
      res.json({
        success: true,
        message: t('api.success.login_successful'),
        token,
        user: {
          username: user.username,
          isAdmin: user.isAdmin,
          allowStdioInstall: Boolean(user.allowStdioInstall),
          permissions: dataService.getPermissions(user),
        },
        isUsingDefaultPassword,
        ...(totpResult.recoveryCodesRemaining !== undefined
          ? { recoveryCodesRemaining: totpResult.recoveryCodesRemaining }
          : {}),
      });
      return;
    }

    const token = signDashboardToken(user);
    await recordLoginAuditEvent(req, {
      outcome: 'success',
      verifiedUsername: user.username,
    });

    res.json({
      success: true,
      message: t('api.success.login_successful'),
      token,
      user: {
        username: user.username,
        isAdmin: user.isAdmin,
        allowStdioInstall: Boolean(user.allowStdioInstall),
        permissions: dataService.getPermissions(user),
      },
      isUsingDefaultPassword,
    });
  } catch (error) {
    logger.error('Login error:', error);
    res.status(500).json({
      success: false,
      message: t('api.errors.server_error'),
    });
  }
};

// Register new user
export const register = async (req: Request, res: Response): Promise<void> => {
  // Get translation function from request
  const t = (req as any).t;

  // Validate request
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({
      success: false,
      message: t('api.errors.validation_failed'),
      errors: errors.array(),
    });
    return;
  }

  const { username, password } = req.body;

  try {
    const systemConfig = await getSystemConfigDao().get();
    const runtime = await getBetterAuthRuntimeConfig(systemConfig);
    if (systemConfig?.auth?.allowRegistration !== true || runtime.disablePasswordLogin) {
      res.status(403).json({ success: false, message: t('auth.error.signup_disabled') });
      return;
    }
    const strength = validatePasswordStrength(password);
    if (!strength.isValid) {
      res
        .status(400)
        .json({
          success: false,
          message: t('auth.passwordStrengthError'),
          errors: strength.errors,
        });
      return;
    }
    if (!isValidLocalUsername(username)) {
      res.status(400).json({ success: false, message: t('api.errors.validation_failed') });
      return;
    }
    if (await isRegistrationUsernameReserved(username)) {
      res.status(400).json({ success: false, message: t('auth.userAlreadyExists') });
      return;
    }
    // Create new user
    const newUser = await createUser({ username, password, isAdmin: false });

    if (!newUser) {
      res.status(400).json({ success: false, message: t('auth.userAlreadyExists') });
      return;
    }

    // Generate JWT token
    const payload = {
      user: {
        username: newUser.username,
        sessionVersion: getUserSessionVersion(newUser),
        isAdmin: newUser.isAdmin || false,
      },
    };

    jwt.sign(payload, JWT_SECRET, { expiresIn: TOKEN_EXPIRY }, (err, token) => {
      if (err) throw err;
      res.json({
        success: true,
        token,
        user: {
          username: newUser.username,
          isAdmin: newUser.isAdmin,
          allowStdioInstall: Boolean(newUser.allowStdioInstall),
          permissions: dataService.getPermissions(newUser),
        },
      });
    });
  } catch (error) {
    logger.error('Registration error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// Get current user
export const getCurrentUser = (req: Request, res: Response): void => {
  try {
    // User is already attached to request by auth middleware
    const user = (req as any).user;

    res.json({
      success: true,
      user: {
        username: user.username,
        isAdmin: user.isAdmin,
        allowStdioInstall: Boolean(user.allowStdioInstall),
        permissions: dataService.getPermissions(user),
        // How this request authenticated; the dashboard only offers the
        // password-login lock to an administrator signed in with SSO
        authVia: (req as any).authVia,
      },
    });
  } catch (error) {
    logger.error('Get current user error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// Change password
export const changePassword = async (req: Request, res: Response): Promise<void> => {
  // Validate request
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({ success: false, errors: errors.array() });
    return;
  }

  const { currentPassword, newPassword } = req.body;
  const username = (req as any).user.username;

  try {
    // Validate new password strength
    const validationResult = validatePasswordStrength(newPassword);
    if (!validationResult.isValid) {
      res.status(400).json({
        success: false,
        message: 'Password does not meet security requirements',
        errors: validationResult.errors,
      });
      return;
    }

    // Find user by username
    const user = await findUserByUsername(username);

    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    // Verify current password
    const isPasswordValid = await verifyPassword(currentPassword, user.password);

    if (!isPasswordValid) {
      res.status(401).json({ success: false, message: 'Current password is incorrect' });
      return;
    }

    // Update the password
    const updated = await updateUserPassword(username, newPassword);

    if (!updated) {
      res.status(500).json({ success: false, message: 'Failed to update password' });
      return;
    }

    userAccessEvents.emit('sessionRevoked', username);

    res.json({ success: true, message: 'Password updated successfully' });
  } catch (error) {
    logger.error('Change password error:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};
