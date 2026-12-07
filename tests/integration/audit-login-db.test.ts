import express from 'express';
import { check } from 'express-validator';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AuditEvent, SystemConfig, User } from '../../src/db/entities/index.js';
import { AuditDaoDbImpl } from '../../src/dao/AuditDao.js';
import { SystemConfigDaoDbImpl } from '../../src/dao/SystemConfigDaoDbImpl.js';
import { UserDaoDbImpl } from '../../src/dao/UserDaoDbImpl.js';
import {
  isInDatabaseTransaction,
  runInDatabaseTransaction,
  scopedDataSource,
} from '../../src/db/transactionContext.js';
import { logger } from '../../src/utils/logger.js';

const LOGIN_TEST_SCHEMA = 'audit_login_test';

let mockSource: DataSource;
let auditLoggingEnabledFlag = true;
let lastTxRollbackResult: Promise<{ rolledBack: boolean; releaseError: unknown }> | null = null;
const jwtSignMock = jest.fn();

jest.mock('jsonwebtoken', () => {
  const actual = jest.requireActual<typeof import('jsonwebtoken')>('jsonwebtoken');
  return {
    __esModule: true,
    default: {
      ...actual,
      sign: (...args: unknown[]) => jwtSignMock(...args),
      verify: actual.verify.bind(actual),
    },
  };
});

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () => scopedDataSource(mockSource),
  isDatabaseInitialized: () => Boolean(mockSource?.isInitialized),
  reconnectDatabase: jest.fn(async () => mockSource),
}));

jest.mock('../../src/utils/replicaMode.js', () => ({
  isReplicaMode: () => false,
}));

jest.mock('../../src/utils/systemConfigCache.js', () => ({
  getCachedSystemConfig: () => ({}),
  setCachedSystemConfig: jest.fn(),
  isDatabaseModeEnabled: () => true,
}));

jest.mock('openid-client', () => ({}));

jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: jest.fn(async () => ({
    enabled: false,
    disablePasswordLogin: false,
    basePath: '/api/auth',
  })),
}));

const makeDaoRegistry = () => ({
  getSystemConfigDao: () => new SystemConfigDaoDbImpl(),
  getAuditDao: () => (auditLoggingEnabledFlag ? new AuditDaoDbImpl() : undefined),
  isAuditLoggingEnabled: () => auditLoggingEnabledFlag,
  getUserDao: () => new UserDaoDbImpl(),
  getBearerKeyDao: () => ({
    findEnabled: jest.fn(async () => []),
    findAll: jest.fn(async () => []),
  }),
});

jest.mock('../../src/dao/DaoFactory.js', () => makeDaoRegistry());
jest.mock('../../src/dao/index.js', () => makeDaoRegistry());

import { replicaRequestContext } from '../../src/middlewares/replicaConfig.js';
import { auth } from '../../src/middlewares/auth.js';
import { requireManagementPermission } from '../../src/middlewares/managementPermission.js';
import { login } from '../../src/controllers/authController.js';
import { checkAuditAvailable, exportAuditEventsHandler, getAuditEvents } from '../../src/controllers/auditController.js';
import {
  getLoginAuditDropCounts,
  getLoginAuditSuccessQueueDepth,
  resetLoginAuditRuntimeForTests,
} from '../../src/services/auditService.js';

const createPgDataSource = (synchronize: boolean): DataSource =>
  new DataSource({
    type: 'postgres',
    host: '127.0.0.1',
    port: Number(process.env.MCPHUB_TEST_PG_PORT),
    username: process.env.MCPHUB_TEST_PG_USER || 'mcphub_test',
    password: process.env.MCPHUB_TEST_PG_PASSWORD || 'mcphub_test',
    database: process.env.MCPHUB_TEST_PG_DB || 'mcphub_test',
    schema: LOGIN_TEST_SCHEMA,
    uuidExtension: 'pgcrypto',
    extra: {
      max: 5,
      options: `-c search_path=${LOGIN_TEST_SCHEMA}`,
    },
    entities: [SystemConfig, AuditEvent, User],
    synchronize,
  });

