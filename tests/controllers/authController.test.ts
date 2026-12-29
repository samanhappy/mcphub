import { Request, Response } from 'express';
import { jest } from '@jest/globals';
import type { IUser } from '../../src/types/index.js';
import type { RecordLoginAuditInput } from '../../src/services/auditService.js';
import { logger } from '../../src/utils/logger.js';

const createUserMock = jest.fn<(userData: IUser) => Promise<IUser | null>>();
const findUserByUsernameMock = jest.fn<(username: string) => Promise<IUser | undefined>>();
const lookupUserByUsernameMock = jest.fn<(username: string) => Promise<IUser | undefined>>();
const verifyPasswordMock = jest.fn<(plain: string, hashed: string) => Promise<boolean>>();
const getBetterAuthRuntimeConfigMock = jest.fn<() => Promise<{ disablePasswordLogin: boolean }>>();
const recordLoginAuditEventMock = jest.fn<
  (req: Request, input: RecordLoginAuditInput) => Promise<{ id: string } | null>
>();
const signDashboardTokenMock = jest.fn<(user: IUser) => string>();

jest.mock('../../src/utils/userSession.js', () => {
  const actual = jest.requireActual<typeof import('../../src/utils/userSession.js')>(
    '../../src/utils/userSession.js',
  );
  return {
    ...actual,
    signDashboardToken: (user: IUser) => signDashboardTokenMock(user),
  };
});

jest.mock('../../src/models/User.js', () => ({
  createUser: createUserMock,
  findUserByUsername: findUserByUsernameMock,
  lookupUserByUsername: lookupUserByUsernameMock,
  verifyPassword: verifyPasswordMock,
  updateUserPassword: jest.fn(),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({
    getPermissions: jest.fn(() => ['']),
  })),
}));

jest.mock('../../src/config/jwt.js', () => ({
  JWT_SECRET: 'test-secret',
}));

jest.mock('../../src/utils/passwordValidation.js', () => ({
  validatePasswordStrength: jest.fn(() => ({ isValid: true, errors: [] })),
  isDefaultPassword: jest.fn(() => false),
}));

jest.mock('../../src/utils/version.js', () => ({
  getPackageVersion: jest.fn(() => 'dev'),
}));

jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: getBetterAuthRuntimeConfigMock,
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getSystemConfigDao: () => ({ get: async () => ({ auth: { allowRegistration: true } }) }),
}));

jest.mock('../../src/services/registrationService.js', () => ({
  isRegistrationUsernameReserved: async () => false,
}));

jest.mock('../../src/services/auditService.js', () => {
  const actual = jest.requireActual<typeof import('../../src/services/auditService.js')>(
    '../../src/services/auditService.js',
  );
  return {
    extractSafeAuditErrorCode: actual.extractSafeAuditErrorCode,
    recordLoginAuditEvent: (req: Request, input: RecordLoginAuditInput) =>
      recordLoginAuditEventMock(req, input),
  };
});

import { login, register, getCurrentUser } from '../../src/controllers/authController.js';

const realUserSession = jest.requireActual<typeof import('../../src/utils/userSession.js')>(
  '../../src/utils/userSession.js',
);

beforeEach(() => {
  signDashboardTokenMock.mockImplementation((user: IUser) =>
    realUserSession.signDashboardToken(user),
  );
  recordLoginAuditEventMock.mockResolvedValue(null);
});

describe('authController.register', () => {
  beforeEach(() => {
    getBetterAuthRuntimeConfigMock.mockResolvedValue({ disablePasswordLogin: false });
  });
  it.each(['.', '..', 'a/b', 'a?b', 'a#b', 123])(
    'rejects invalid registration username %j',
    async (username) => {
      createUserMock.mockClear();
      const req = {
        body: { username, password: 'secret123' },
        t: (value: string) => value,
      } as unknown as Request;
      const status = jest.fn(() => ({ json: jest.fn() }));
      await register(req, { status } as unknown as Response);
      expect(status).toHaveBeenCalledWith(400);
      expect(createUserMock).not.toHaveBeenCalled();
    },
  );

  it('forces self-registration to create a non-admin user', async () => {
    createUserMock.mockResolvedValue({
      username: 'alice',
      password: 'secret123',
      isAdmin: false,
    });

    const req = {
      body: {
        username: 'alice',
        password: 'secret123',
        isAdmin: true,
      },
      t: (value: string) => value,
    } as unknown as Request;

    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    const res = {
      json,
      status,
    } as unknown as Response;

    await register(req, res);

    expect(createUserMock).toHaveBeenCalledWith({
      username: 'alice',
      password: 'secret123',
      isAdmin: false,
    });
  });
});

