import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { LessThanOrEqual } from 'typeorm';
import { JWT_SECRET } from '../config/jwt.js';
import { getTotpDao } from '../dao/index.js';
import { getAppDataSource } from '../db/connection.js';
import type { OAuthState } from '../db/entities/OAuthState.js';
import { findUserByUsername } from '../models/User.js';
import type { IUser, UserTotp } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { safeCompare } from '../utils/safeCompare.js';
import {
  buildTotpUri,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  verifyTotpCode,
} from '../utils/totp.js';
import { getUserSessionVersion } from '../utils/userSession.js';
import { isForwardAuthUser } from './forwardAuthService.js';

export const TOTP_MAX_FAILED_ATTEMPTS = 5;
export const TOTP_LOCKOUT_MS = 15 * 60 * 1000;
const TOTP_SETUP_TTL_SECONDS = 10 * 60;
const TOTP_LOGIN_TTL_SECONDS = 5 * 60;
const TOTP_SETUP_AUDIENCE = 'mcphub:totp-setup';
const TOTP_LOGIN_AUDIENCE = 'mcphub:totp-login';

interface SetupTokenClaims {
  jti: string;
  username: string;
  sessionVersion: string;
  encryptedSecret: string;
}

interface LoginChallengeClaims {
  jti: string;
  username: string;
  sessionVersion: string;
  isUsingDefaultPassword: boolean;
}

const setupKey = (): Buffer =>
  crypto.createHmac('sha256', JWT_SECRET).update('mcphub:totp-setup-key').digest();

const loginChallengeKey = (): Buffer =>
  crypto.createHmac('sha256', JWT_SECRET).update('mcphub:totp-login-key').digest();

const consumedTokens = new Map<string, number>();

const markConsumedLocally = (id: string, expiresAtMs: number): boolean => {
  const now = Date.now();
  for (const [key, expiry] of consumedTokens) {
    if (expiry <= now) consumedTokens.delete(key);
  }
  if (consumedTokens.has(id)) return false;
  consumedTokens.set(id, expiresAtMs);
  return true;
};

const markConsumedForReplicas = async (
  kind: 'totp_setup' | 'totp_login',
  id: string,
  expiresAtMs: number,
): Promise<boolean> => {
  const states = getAppDataSource().getRepository<OAuthState>('oauth_state');
  await states.delete({ kind, expiresAt: LessThanOrEqual(new Date()) });
  try {
    await states.insert({
      tokenHash: crypto.createHash('sha256').update(`${kind}:${id}`).digest('hex'),
      kind,
      clientId: 'mcphub-totp',
      payload: {},
      expiresAt: new Date(expiresAtMs),
    });
    return true;
  } catch (error) {
    logger.warn('Refused a TOTP token that was already used', error);
    return false;
  }
};

const consumeTokenId = async (
  kind: 'totp_setup' | 'totp_login',
  id: string,
  expiresAtMs: number,
): Promise<boolean> =>
  isReplicaMode()
    ? markConsumedForReplicas(kind, id, expiresAtMs)
    : markConsumedLocally(`${kind}:${id}`, expiresAtMs);

export const getTotpStatus = async (user: IUser) => {
  const record = await getTotpDao().findByUsername(user.username);
  return {
    enabled: Boolean(record),
    createdAt: record?.createdAt ?? null,
    lastUsedAt: record?.lastUsedAt ?? null,
    recoveryCodesRemaining: record ? record.recoveryCodeHashes.length : 0,
  };
};

export const startTotpSetup = async (
  user: IUser,
): Promise<
  | { status: 'already_enabled' }
  | { status: 'ok'; secret: string; otpauthUri: string; setupToken: string }
> => {
  const existing = await getTotpDao().findByUsername(user.username);
  if (existing) {
    return { status: 'already_enabled' };
  }
  const secret = generateTotpSecret();
  const otpauthUri = buildTotpUri({ secret, username: user.username });
  const claims: SetupTokenClaims = {
    jti: crypto.randomUUID(),
    username: user.username,
    sessionVersion: getUserSessionVersion(user),
    encryptedSecret: encryptTotpSecret(user.username, secret),
  };
  const setupToken = jwt.sign(claims, setupKey(), {
    algorithm: 'HS256',
    audience: TOTP_SETUP_AUDIENCE,
    expiresIn: TOTP_SETUP_TTL_SECONDS,
  });
  return { status: 'ok', secret, otpauthUri, setupToken };
};