const buildAuthAuditApp = () => {
  const app = express();
  app.use(express.json());
  app.use(replicaRequestContext);
  app.use((req, _res, next) => {
    (req as express.Request & { t?: (key: string) => string }).t = (key: string) => key;
    next();
  });

  app.post(
    '/api/auth/login',
    [
      check('username', 'Username is required').not().isEmpty(),
      check('password', 'Password is required').not().isEmpty(),
    ],
    login,
  );

  // Exercises server-side execution inside an active outer transaction that rolls back after login.
  app.post('/api/test/tx-rollback-login', async (req, res, next) => {
    const outerRunner = mockSource.createQueryRunner();
    let resolveRollback!: (result: { rolledBack: boolean; releaseError: unknown }) => void;
    lastTxRollbackResult = new Promise((resolve) => {
      resolveRollback = resolve;
    });
    let rolledBack = false;
    let releaseError: unknown = null;
    try {
      await outerRunner.connect();
      await outerRunner.startTransaction();
      const { result } = runInDatabaseTransaction(outerRunner, async () => {
        if (!isInDatabaseTransaction()) {
          throw new Error('Expected active database transaction around server login handler');
        }
        await login(req, res);
      });
      await result;
      await outerRunner.rollbackTransaction();
      rolledBack = true;
    } catch (error) {
      if (outerRunner.isTransactionActive) {
        await outerRunner.rollbackTransaction().catch(() => undefined);
      }
      next(error);
    } finally {
      try {
        if (!outerRunner.isReleased) {
          await outerRunner.release();
        }
      } catch (err) {
        releaseError = err;
      } finally {
        resolveRollback({ rolledBack, releaseError });
      }
    }
  });

  app.get('/api/audit/available', auth, requireManagementPermission('audit.read'), checkAuditAvailable);
  app.get('/api/audit', auth, requireManagementPermission('audit.read'), getAuditEvents);
  app.get(
    '/api/audit/export',
    auth,
    requireManagementPermission('audit.read'),
    exportAuditEventsHandler,
  );
  return app;
};

const dbSuite = process.env.MCPHUB_TEST_PG_PORT ? describe : describe.skip;