describe('authController.login with password login disabled', () => {
  const callLogin = async () => {
    const req = {
      body: { username: 'admin', password: 'secret123' },
      t: (value: string) => value,
    } as unknown as Request;
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    await login(req, { json, status } as unknown as Response);
    return { json, status };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    lookupUserByUsernameMock.mockResolvedValue(undefined);
    recordLoginAuditEventMock.mockResolvedValue(null);
  });

  it('refuses the login with 403 before looking the user up', async () => {
    getBetterAuthRuntimeConfigMock.mockResolvedValue({ disablePasswordLogin: true });

    const { json, status } = await callLogin();

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      success: false,
      message: 'api.errors.password_login_disabled',
    });
    expect(lookupUserByUsernameMock).not.toHaveBeenCalled();
  });

  it('checks the credentials as before when it is not disabled', async () => {
    getBetterAuthRuntimeConfigMock.mockResolvedValue({ disablePasswordLogin: false });

    const { status } = await callLogin();

    expect(lookupUserByUsernameMock).toHaveBeenCalledWith('admin');
    expect(status).toHaveBeenCalledWith(401);
  });
});

describe('authController.getCurrentUser', () => {
  it('exposes allowStdioInstall on the current user response', () => {
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    getCurrentUser(
      {
        user: { username: 'alice', isAdmin: false, allowStdioInstall: true },
      } as unknown as Request,
      { json, status } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        user: expect.objectContaining({
          username: 'alice',
          isAdmin: false,
          allowStdioInstall: true,
        }),
      }),
    );
  });
});

describe('authController.getCurrentUser auth method', () => {
  it('reports how the current request authenticated', () => {
    const json = jest.fn();
    getCurrentUser(
      { user: { username: 'alice', isAdmin: true }, authVia: 'sso' } as unknown as Request,
      { json, status: jest.fn(() => ({ json })) } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ authVia: 'sso' }) }),
    );
  });
});