export const completeTotpSetup = async (
  user: IUser,
  setupToken: unknown,
  code: unknown,
): Promise<
  | { status: 'ok'; recoveryCodes: string[] }
  | { status: 'already_enabled' | 'invalid_token' | 'invalid_code' }
> => {
  if (typeof setupToken !== 'string' || !setupToken) {
    return { status: 'invalid_token' };
  }
  let payload: string | jwt.JwtPayload;
  try {
    payload = jwt.verify(setupToken, setupKey(), {
      algorithms: ['HS256'],
      audience: TOTP_SETUP_AUDIENCE,
    });
  } catch {
    return { status: 'invalid_token' };
  }
  if (
    typeof payload !== 'object' ||
    typeof payload.jti !== 'string' ||
    payload.username !== user.username ||
    typeof payload.sessionVersion !== 'string' ||
    typeof payload.encryptedSecret !== 'string' ||
    !safeCompare(payload.sessionVersion, getUserSessionVersion(user))
  ) {
    return { status: 'invalid_token' };
  }

  const dao = getTotpDao();
  if (await dao.findByUsername(user.username)) {
    return { status: 'already_enabled' };
  }

  let secret: string;
  try {
    secret = decryptTotpSecret(user.username, payload.encryptedSecret);
  } catch {
    return { status: 'invalid_token' };
  }

  const verification = verifyTotpCode(secret, code);
  if (!verification.valid) {
    return { status: 'invalid_code' };
  }

  const expiresAtMs = ((payload.exp as number | undefined) ?? 0) * 1000;
  const fresh = await consumeTokenId('totp_setup', payload.jti, expiresAtMs);
  if (!fresh) {
    return { status: 'invalid_token' };
  }

  const recoveryCodes = generateRecoveryCodes();
  const nowIso = new Date().toISOString();
  const record: UserTotp = {
    username: user.username,
    secret: payload.encryptedSecret,
    recoveryCodeHashes: recoveryCodes.map(hashRecoveryCode),
    lastUsedStep: verification.timeStep,
    failedAttempts: 0,
    lockedUntil: null,
    sessionVersion: getUserSessionVersion(user),
    createdAt: nowIso,
    lastUsedAt: nowIso,
  };
  await dao.save(record);
  return { status: 'ok', recoveryCodes };
};

export const issueTotpLoginChallenge = (
  user: IUser,
  isUsingDefaultPassword: boolean,
): string => {
  const claims: LoginChallengeClaims = {
    jti: crypto.randomUUID(),
    username: user.username,
    sessionVersion: getUserSessionVersion(user),
    isUsingDefaultPassword,
  };
  return jwt.sign(claims, loginChallengeKey(), {
    algorithm: 'HS256',
    audience: TOTP_LOGIN_AUDIENCE,
    expiresIn: TOTP_LOGIN_TTL_SECONDS,
  });
};

const getActiveLockout = (record: UserTotp, nowMs: number): string | null => {
  if (!record.lockedUntil) return null;
  const lockMs = Date.parse(record.lockedUntil);
  return Number.isFinite(lockMs) && lockMs > nowMs ? record.lockedUntil : null;
};

export type TotpVerificationResult =
  | { status: 'ok'; method: 'totp' | 'recovery'; recoveryCodesRemaining?: number }
  | { status: 'locked'; lockedUntil: string }
  | { status: 'invalid' | 'not_enabled' };

export const verifyTotpForUser = async (
  user: IUser,
  input: { code?: unknown; recoveryCode?: unknown },
  nowMs = Date.now(),
): Promise<TotpVerificationResult> => {
  const dao = getTotpDao();
  const record = await dao.findByUsername(user.username);
  if (!record) {
    return { status: 'not_enabled' };
  }

  const activeLock = getActiveLockout(record, nowMs);
  if (activeLock) {
    return { status: 'locked', lockedUntil: activeLock };
  }

  const nowIso = new Date(nowMs).toISOString();

  if (typeof input.code === 'string' && input.code.trim() !== '') {
    let secret: string;
    try {
      secret = decryptTotpSecret(user.username, record.secret);
    } catch (error) {
      logger.error('Failed to decrypt TOTP secret:', error);
      return { status: 'invalid' };
    }
    const verification = verifyTotpCode(secret, input.code, { nowMs });
    if (verification.valid) {
      const consumed = await dao.consumeTotpStep(user.username, verification.timeStep, nowIso);
      if (consumed) {
        return { status: 'ok', method: 'totp' };
      }
      // Same time-step replay: count against failure budget without leaking details.
    }
    const failure = await dao.recordFailedAttempt(
      user.username,
      TOTP_MAX_FAILED_ATTEMPTS,
      TOTP_LOCKOUT_MS,
      nowMs,
    );
    if (failure.lockedUntil) {
      return { status: 'locked', lockedUntil: failure.lockedUntil };
    }
    return { status: 'invalid' };
  }

  if (typeof input.recoveryCode === 'string' && input.recoveryCode.trim() !== '') {
    const hash = hashRecoveryCode(input.recoveryCode);
    const result = await dao.consumeRecoveryCode(user.username, hash, nowIso);
    if (result.consumed) {
      return { status: 'ok', method: 'recovery', recoveryCodesRemaining: result.remaining };
    }
    const failure = await dao.recordFailedAttempt(
      user.username,
      TOTP_MAX_FAILED_ATTEMPTS,
      TOTP_LOCKOUT_MS,
      nowMs,
    );
    if (failure.lockedUntil) {
      return { status: 'locked', lockedUntil: failure.lockedUntil };
    }
    return { status: 'invalid' };
  }

  return { status: 'invalid' };
};

