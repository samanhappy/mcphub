import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { JsonFileDaoFactory, getTotpDao, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { auth } from '../../src/middlewares/auth.js';
import {
  disableMyTotp,
  enableMyTotp,
  getMyTotpStatus,
  loginWithTotp,
  regenerateMyRecoveryCodes,
  setupMyTotp,
} from '../../src/controllers/totpController.js';
import { login } from '../../src/controllers/authController.js';
import { deleteUser } from '../../src/services/userService.js';
import { createUser } from '../../src/models/User.js';
import * as betterAuthConfig from '../../src/services/betterAuthConfig.js';
import { clearSettingsCache } from '../../src/config/index.js';
import { resolveJwtUser } from '../../src/utils/userSession.js';
import { generateTotpCode, generateTotpCodeForStep } from '../../src/utils/totp.js';
import { resetForwardAuthStateForTests } from '../../src/services/forwardAuthService.js';
import type { McpSettings } from '../../src/types/index.js';

jest.mock('../../src/services/mcpService.js', () => ({ updateServerInfoVisibility: jest.fn() }));

const SYSTEM_KEY = 'system-key-0123456789abcdef';

let directory: string;
let app: express.Express;
const originalEnv = {
  path: process.env.MCPHUB_SETTING_PATH,
  useDb: process.env.USE_DB,
};

const writeSettings = async () => {
  const settings: McpSettings = {
    mcpServers: {},
    users: [
      { username: 'admin', password: await bcrypt.hash('admin-pass-1!', 4), isAdmin: true },
      { username: 'alice', password: await bcrypt.hash('alice-pass-1!', 4), isAdmin: false },
      { username: 'bob', password: await bcrypt.hash('bob-pass-1!', 4), isAdmin: false },
    ],
    groups: [],
    bearerKeys: [
      {
        id: 'system-key',
        name: 'system',
        token: SYSTEM_KEY,
        enabled: true,
        accessType: 'all',
        kind: 'system',
      },
    ],
    systemConfig: {
      routing: {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth: true,
        skipAuth: false,
      },
    },
  };
  fs.writeFileSync(process.env.MCPHUB_SETTING_PATH!, JSON.stringify(settings));
  fs.rmSync(`${process.env.MCPHUB_SETTING_PATH}.totp.json`, { force: true });
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
};

const passwordLogin = async (username: string, password: string) =>
  request(app).post('/api/auth/login').send({ username, password });

const enrollTotp = async (token: string, password: string) => {
  const setupRes = await request(app)
    .post('/api/auth/totp/setup')
    .set('x-auth-token', token)
    .send({ currentPassword: password });
  expect(setupRes.status).toBe(200);
  expect(setupRes.body.secret).toBeTruthy();
  expect(setupRes.body.otpauthUri).toContain('otpauth://totp/MCPHub:');
  expect(setupRes.body.setupToken).toBeTruthy();

  const code = generateTotpCode(setupRes.body.secret);
  const enableRes = await request(app)
    .post('/api/auth/totp/enable')
    .set('x-auth-token', token)
    .send({ setupToken: setupRes.body.setupToken, code });
  expect(enableRes.status).toBe(201);
  expect(enableRes.body.recoveryCodes).toHaveLength(10);
  return {
    secret: setupRes.body.secret as string,
    setupToken: setupRes.body.setupToken as string,
    enrollmentCode: code,
    recoveryCodes: enableRes.body.recoveryCodes as string[],
  };
};

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-totp-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  process.env.USE_DB = 'false';

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { t: (k: string) => string }).t = (k: string) => k;
    next();
  });
  app.post('/api/auth/login', login);
  app.post('/api/auth/totp/login', loginWithTotp);
  app.get('/api/auth/totp/status', auth, getMyTotpStatus);
  app.post('/api/auth/totp/setup', auth, setupMyTotp);
  app.post('/api/auth/totp/enable', auth, enableMyTotp);
  app.post('/api/auth/totp/disable', auth, disableMyTotp);
  app.post('/api/auth/totp/recovery-codes/regenerate', auth, regenerateMyRecoveryCodes);
});

beforeEach(async () => {
  jest.restoreAllMocks();
  resetForwardAuthStateForTests();
  await writeSettings();
});