dbSuite('local sign-in audit PostgreSQL integration', () => {
  jest.setTimeout(30000);

  const realJwt = jest.requireActual<typeof import('jsonwebtoken')>('jsonwebtoken');

  beforeAll(async () => {
    const setupSource = createPgDataSource(false);
    await setupSource.initialize();
    try {
      await setupSource.query(`DROP SCHEMA IF EXISTS ${LOGIN_TEST_SCHEMA} CASCADE;`);
      await setupSource.query(`CREATE SCHEMA ${LOGIN_TEST_SCHEMA};`);
    } finally {
      await setupSource.destroy();
    }

    mockSource = createPgDataSource(true);
    await mockSource.initialize();
  }, 60000);

  beforeEach(async () => {
    auditLoggingEnabledFlag = true;
    jest.clearAllMocks();
    resetLoginAuditRuntimeForTests();
    jwtSignMock.mockImplementation((...args: unknown[]) => (realJwt.sign as any)(...args));
    await mockSource.query(
      `DROP TRIGGER IF EXISTS block_audit_insert ON ${LOGIN_TEST_SCHEMA}.audit_events; DROP FUNCTION IF EXISTS ${LOGIN_TEST_SCHEMA}.fail_audit_insert();`,
    );
    await mockSource.getRepository(AuditEvent).clear();
    await mockSource.getRepository(User).clear();
    await mockSource.getRepository(SystemConfig).clear();
  }, 30000);

  afterEach(() => {
    resetLoginAuditRuntimeForTests();
  });

  afterAll(async () => {
    if (mockSource?.isInitialized) {
      await mockSource.query(
        `DROP TRIGGER IF EXISTS block_audit_insert ON ${LOGIN_TEST_SCHEMA}.audit_events; DROP FUNCTION IF EXISTS ${LOGIN_TEST_SCHEMA}.fail_audit_insert();`,
      );
      await mockSource.query(`DROP SCHEMA IF EXISTS ${LOGIN_TEST_SCHEMA} CASCADE;`);
      await mockSource.destroy();
    }
  }, 30000);

  it('records success and failure sign-ins, preserves whitespace-distinct usernames, hides mistyped credentials, and enforces admin access', async () => {
    const userDao = new UserDaoDbImpl();
    const adminPassword = 'AdminPass!2026_secret';
    const memberPassword = 'MemberPass!2026_secret';
    const spacedPassword = 'SpacedPass!2026_secret';
    const disabledPassword = 'DisabledPass!2026_secret';
    const wrongPassword = 'WrongPass!2026_secret';
    const mistypedSecret = 'sk-mistyped-secret-token-value-12345';

    const adminUser = await userDao.createWithHashedPassword('audit-admin', adminPassword, true);
    await userDao.createWithHashedPassword('alice', memberPassword, false);
    await userDao.createWithHashedPassword(' alice ', spacedPassword, false);
    const disabledUser = await userDao.createWithHashedPassword(
      'disabled-user',
      disabledPassword,
      false,
    );
    await userDao.update(disabledUser.username, { disabled: true });

    const app = buildAuthAuditApp();

    // 1. Valid admin sign-in + whitespace-distinct regular user sign-ins
    const adminLoginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'audit-admin', password: adminPassword })
      .expect(200);
    const adminToken = adminLoginRes.body.token as string;
    expect(adminToken).toBeTruthy();

    const aliceLoginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'alice', password: memberPassword })
      .expect(200);
    const memberToken = aliceLoginRes.body.token as string;

    const spacedLoginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: ' alice ', password: spacedPassword })
      .expect(200);
    expect(spacedLoginRes.body.user.username).toBe(' alice ');

    // 2. Failed attempts: wrong password, disabled account, mistyped credential in username, overlong unknown username
    const badPwRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'audit-admin', password: wrongPassword })
      .expect(401);
    const disabledRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'disabled-user', password: disabledPassword })
      .expect(401);
    const mistypedRes = await request(app)
      .post('/api/auth/login')
      .send({ username: mistypedSecret, password: wrongPassword })
      .expect(401);
    const overlongRaw = `overlong_${'x'.repeat(580)}\u0007\r\n`;
    const overlongRes = await request(app)
      .post('/api/auth/login')
      .send({ username: overlongRaw, password: wrongPassword })
      .expect(401);

    for (const failedRes of [badPwRes, disabledRes, mistypedRes, overlongRes]) {
      expect(failedRes.body).toEqual({
        success: false,
        message: 'api.errors.invalid_credentials',
      });
    }

    // Regular user must be forbidden from Audit APIs
    await request(app).get('/api/audit/available').set('x-auth-token', memberToken).expect(403);
    await request(app).get('/api/audit').set('x-auth-token', memberToken).expect(403);

    // Admin with audit.read queries Audit API and filters whitespace-distinct usernames separately
    const availableRes = await request(app)
      .get('/api/audit/available')
      .set('x-auth-token', adminToken)
      .expect(200);
    expect(availableRes.body).toEqual({ success: true, data: { available: true } });

    const allLoginAuditRes = await request(app)
      .get('/api/audit?actionPrefix=auth.login.')
      .set('x-auth-token', adminToken)
      .expect(200);
    expect(allLoginAuditRes.body.data).toHaveLength(7);

    const spacedOnlyRes = await request(app)
      .get(`/api/audit?actor=${encodeURIComponent(' alice ')}`)
      .set('x-auth-token', adminToken)
      .expect(200);
    expect(spacedOnlyRes.body.data).toHaveLength(1);
    expect(spacedOnlyRes.body.data[0]).toMatchObject({
      actorUsername: ' alice ',
      actorVia: 'password',
      action: 'auth.login.success',
      targetType: 'user',
      targetId: ' alice ',
      outcome: 'success',
    });

    // Single-space username (" ") must also remain separately sign-in-able and filterable
    await userDao.createWithHashedPassword(' ', 'SingleSpacePass!2026', false);
    await request(app)
      .post('/api/auth/login')
      .send({ username: ' ', password: 'SingleSpacePass!2026' })
      .expect(200);
    const singleSpaceActorRes = await request(app)
      .get('/api/audit?actor=%20')
      .set('x-auth-token', adminToken)
      .expect(200);
    expect(singleSpaceActorRes.body.data).toHaveLength(1);
    expect(singleSpaceActorRes.body.data[0].actorUsername).toBe(' ');
    const singleSpaceTargetRes = await request(app)
      .get('/api/audit?targetId=%20')
      .set('x-auth-token', adminToken)
      .expect(200);
    expect(singleSpaceTargetRes.body.data).toHaveLength(1);
    expect(singleSpaceTargetRes.body.data[0].targetId).toBe(' ');

    const plainAliceOnlyRes = await request(app)
      .get('/api/audit?actor=alice')
      .set('x-auth-token', adminToken)
      .expect(200);
    expect(plainAliceOnlyRes.body.data).toHaveLength(1);
    expect(plainAliceOnlyRes.body.data[0].actorUsername).toBe('alice');

    // CSV and JSONL export endpoints must apply identical whitespace-preserving actor/targetId filtering
    const jsonlSpacedRes = await request(app)
      .get(
        `/api/audit/export?format=jsonl&actor=${encodeURIComponent(' alice ')}&targetId=${encodeURIComponent(' alice ')}&actionPrefix=%20auth.%20`,
      )
      .set('x-auth-token', adminToken)
      .expect(200);
    const jsonlRows = jsonlSpacedRes.text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(jsonlRows).toHaveLength(1);
    expect(jsonlRows[0].actorUsername).toBe(' alice ');
    expect(jsonlRows[0].targetId).toBe(' alice ');

    const csvSpacedRes = await request(app)
      .get(
        `/api/audit/export?format=csv&actor=${encodeURIComponent(' alice ')}&targetId=${encodeURIComponent(' alice ')}&actionPrefix=%20auth.%20`,
      )
      .set('x-auth-token', adminToken)
      .expect(200);
    const csvLines = csvSpacedRes.text.trim().split('\n');
    expect(csvLines).toHaveLength(2);
    expect(csvLines[1]).toContain(' alice ');
    expect(csvLines[1]).not.toContain(',alice,');

    const failureEventsRes = await request(app)
      .get('/api/audit?actionPrefix=auth.login.failure')
      .set('x-auth-token', adminToken)
      .expect(200);
    expect(failureEventsRes.body.data).toHaveLength(4);
    expect(
      failureEventsRes.body.data.map((e: any) => ({
        actorUsername: e.actorUsername,
        actorVia: e.actorVia,
        actorKeyId: e.actorKeyId,
        targetType: e.targetType,
        targetId: e.targetId,
        outcome: e.outcome,
        detail: e.detail,
      })),
    ).toEqual([
      {
        actorUsername: 'anonymous',
        actorVia: 'password',
        actorKeyId: null,
        targetType: 'user',
        targetId: 'unknown',
        outcome: 'failure',
        detail: { reason: 'unknown_user' },
      },
      {
        actorUsername: 'anonymous',
        actorVia: 'password',
        actorKeyId: null,
        targetType: 'user',
        targetId: 'unknown',
        outcome: 'failure',
        detail: { reason: 'unknown_user' },
      },
      {
        actorUsername: 'anonymous',
        actorVia: 'password',
        actorKeyId: null,
        targetType: 'user',
        targetId: 'disabled-user',
        outcome: 'failure',
        detail: { reason: 'account_disabled' },
      },
      {
        actorUsername: 'anonymous',
        actorVia: 'password',
        actorKeyId: null,
        targetType: 'user',
        targetId: 'audit-admin',
        outcome: 'failure',
        detail: { reason: 'invalid_password' },
      },
    ]);

    // Ensure passwords, hashes, JWTs, and mistyped credentials/overlong inputs never persist
    const serialized = JSON.stringify(allLoginAuditRes.body.data);
    expect(serialized).not.toContain(adminPassword);
    expect(serialized).not.toContain(memberPassword);
    expect(serialized).not.toContain(spacedPassword);
    expect(serialized).not.toContain(disabledPassword);
    expect(serialized).not.toContain(wrongPassword);
    expect(serialized).not.toContain(mistypedSecret);
    expect(serialized).not.toContain('overlong_');
    expect(serialized).not.toContain(adminUser.password);
    expect(serialized).not.toContain(adminToken);
    expect(serialized).not.toContain(memberToken);
  });

  it('persists failure audit events independently even when an active server-side outer DB transaction rolls back', async () => {
    const userDao = new UserDaoDbImpl();
    await userDao.createWithHashedPassword('tx-user', 'CorrectPass!2026', false);
    const app = buildAuthAuditApp();

    const loginRes = await request(app)
      .post('/api/test/tx-rollback-login')
      .send({ username: 'tx-user', password: 'WrongOuterTxPassword' })
      .expect(401);
    expect(loginRes.body).toEqual({
      success: false,
      message: 'api.errors.invalid_credentials',
    });
    expect(await lastTxRollbackResult).toEqual({ rolledBack: true, releaseError: null });

    const events = await mockSource.getRepository(AuditEvent).find();
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe('auth.login.failure');
    expect(events[0].actorUsername).toBe('anonymous');
    expect(events[0].targetId).toBe('tx-user');
    expect(events[0].detail).toEqual({ reason: 'invalid_password' });
  });

  it('bounds PostgreSQL lock waits, drops failures on cap, replays queued success events once on recovery, and releases pool connections', async () => {
    const userDao = new UserDaoDbImpl();
    const pw = 'PoolResiliencePass!2026';
    await userDao.createWithHashedPassword('pool-admin', pw, true);
    const app = buildAuthAuditApp();

    const lockerSource = createPgDataSource(false);
    await lockerSource.initialize();
    const lockRunner = lockerSource.createQueryRunner();
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    try {
      await lockRunner.connect();
      await lockRunner.startTransaction();
      await lockRunner.query(`LOCK TABLE ${LOGIN_TEST_SCHEMA}.audit_events IN ACCESS EXCLUSIVE MODE`);

      // Capture the original sign-in window BEFORE lock wait & replay so we prove replayed rows keep sign-in time.
      const lockWindowStart = new Date();

      // Send 4 concurrent success logins + 1 failure login while audit_events is exclusively locked.
      // 2 success writes occupy the slots & hit lock timeout (re-queued), 2 successes enqueue via cap_skip,
      // and the failure is dropped with observability counters.
      const responses = await Promise.all([
        request(app).post('/api/auth/login').send({ username: 'pool-admin', password: pw }),
        request(app).post('/api/auth/login').send({ username: 'pool-admin', password: pw }),
        request(app).post('/api/auth/login').send({ username: 'pool-admin', password: pw }),
        request(app).post('/api/auth/login').send({ username: 'pool-admin', password: pw }),
        request(app).post('/api/auth/login').send({ username: 'pool-admin', password: 'WrongLockPass' }),
      ]);
      const lockWindowEnd = new Date();
      for (const res of responses.slice(0, 4)) {
        expect(res.status).toBe(200);
        expect(res.body.token).toBeTruthy();
      }
      expect(responses[4].status).toBe(401);
      const poolAdminToken = responses[0].body.token as string;

      // Wait briefly for in-flight lock_timeout rollbacks before checking via lockRunner (same tx).
      await new Promise((resolve) => setTimeout(resolve, 150));
      const [{ cnt: countWhileLocked }] = await lockRunner.query(
        `SELECT COUNT(*)::int AS cnt FROM ${LOGIN_TEST_SCHEMA}.audit_events`,
      );
      expect(countWhileLocked).toBe(0);
      const countsBeforeRecovery = getLoginAuditDropCounts();
      expect(countsBeforeRecovery.success.cap_skip + countsBeforeRecovery.success.timeout).toBeGreaterThanOrEqual(4);
      expect(countsBeforeRecovery.failure.cap_skip + countsBeforeRecovery.failure.timeout).toBe(1);
      expect(getLoginAuditSuccessQueueDepth()).toBeGreaterThanOrEqual(2);

      await lockRunner.rollbackTransaction();
      await lockRunner.release();

      // Distinct delay ensures the post-unlock login sits strictly after [lockWindowStart, lockWindowEnd].
      await new Promise((resolve) => setTimeout(resolve, 40));
      const recoveredRes = await request(app)
        .post('/api/auth/login')
        .send({ username: 'pool-admin', password: pw })
        .expect(200);
      expect(recoveredRes.body.token).toBeTruthy();

      for (
        let wait = 0;
        wait < 100 &&
        (getLoginAuditSuccessQueueDepth() > 0 ||
          (await mockSource.getRepository(AuditEvent).count()) < 5);
        wait += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(getLoginAuditSuccessQueueDepth()).toBe(0);
      const events = await mockSource.getRepository(AuditEvent).find();
      // 4 queued success attempts replayed once each + 1 recovered login = 5; dropped failure stays absent.
      expect(events).toHaveLength(5);
      expect(events.every((e) => e.actorUsername === 'pool-admin' && e.action === 'auth.login.success')).toBe(
        true,
      );

      // Replayed queued rows must remain queryable inside the original [lockWindowStart, lockWindowEnd] window
      // across list, JSONL export, and CSV export (excluding the later post-unlock login).
      const startIso = encodeURIComponent(lockWindowStart.toISOString());
      const endIso = encodeURIComponent(lockWindowEnd.toISOString());
      const windowListRes = await request(app)
        .get(`/api/audit?actionPrefix=auth.login.&startDate=${startIso}&endDate=${endIso}`)
        .set('x-auth-token', poolAdminToken)
        .expect(200);
      expect(windowListRes.body.data).toHaveLength(4);
      for (const row of windowListRes.body.data) {
        const ts = new Date(row.occurredAt).getTime();
        expect(ts).toBeGreaterThanOrEqual(lockWindowStart.getTime());
        expect(ts).toBeLessThanOrEqual(lockWindowEnd.getTime());
      }

      const windowJsonlRes = await request(app)
        .get(`/api/audit/export?format=jsonl&actionPrefix=auth.login.&startDate=${startIso}&endDate=${endIso}`)
        .set('x-auth-token', poolAdminToken)
        .expect(200);
      expect(windowJsonlRes.text.trim().split('\n')).toHaveLength(4);

      const windowCsvRes = await request(app)
        .get(`/api/audit/export?format=csv&actionPrefix=auth.login.&startDate=${startIso}&endDate=${endIso}`)
        .set('x-auth-token', poolAdminToken)
        .expect(200);
      expect(windowCsvRes.text.trim().split('\n')).toHaveLength(5); // header + 4 rows
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      if (lockRunner.isTransactionActive) {
        await lockRunner.rollbackTransaction().catch(() => undefined);
      }
      if (!lockRunner.isReleased) {
        await lockRunner.release().catch(() => undefined);
      }
      await lockerSource.destroy().catch(() => undefined);
    }
  });

  it('distinguishes user lookup DB errors from unknown_user while keeping identical 401 and sanitized logs', async () => {
    const app = buildAuthAuditApp();
    const findSpy = jest
      .spyOn(UserDaoDbImpl.prototype, 'findByUsername')
      .mockRejectedValueOnce(
        Object.assign(new Error('permission denied for table users query=secret_user'), {
          code: '42501',
        }),
      );
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

    try {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ username: 'secret_user', password: 'SecretPassword!2026' })
        .expect(401);
      expect(res.body).toEqual({
        success: false,
        message: 'api.errors.invalid_credentials',
      });

      const events = await mockSource.getRepository(AuditEvent).find();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        actorUsername: 'anonymous',
        actorVia: 'password',
        action: 'auth.login.failure',
        targetType: 'user',
        targetId: 'unknown',
        outcome: 'failure',
        detail: { reason: 'lookup_error' },
      });

      const logged = JSON.stringify(errorSpy.mock.calls);
      expect(logged).toContain('42501');
      expect(logged).not.toContain('secret_user');
      expect(logged).not.toContain('SecretPassword!2026');
    } finally {
      findSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('does not record login success when JWT signing fails', async () => {
    const userDao = new UserDaoDbImpl();
    await userDao.createWithHashedPassword('jwt-fail-user', 'ValidPass!2026', false);
    const app = buildAuthAuditApp();

    jwtSignMock.mockImplementationOnce(() => {
      throw new Error('forced jwt sign failure');
    });

    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'jwt-fail-user', password: 'ValidPass!2026' })
      .expect(500);
    expect(res.body.success).toBe(false);

    const events = await mockSource.getRepository(AuditEvent).find();
    expect(events).toHaveLength(0);
  });

  it('preserves login response and emits sanitized error logs when PostgreSQL audit insert fails', async () => {
    const userDao = new UserDaoDbImpl();
    const adminPassword = 'TriggerPass!2026_secret';
    await userDao.createWithHashedPassword('trigger-admin', adminPassword, true);

    await mockSource.query(`
      CREATE FUNCTION ${LOGIN_TEST_SCHEMA}.fail_audit_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'forced audit insert failure';
      END $$;
      CREATE TRIGGER block_audit_insert BEFORE INSERT ON ${LOGIN_TEST_SCHEMA}.audit_events
      FOR EACH ROW EXECUTE FUNCTION ${LOGIN_TEST_SCHEMA}.fail_audit_insert();
    `);

    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    const app = buildAuthAuditApp();

    try {
      const okRes = await request(app)
        .post('/api/auth/login')
        .send({ username: 'trigger-admin', password: adminPassword })
        .expect(200);
      expect(okRes.body.success).toBe(true);
      expect(okRes.body.token).toBeTruthy();

      const failRes = await request(app)
        .post('/api/auth/login')
        .send({ username: 'trigger-admin', password: 'BadTriggerPassword!99' })
        .expect(401);
      expect(failRes.body).toEqual({
        success: false,
        message: 'api.errors.invalid_credentials',
      });

      expect(await mockSource.getRepository(AuditEvent).count()).toBe(0);
      expect(errorSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      const dropCounts = getLoginAuditDropCounts();
      expect(dropCounts.success.write_error).toBeGreaterThanOrEqual(1);
      expect(dropCounts.failure.write_error).toBe(1);
      const logged = JSON.stringify(errorSpy.mock.calls);
      expect(logged).toContain('auth.login.success');
      expect(logged).toContain('auth.login.failure');
      expect(logged).not.toContain(adminPassword);
      expect(logged).not.toContain('BadTriggerPassword!99');
      expect(logged).not.toContain(okRes.body.token);
      expect(logged).not.toContain('trigger-admin');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('detects missing audit_events table via /api/audit/available without blocking local logins', async () => {
    const userDao = new UserDaoDbImpl();
    const adminPw = 'MissingTablePass!2026';
    await userDao.createWithHashedPassword('missing-table-admin', adminPw, true);

    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    const app = buildAuthAuditApp();

    try {
      await mockSource.query(`DROP TABLE ${LOGIN_TEST_SCHEMA}.audit_events`);

      const okRes = await request(app)
        .post('/api/auth/login')
        .send({ username: 'missing-table-admin', password: adminPw })
        .expect(200);
      expect(okRes.body.success).toBe(true);
      expect(okRes.body.token).toBeTruthy();

      const dropCounts = getLoginAuditDropCounts();
      expect(dropCounts.success.write_error).toBe(1);
      expect(getLoginAuditSuccessQueueDepth()).toBe(0);
      expect(JSON.stringify(errorSpy.mock.calls)).toContain('42P01');
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(adminPw);

      const unavailableRes = await request(app)
        .get('/api/audit/available')
        .set('x-auth-token', okRes.body.token)
        .expect(200);
      expect(unavailableRes.body).toEqual({ success: true, data: { available: false } });
      expect(warnSpy).toHaveBeenCalled();

      // Re-sync audit_events table so subsequent tests and recovery check see available: true
      await mockSource.synchronize();
      const restoredRes = await request(app)
        .get('/api/audit/available')
        .set('x-auth-token', okRes.body.token)
        .expect(200);
      expect(restoredRes.body).toEqual({ success: true, data: { available: true } });
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      await mockSource.synchronize();
    }
  });

  it('checks ORM resolved schema for /api/audit/available even when search_path excludes it and ignores shadow tables', async () => {
    const customSchema = 'audit_custom_schema_test';
    const shadowSchema = 'audit_shadow_schema_test';
    const originalSource = mockSource;

    const customSource = new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port: Number(process.env.MCPHUB_TEST_PG_PORT),
      username: process.env.MCPHUB_TEST_PG_USER || 'mcphub_test',
      password: process.env.MCPHUB_TEST_PG_PASSWORD || 'mcphub_test',
      database: process.env.MCPHUB_TEST_PG_DB || 'mcphub_test',
      schema: customSchema,
      uuidExtension: 'pgcrypto',
      extra: {
        max: 5,
        options: `-c search_path=${shadowSchema}`,
      },
      entities: [SystemConfig, AuditEvent, User],
      synchronize: true,
    });

    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

    try {
      await originalSource.query(`DROP SCHEMA IF EXISTS ${customSchema} CASCADE`);
      await originalSource.query(`DROP SCHEMA IF EXISTS ${shadowSchema} CASCADE`);
      await originalSource.query(`CREATE SCHEMA ${customSchema}`);
      await originalSource.query(`CREATE SCHEMA ${shadowSchema}`);

      await customSource.initialize();
      mockSource = customSource;

      const userDao = new UserDaoDbImpl();
      const adminPw = 'CustomSchemaPass!2026';
      await userDao.createWithHashedPassword('custom-schema-admin', adminPw, true);

      const app = buildAuthAuditApp();

      // 1. ORM schema table exists (while search_path points to empty shadowSchema): login writes audit & available is true
      const loginOk = await request(app)
        .post('/api/auth/login')
        .send({ username: 'custom-schema-admin', password: adminPw })
        .expect(200);
      expect(loginOk.body.token).toBeTruthy();

      const customEvents = await customSource.getRepository(AuditEvent).find();
      expect(customEvents).toHaveLength(1);
      expect(customEvents[0].actorUsername).toBe('custom-schema-admin');

      const availableRes = await request(app)
        .get('/api/audit/available')
        .set('x-auth-token', loginOk.body.token)
        .expect(200);
      expect(availableRes.body).toEqual({ success: true, data: { available: true } });

      // 2. Shadow table in search_path + missing table in ORM schema: available MUST return false, while login keeps working
      await originalSource.query(`
        CREATE TABLE ${shadowSchema}.audit_events (
          id bigint PRIMARY KEY
        )
      `);
      await originalSource.query(`DROP TABLE ${customSchema}.audit_events`);

      const shadowUnavailableRes = await request(app)
        .get('/api/audit/available')
        .set('x-auth-token', loginOk.body.token)
        .expect(200);
      expect(shadowUnavailableRes.body).toEqual({ success: true, data: { available: false } });

      const loginStillWorks = await request(app)
        .post('/api/auth/login')
        .send({ username: 'custom-schema-admin', password: adminPw })
        .expect(200);
      expect(loginStillWorks.body.token).toBeTruthy();
    } finally {
      mockSource = originalSource;
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      if (customSource.isInitialized) {
        await customSource.destroy().catch(() => undefined);
      }
      await originalSource.query(`DROP SCHEMA IF EXISTS ${customSchema} CASCADE`).catch(() => undefined);
      await originalSource.query(`DROP SCHEMA IF EXISTS ${shadowSchema} CASCADE`).catch(() => undefined);
    }
  });

  it('writes no audit events and returns file-mode responses when audit logging is disabled', async () => {
    const userDao = new UserDaoDbImpl();
    await userDao.createWithHashedPassword('file-admin', 'FileModePass!2026', true);
    auditLoggingEnabledFlag = false;

    const app = buildAuthAuditApp();
    const okRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'file-admin', password: 'FileModePass!2026' })
      .expect(200);
    await request(app)
      .post('/api/auth/login')
      .send({ username: 'file-admin', password: 'wrong' })
      .expect(401);

    const availableRes = await request(app)
      .get('/api/audit/available')
      .set('x-auth-token', okRes.body.token)
      .expect(200);
    expect(availableRes.body).toEqual({ success: true, data: { available: false } });

    await request(app)
      .get('/api/audit')
      .set('x-auth-token', okRes.body.token)
      .expect(404);

    expect(await mockSource.getRepository(AuditEvent).count()).toBe(0);
  });
});