export type TotpLoginChallengeResult =
  | {
      status: 'ok';
      user: IUser;
      isUsingDefaultPassword: boolean;
      method: 'totp' | 'recovery';
      recoveryCodesRemaining?: number;
    }
  | { status: 'locked'; username: string; lockedUntil: string }
  | { status: 'invalid_code'; username: string }
  | { status: 'invalid_challenge' };

export const verifyTotpLoginChallenge = async (
  twoFactorToken: unknown,
  input: { code?: unknown; recoveryCode?: unknown },
): Promise<TotpLoginChallengeResult> => {
  if (typeof twoFactorToken !== 'string' || !twoFactorToken) {
    return { status: 'invalid_challenge' };
  }
  let payload: string | jwt.JwtPayload;
  try {
    payload = jwt.verify(twoFactorToken, loginChallengeKey(), {
      algorithms: ['HS256'],
      audience: TOTP_LOGIN_AUDIENCE,
    });
  } catch {
    return { status: 'invalid_challenge' };
  }
  if (
    typeof payload !== 'object' ||
    typeof payload.jti !== 'string' ||
    typeof payload.username !== 'string' ||
    typeof payload.sessionVersion !== 'string'
  ) {
    return { status: 'invalid_challenge' };
  }

  const user = await findUserByUsername(payload.username);
  if (
    !user ||
    user.disabled ||
    isForwardAuthUser(user) ||
    !safeCompare(getUserSessionVersion(user), payload.sessionVersion)
  ) {
    return { status: 'invalid_challenge' };
  }

  const verification = await verifyTotpForUser(user, input);
  if (verification.status !== 'ok') {
    if (verification.status === 'not_enabled') return { status: 'invalid_challenge' };
    if (verification.status === 'locked') {
      return { status: 'locked', username: user.username, lockedUntil: verification.lockedUntil };
    }
    return { status: 'invalid_code', username: user.username };
  }

  const expiresAtMs = ((payload.exp as number | undefined) ?? 0) * 1000;
  const fresh = await consumeTokenId('totp_login', payload.jti, expiresAtMs);
  if (!fresh) {
    return { status: 'invalid_challenge' };
  }

  return {
    status: 'ok',
    user,
    isUsingDefaultPassword: Boolean(payload.isUsingDefaultPassword),
    method: verification.method,
    recoveryCodesRemaining: verification.recoveryCodesRemaining,
  };
};

export const disableTotpForUser = async (
  user: IUser,
  input: { code?: unknown; recoveryCode?: unknown },
): Promise<
  | { status: 'ok' }
  | { status: 'not_enabled' | 'invalid' }
  | { status: 'locked'; lockedUntil: string }
> => {
  const result = await verifyTotpForUser(user, input);
  if (result.status !== 'ok') {
    return result;
  }
  await getTotpDao().deleteByUsername(user.username);
  return { status: 'ok' };
};

export const regenerateRecoveryCodesForUser = async (
  user: IUser,
  code: unknown,
): Promise<
  | { status: 'ok'; recoveryCodes: string[] }
  | { status: 'not_enabled' | 'invalid' }
  | { status: 'locked'; lockedUntil: string }
> => {
  const result = await verifyTotpForUser(user, { code });
  if (result.status !== 'ok') {
    return result;
  }
  const recoveryCodes = generateRecoveryCodes();
  const updated = await getTotpDao().replaceRecoveryCodes(
    user.username,
    recoveryCodes.map(hashRecoveryCode),
  );
  if (!updated) {
    return { status: 'not_enabled' };
  }
  return { status: 'ok', recoveryCodes };
};
