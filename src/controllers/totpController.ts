import type { Request, Response } from 'express';
import { findUserByUsername, verifyPassword } from '../models/User.js';
import { recordLoginAuditEvent } from '../services/auditService.js';
import { getBetterAuthRuntimeConfig } from '../services/betterAuthConfig.js';
import { isForwardAuthUser } from '../services/forwardAuthService.js';
import { getDataService } from '../services/services.js';
import {
  completeTotpSetup,
  disableTotpForUser,
  getTotpStatus,
  regenerateRecoveryCodesForUser,
  startTotpSetup,
  verifyTotpLoginChallenge,
} from '../services/totpService.js';
import type { IUser } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { signDashboardToken } from '../utils/userSession.js';

const translate = (req: Request, key: string): string => {
  const t = (req as Request & { t?: (key: string) => string }).t;
  return t ? t(key) : key;
};

const fail = (
  req: Request,
  res: Response,
  status: number,
  key: string,
  extra?: Record<string, unknown>,
): void => {
  res.status(status).json({
    success: false,
    code: key.replace(/^api\.errors\./, ''),
    message: translate(req, key),
    ...extra,
  });
};

const resolveSessionAccount = async (req: Request): Promise<IUser | null> => {
  const request = req as Request & {
    user?: { username?: string; credentialEligible?: boolean };
    bearerKey?: unknown;
    forwardAuthUser?: unknown;
  };
  const sessionUser = request.user;
  if (
    !sessionUser?.username ||
    request.bearerKey ||
    request.forwardAuthUser ||
    sessionUser.credentialEligible === false
  ) {
    return null;
  }
  const user = await findUserByUsername(sessionUser.username);
  return user && !isForwardAuthUser(user) ? user : null;
};

const totpDisabled = async (): Promise<boolean> =>
  (await getBetterAuthRuntimeConfig()).disablePasswordLogin;

const verifyCurrentPassword = async (user: IUser, currentPassword: unknown): Promise<boolean> =>
  typeof currentPassword === 'string' &&
  currentPassword.length > 0 &&
  Boolean(user.password) &&
  (await verifyPassword(currentPassword, user.password));

export const getMyTotpStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const user = await resolveSessionAccount(req);
    if (!user) {
      res.json({
        success: true,
        data: {
          enabled: false,
          available: false,
          createdAt: null,
          lastUsedAt: null,
          recoveryCodesRemaining: 0,
        },
      });
      return;
    }
    const status = await getTotpStatus(user);
    res.json({
      success: true,
      data: {
        ...status,
        available: !(await totpDisabled()),
      },
    });
  } catch (error) {
    logger.error('Failed to get TOTP status:', error);
    fail(req, res, 500, 'api.errors.internalServerError');
  }
};

export const setupMyTotp = async (req: Request, res: Response): Promise<void> => {
  try {
    if (await totpDisabled()) {
      fail(req, res, 403, 'api.errors.password_login_disabled');
      return;
    }
    const user = await resolveSessionAccount(req);
    if (!user) {
      fail(req, res, 403, 'api.errors.totp_unavailable');
      return;
    }
    if (!(await verifyCurrentPassword(user, req.body?.currentPassword))) {
      fail(req, res, 400, 'api.errors.totp_password_invalid');
      return;
    }
    const result = await startTotpSetup(user);
    if (result.status === 'already_enabled') {
      fail(req, res, 400, 'api.errors.totp_already_enabled');
      return;
    }
    res.json({
      success: true,
      secret: result.secret,
      otpauthUri: result.otpauthUri,
      setupToken: result.setupToken,
    });
  } catch (error) {
    logger.error('Failed to start TOTP setup:', error);
    fail(req, res, 500, 'api.errors.internalServerError');
  }
};

export const enableMyTotp = async (req: Request, res: Response): Promise<void> => {
  try {
    if (await totpDisabled()) {
      fail(req, res, 403, 'api.errors.password_login_disabled');
      return;
    }
    const user = await resolveSessionAccount(req);
    if (!user) {
      fail(req, res, 403, 'api.errors.totp_unavailable');
      return;
    }
    const result = await completeTotpSetup(user, req.body?.setupToken, req.body?.code);
    if (result.status !== 'ok') {
      if (result.status === 'invalid_token') fail(req, res, 400, 'api.errors.totp_setup_invalid');
      else if (result.status === 'already_enabled') fail(req, res, 400, 'api.errors.totp_already_enabled');
      else fail(req, res, 400, 'api.errors.totp_code_invalid');
      return;
    }
    res.status(201).json({
      success: true,
      recoveryCodes: result.recoveryCodes,
    });
  } catch (error) {
    logger.error('Failed to enable TOTP:', error);
    fail(req, res, 500, 'api.errors.internalServerError');
  }
};