afterAll(() => {
  if (originalEnv.path === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = originalEnv.path;
  if (originalEnv.useDb === undefined) delete process.env.USE_DB;
  else process.env.USE_DB = originalEnv.useDb;
  clearSettingsCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('TOTP 2FA authentication', () => {
  it('preserves existing password login when 2FA is not enabled', async () => {
    const res = await passwordLogin('alice', 'alice-pass-1!');
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect(res.body.requiresTwoFactor).toBeUndefined();
    expect((await resolveJwtUser(res.body.token))?.username).toBe('alice');
  });

  it('requires current password before starting TOTP setup', async () => {
    const loginRes = await passwordLogin('alice', 'alice-pass-1!');
    const token = loginRes.body.token;

    const badPass = await request(app)
      .post('/api/auth/totp/setup')
      .set('x-auth-token', token)
      .send({ currentPassword: 'wrong-password' });
    expect(badPass.status).toBe(400);
    expect(badPass.body.code).toBe('totp_password_invalid');
  });

  it('enrolls TOTP, requires second factor on login, and rejects challenge tokens as JWTs', async () => {
    const initialLogin = await passwordLogin('alice', 'alice-pass-1!');
    const { secret, setupToken } = await enrollTotp(initialLogin.body.token, 'alice-pass-1!');

    // Setup token cannot be reused
    const reuseSetup = await request(app)
      .post('/api/auth/totp/enable')
      .set('x-auth-token', initialLogin.body.token)
      .send({ setupToken, code: generateTotpCode(secret) });
    expect(reuseSetup.status).toBe(400);

    // Status reflects enabled
    const statusRes = await request(app)
      .get('/api/auth/totp/status')
      .set('x-auth-token', initialLogin.body.token);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.enabled).toBe(true);
    expect(statusRes.body.data.available).toBe(true);
    expect(statusRes.body.data.recoveryCodesRemaining).toBe(10);

    // Password login now returns a twoFactorToken and NO session token
    const step1 = await passwordLogin('alice', 'alice-pass-1!');
    expect(step1.status).toBe(200);
    expect(step1.body.requiresTwoFactor).toBe(true);
    expect(step1.body.token).toBeUndefined();
    expect(step1.body.twoFactorToken).toBeTruthy();

    // Challenge token is NOT accepted as a dashboard JWT
    expect(await resolveJwtUser(step1.body.twoFactorToken)).toBeNull();

    // Advance one time-step from enrollment so we don't collide with enrollment step
    const nextStep = Math.floor(Date.now() / 1000 / 30) + 1;
    const validCode = generateTotpCodeForStep(secret, nextStep);
    const step2 = await request(app).post('/api/auth/totp/login').send({
      twoFactorToken: step1.body.twoFactorToken,
      code: validCode,
    });
    expect(step2.status).toBe(200);
    expect(step2.body.token).toBeTruthy();
    expect((await resolveJwtUser(step2.body.token))?.username).toBe('alice');

    // Reusing the same challenge token fails
    const replayChallenge = await request(app).post('/api/auth/totp/login').send({
      twoFactorToken: step1.body.twoFactorToken,
      code: validCode,
    });
    expect(replayChallenge.status).toBe(401);
  });

  it('prevents same-step TOTP replay across concurrent login attempts', async () => {
    const initialLogin = await passwordLogin('alice', 'alice-pass-1!');
    const { secret } = await enrollTotp(initialLogin.body.token, 'alice-pass-1!');

    const [c1, c2] = await Promise.all([
      passwordLogin('alice', 'alice-pass-1!'),
      passwordLogin('alice', 'alice-pass-1!'),
    ]);
    const nextStep = Math.floor(Date.now() / 1000 / 30) + 1;
    const code = generateTotpCodeForStep(secret, nextStep);

    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/auth/totp/login')
        .send({ twoFactorToken: c1.body.twoFactorToken, code }),
      request(app)
        .post('/api/auth/totp/login')
        .send({ twoFactorToken: c2.body.twoFactorToken, code }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 401]);
  });

  it('supports inline totpCode on POST /api/auth/login for CLI parity', async () => {
    const initialLogin = await passwordLogin('alice', 'alice-pass-1!');
    const { secret } = await enrollTotp(initialLogin.body.token, 'alice-pass-1!');

    const nextStep = Math.floor(Date.now() / 1000 / 30) + 1;
    const code = generateTotpCodeForStep(secret, nextStep);

    const cliLogin = await request(app).post('/api/auth/login').send({
      username: 'alice',
      password: 'alice-pass-1!',
      totpCode: code,
    });
    expect(cliLogin.status).toBe(200);
    expect(cliLogin.body.token).toBeTruthy();
  });

  it('consumes single-use recovery codes and supports regeneration', async () => {
    const initialLogin = await passwordLogin('alice', 'alice-pass-1!');
    const token = initialLogin.body.token;
    const { secret, recoveryCodes } = await enrollTotp(token, 'alice-pass-1!');

    const step1 = await passwordLogin('alice', 'alice-pass-1!');
    const recoveryLogin = await request(app).post('/api/auth/totp/login').send({
      twoFactorToken: step1.body.twoFactorToken,
      recoveryCode: recoveryCodes[0],
    });
    expect(recoveryLogin.status).toBe(200);
    expect(recoveryLogin.body.token).toBeTruthy();
    expect(recoveryLogin.body.recoveryCodesRemaining).toBe(9);

    // Same recovery code cannot be used again
    const step2 = await passwordLogin('alice', 'alice-pass-1!');
    const reuseRecovery = await request(app).post('/api/auth/totp/login').send({
      twoFactorToken: step2.body.twoFactorToken,
      recoveryCode: recoveryCodes[0],
    });
    expect(reuseRecovery.status).toBe(401);

    // Regenerate recovery codes requires currentPassword + valid TOTP code
    const nextStep = Math.floor(Date.now() / 1000 / 30) + 1;
    const regen = await request(app)
      .post('/api/auth/totp/recovery-codes/regenerate')
      .set('x-auth-token', token)
      .send({
        currentPassword: 'alice-pass-1!',
        code: generateTotpCodeForStep(secret, nextStep),
      });
    expect(regen.status).toBe(200);
    expect(regen.body.recoveryCodes).toHaveLength(10);

    // Old unused recovery code is now invalid
    const step3 = await passwordLogin('alice', 'alice-pass-1!');
    const oldRecovery = await request(app).post('/api/auth/totp/login').send({
      twoFactorToken: step3.body.twoFactorToken,
      recoveryCode: recoveryCodes[1],
    });
    expect(oldRecovery.status).toBe(401);
  });

  it('locks out verification temporarily after repeated failed attempts', async () => {
    const initialLogin = await passwordLogin('alice', 'alice-pass-1!');
    const { secret } = await enrollTotp(initialLogin.body.token, 'alice-pass-1!');
    const step1 = await passwordLogin('alice', 'alice-pass-1!');

    for (let i = 0; i < 4; i += 1) {
      const attempt = await request(app).post('/api/auth/totp/login').send({
        twoFactorToken: step1.body.twoFactorToken,
        code: '000000',
      });
      expect(attempt.status).toBe(401);
    }

    const fifth = await request(app).post('/api/auth/totp/login').send({
      twoFactorToken: step1.body.twoFactorToken,
      code: '000000',
    });
    expect(fifth.status).toBe(429);
    expect(fifth.body.code).toBe('totp_locked');

    // Even a valid code is rejected while locked
    const nextStep = Math.floor(Date.now() / 1000 / 30) + 1;
    const whileLocked = await request(app).post('/api/auth/totp/login').send({
      twoFactorToken: step1.body.twoFactorToken,
      code: generateTotpCodeForStep(secret, nextStep),
    });
    expect(whileLocked.status).toBe(429);
  });

  it('disables 2FA only with password and second factor, and cleans up on user deletion', async () => {
    const initialLogin = await passwordLogin('alice', 'alice-pass-1!');
    const token = initialLogin.body.token;
    const { secret } = await enrollTotp(token, 'alice-pass-1!');

    const badDisable = await request(app)
      .post('/api/auth/totp/disable')
      .set('x-auth-token', token)
      .send({ currentPassword: 'alice-pass-1!', code: '000000' });
    expect(badDisable.status).toBe(400);

    const nextStep = Math.floor(Date.now() / 1000 / 30) + 1;
    const goodDisable = await request(app)
      .post('/api/auth/totp/disable')
      .set('x-auth-token', token)
      .send({
        currentPassword: 'alice-pass-1!',
        code: generateTotpCodeForStep(secret, nextStep),
      });
    expect(goodDisable.status).toBe(200);

    // Password-only login works again
    const plainLogin = await passwordLogin('alice', 'alice-pass-1!');
    expect(plainLogin.status).toBe(200);
    expect(plainLogin.body.token).toBeTruthy();

    // Re-enroll bob and delete bob -> TOTP record is removed so recreated bob has no 2FA
    const bobLogin = await passwordLogin('bob', 'bob-pass-1!');
    await enrollTotp(bobLogin.body.token, 'bob-pass-1!');
    expect(await getTotpDao().findByUsername('bob')).not.toBeNull();

    await deleteUser('bob');
    expect(await getTotpDao().findByUsername('bob')).toBeNull();

    await createUser({ username: 'bob', password: 'bob-new-pass-1!', isAdmin: false });
    const recreatedLogin = await passwordLogin('bob', 'bob-new-pass-1!');
    expect(recreatedLogin.status).toBe(200);
    expect(recreatedLogin.body.token).toBeTruthy();
  });

  it('refuses TOTP management via bearer key and honors disablePasswordLogin', async () => {
    const bearerRes = await request(app)
      .post('/api/auth/totp/setup')
      .set('Authorization', `Bearer ${SYSTEM_KEY}`)
      .send({ currentPassword: 'admin-pass-1!' });
    expect(bearerRes.status).toBe(403);

    jest.spyOn(betterAuthConfig, 'getBetterAuthRuntimeConfig').mockResolvedValue({
      enabled: true,
      basePath: '/api/better-auth',
      disablePasswordLogin: true,
      providers: {},
    });

    const loginRes = await request(app)
      .post('/api/auth/totp/login')
      .send({ twoFactorToken: 'anything', code: '123456' });
    expect(loginRes.status).toBe(403);
  });
});