describe('authController.login audit trail', () => {
  const callLoginWithBody = async (body: Record<string, unknown>) => {
    const req = {
      body,
      ip: '127.0.0.1',
      requestId: 'req-auth-unit',
      t: (value: string) => value,
    } as unknown as Request;
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    await login(req, { json, status } as unknown as Response);
    return { req, json, status };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    getBetterAuthRuntimeConfigMock.mockResolvedValue({ disablePasswordLogin: false });
    signDashboardTokenMock.mockImplementation((user: IUser) =>
      realUserSession.signDashboardToken(user),
    );
    recordLoginAuditEventMock.mockResolvedValue({ id: '1' });
  });

  it('records success audit after JWT signing and before sending token using exact DB username', async () => {
    const order: string[] = [];
    lookupUserByUsernameMock.mockResolvedValue({
      username: ' alice ',
      password: '$2b$10$hashedpassword',
      isAdmin: false,
      disabled: false,
    });
    verifyPasswordMock.mockResolvedValue(true);
    signDashboardTokenMock.mockImplementation(() => {
      order.push('jwt.sign');
      return 'signed-jwt-token';
    });
    recordLoginAuditEventMock.mockImplementation(async () => {
      order.push('audit.record');
      return { id: '42' };
    });

    const req = {
      body: { username: ' alice ', password: 'correct-password' },
      ip: '127.0.0.1',
      requestId: 'req-order',
      t: (value: string) => value,
    } as unknown as Request;
    const json = jest.fn(() => {
      order.push('res.json');
    });
    const status = jest.fn(() => ({ json }));

    await login(req, { json, status } as unknown as Response);

    expect(order).toEqual(['jwt.sign', 'audit.record', 'res.json']);
    expect(recordLoginAuditEventMock).toHaveBeenCalledTimes(1);
    expect(recordLoginAuditEventMock).toHaveBeenCalledWith(req, {
      outcome: 'success',
      verifiedUsername: ' alice ',
    });
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        token: 'signed-jwt-token',
      }),
    );
  });

  it('returns identical 401 and records safe failure targets across unknown, mistyped-credential, disabled, wrong-password, and lookup errors', async () => {
    // 1. Unknown user (never passes submitted username to audit)
    lookupUserByUsernameMock.mockResolvedValueOnce(undefined);
    const unknownRes = await callLoginWithBody({ username: 'nobody', password: 'secret' });
    expect(unknownRes.status).toHaveBeenCalledWith(401);
    expect(unknownRes.json).toHaveBeenCalledWith({
      success: false,
      message: 'api.errors.invalid_credentials',
    });
    expect(recordLoginAuditEventMock).toHaveBeenLastCalledWith(unknownRes.req, {
      outcome: 'failure',
      reason: 'unknown_user',
    });

    // 2. Mistyped credential / overlong string in username field
    const mistypedToken = `sk-secret-${'x'.repeat(500)}`;
    lookupUserByUsernameMock.mockResolvedValueOnce(undefined);
    const mistypedRes = await callLoginWithBody({ username: mistypedToken, password: 'secret' });
    expect(mistypedRes.status).toHaveBeenCalledWith(401);
    expect(recordLoginAuditEventMock).toHaveBeenLastCalledWith(mistypedRes.req, {
      outcome: 'failure',
      reason: 'unknown_user',
    });

    // 3. Disabled user (uses verified DB username)
    lookupUserByUsernameMock.mockResolvedValueOnce({
      username: 'bob',
      password: '$2b$10$hashedpassword',
      disabled: true,
    });
    const disabledRes = await callLoginWithBody({ username: 'bob', password: 'secret' });
    expect(disabledRes.status).toHaveBeenCalledWith(401);
    expect(recordLoginAuditEventMock).toHaveBeenLastCalledWith(disabledRes.req, {
      outcome: 'failure',
      reason: 'account_disabled',
      verifiedTargetUsername: 'bob',
    });

    // 4. Wrong password (uses verified DB username)
    lookupUserByUsernameMock.mockResolvedValueOnce({
      username: 'alice',
      password: '$2b$10$hashedpassword',
      disabled: false,
    });
    verifyPasswordMock.mockResolvedValueOnce(false);
    const badPwRes = await callLoginWithBody({ username: 'alice', password: 'wrong' });
    expect(badPwRes.status).toHaveBeenCalledWith(401);
    expect(recordLoginAuditEventMock).toHaveBeenLastCalledWith(badPwRes.req, {
      outcome: 'failure',
      reason: 'invalid_password',
      verifiedTargetUsername: 'alice',
    });

    // 5. DB lookup failure (must not be logged as unknown_user and must sanitize error logs)
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      lookupUserByUsernameMock.mockRejectedValueOnce(
        Object.assign(new Error('query failed for user=sensitive_db_user'), { code: '42501' }),
      );
      const lookupErrRes = await callLoginWithBody({
        username: 'sensitive_db_user',
        password: 'secret',
      });
      expect(lookupErrRes.status).toHaveBeenCalledWith(401);
      expect(lookupErrRes.json).toHaveBeenCalledWith({
        success: false,
        message: 'api.errors.invalid_credentials',
      });
      expect(recordLoginAuditEventMock).toHaveBeenLastCalledWith(lookupErrRes.req, {
        outcome: 'failure',
        reason: 'lookup_error',
      });
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('sensitive_db_user');
      expect(JSON.stringify(errorSpy.mock.calls)).toContain('42501');
    } finally {
      errorSpy.mockRestore();
    }

    expect(recordLoginAuditEventMock).toHaveBeenCalledTimes(5);
  });

  it('does not record login success when JWT signing fails', async () => {
    lookupUserByUsernameMock.mockResolvedValue({
      username: 'alice',
      password: '$2b$10$hashedpassword',
      isAdmin: false,
      disabled: false,
    });
    verifyPasswordMock.mockResolvedValue(true);

    signDashboardTokenMock.mockImplementationOnce(() => {
      throw new Error('sync signing failure');
    });
    const failRes = await callLoginWithBody({ username: 'alice', password: 'correct' });
    expect(failRes.status).toHaveBeenCalledWith(500);
    expect(recordLoginAuditEventMock).not.toHaveBeenCalled();
  });

  it('preserves login response when audit write returns null (degraded/failed/file-mode)', async () => {
    lookupUserByUsernameMock.mockResolvedValue({
      username: 'alice',
      password: '$2b$10$hashedpassword',
      isAdmin: false,
      disabled: false,
    });
    verifyPasswordMock.mockResolvedValue(true);
    recordLoginAuditEventMock.mockResolvedValue(null);

    const okRes = await callLoginWithBody({ username: 'alice', password: 'correct' });
    expect(okRes.status).not.toHaveBeenCalled();
    expect(okRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        token: expect.any(String),
      }),
    );

    verifyPasswordMock.mockResolvedValue(false);
    const failRes = await callLoginWithBody({ username: 'alice', password: 'wrong' });
    expect(failRes.status).toHaveBeenCalledWith(401);
  });
});