export const disableMyTotp = async (req: Request, res: Response): Promise<void> => {
  try {
    if (await totpDisabled()) {
      fail(req, res, 403, 'api.errors.password_login_disabled');
      return;
    }
    const user = await resolveSessionAccount(req);
    if (!user) {
      fail(req, res, 403, 'api.errors.totp_unavailable');
      return;
    }
    if (!(await verifyCurrentPassword(user, req.body?.currentPassword))) {
      fail(req, res, 400, 'api.errors.totp_password_invalid');
      return;
    }
    const result = await disableTotpForUser(user, {
      code: req.body?.code,
      recoveryCode: req.body?.recoveryCode,
    });
    if (result.status === 'not_enabled') {
      fail(req, res, 400, 'api.errors.totp_not_enabled');
      return;
    }
    if (result.status === 'locked') {
      fail(req, res, 429, 'api.errors.totp_locked', { lockedUntil: result.lockedUntil });
      return;
    }
    if (result.status === 'invalid') {
      fail(req, res, 400, 'api.errors.totp_code_invalid');
      return;
    }
    res.json({ success: true });
  } catch (error) {
    logger.error('Failed to disable TOTP:', error);
    fail(req, res, 500, 'api.errors.internalServerError');
  }
};

export const regenerateMyRecoveryCodes = async (req: Request, res: Response): Promise<void> => {
  try {
    if (await totpDisabled()) {
      fail(req, res, 403, 'api.errors.password_login_disabled');
      return;
    }
    const user = await resolveSessionAccount(req);
    if (!user) {
      fail(req, res, 403, 'api.errors.totp_unavailable');
      return;
    }
    if (!(await verifyCurrentPassword(user, req.body?.currentPassword))) {
      fail(req, res, 400, 'api.errors.totp_password_invalid');
      return;
    }
    const result = await regenerateRecoveryCodesForUser(user, req.body?.code);
    if (result.status !== 'ok') {
      if (result.status === 'not_enabled') fail(req, res, 400, 'api.errors.totp_not_enabled');
      else if (result.status === 'locked') fail(req, res, 429, 'api.errors.totp_locked', { lockedUntil: result.lockedUntil });
      else fail(req, res, 400, 'api.errors.totp_code_invalid');
      return;
    }
    res.json({
      success: true,
      recoveryCodes: result.recoveryCodes,
    });
  } catch (error) {
    logger.error('Failed to regenerate recovery codes:', error);
    fail(req, res, 500, 'api.errors.internalServerError');
  }
};

export const loginWithTotp = async (req: Request, res: Response): Promise<void> => {
  try {
    if (await totpDisabled()) {
      fail(req, res, 403, 'api.errors.password_login_disabled');
      return;
    }
    const result = await verifyTotpLoginChallenge(req.body?.twoFactorToken, {
      code: req.body?.code,
      recoveryCode: req.body?.recoveryCode,
    });
    if (result.status === 'invalid_challenge') {
      fail(req, res, 401, 'api.errors.totp_challenge_invalid');
      return;
    }
    if (result.status === 'locked') {
      await recordLoginAuditEvent(req, {
        outcome: 'failure',
        reason: 'totp_locked',
        verifiedTargetUsername: result.username,
      });
      fail(req, res, 429, 'api.errors.totp_locked', { lockedUntil: result.lockedUntil });
      return;
    }
    if (result.status === 'invalid_code') {
      await recordLoginAuditEvent(req, {
        outcome: 'failure',
        reason: 'invalid_totp',
        verifiedTargetUsername: result.username,
      });
      fail(req, res, 401, 'api.errors.totp_code_invalid');
      return;
    }

    const token = signDashboardToken(result.user);
    await recordLoginAuditEvent(req, {
      outcome: 'success',
      verifiedUsername: result.user.username,
    });
    res.json({
      success: true,
      message: translate(req, 'api.success.login_successful'),
      token,
      user: {
        username: result.user.username,
        isAdmin: result.user.isAdmin,
        allowStdioInstall: Boolean(result.user.allowStdioInstall),
        permissions: getDataService().getPermissions(result.user),
      },
      isUsingDefaultPassword: result.isUsingDefaultPassword,
      ...(result.recoveryCodesRemaining !== undefined
        ? { recoveryCodesRemaining: result.recoveryCodesRemaining }
        : {}),
    });
  } catch (error) {
    logger.error('Failed to complete TOTP login:', error);
    fail(req, res, 500, 'api.errors.internalServerError');
  }
};
