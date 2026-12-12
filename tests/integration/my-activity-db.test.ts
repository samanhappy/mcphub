import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { DataSource } from 'typeorm';
import {
  deleteOldActivities,
  getActivities,
  getActivityById,
  getActivityFilterOptions,
  getActivityStats,
} from '../../src/controllers/activityController.js';
import { ActivityDaoDbImpl } from '../../src/dao/ActivityDao.js';
import { UserDaoDbImpl } from '../../src/dao/UserDaoDbImpl.js';
import { Activity } from '../../src/db/entities/Activity.js';
import { User } from '../../src/db/entities/User.js';
import { auth } from '../../src/middlewares/auth.js';
import { getActivityLoggingService } from '../../src/services/activityLoggingService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { IUser } from '../../src/types/index.js';
import { authenticatedRouteRateLimiter } from '../../src/utils/rateLimit.js';
import { signDashboardToken } from '../../src/utils/userSession.js';

let mockSource: DataSource;
jest.mock('../../src/db/connection.js', () => ({ getAppDataSource: () => mockSource }));
jest.mock('../../src/dao/DaoFactory.js', () => ({
  getActivityDao: () => new ActivityDaoDbImpl(),
  isActivityLoggingEnabled: () => true,
}));
jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => new UserDaoDbImpl(),
  getSystemConfigDao: () => ({ get: async () => null }),
  getBearerKeyDao: () => ({ findEnabled: async () => [] }),
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: async () => ({ enabled: false }),
}));
jest.mock('../../src/utils/systemConfigCache.js', () => ({ getCachedSystemConfig: () => null }));

const dbSuite = process.env.MCPHUB_TEST_PG_PORT ? describe : describe.skip;
dbSuite('personal activity in PostgreSQL', () => {
  const activities = new ActivityDaoDbImpl();
  const users = new UserDaoDbImpl();
  const app = express();
  const path = '/api/activities';
  app.get(path, authenticatedRouteRateLimiter, auth, getActivities);
  app.get(`${path}/stats`, authenticatedRouteRateLimiter, auth, getActivityStats);
  app.get(`${path}/filters`, authenticatedRouteRateLimiter, auth, getActivityFilterOptions);
  app.get(`${path}/:id`, authenticatedRouteRateLimiter, auth, getActivityById);
  app.delete(`${path}/cleanup`, authenticatedRouteRateLimiter, auth, deleteOldActivities);

  beforeAll(async () => {
    mockSource = new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port: Number(process.env.MCPHUB_TEST_PG_PORT),
      username: 'mcphub_test',
      password: 'mcphub_test',
      database: 'mcphub_test',
      entities: [Activity, User],
      synchronize: true,
    });
    await mockSource.initialize();
  });

  afterAll(async () => {
    if (mockSource?.isInitialized) {
      await mockSource.getRepository(Activity).clear();
      await mockSource.getRepository(User).delete({ username: 'activity-alice' });
      await mockSource.getRepository(User).delete({ username: 'activity-alice2' });
      await mockSource.getRepository(User).delete({ username: 'activity-admin' });
      await mockSource.destroy();
    }
  });

  it('migrates historical rows and enforces account ownership on all reads', async () => {
    const repo = mockSource.getRepository(Activity);
    const legacy = await activities.create({
      timestamp: new Date('2000-01-01T00:00:00Z'),
      duration: 250,
      server: 'legacy-server',
      tool: 'legacy-tool',
      status: 'success',
      username: 'activity-alice',
      output: 'legacy payload',
    });
    await mockSource.query('ALTER TABLE activities DROP COLUMN owner_id');
    const migration = readFileSync('docs/migrations/0013-activity-ownership.sql', 'utf8');
    await mockSource.query(migration);
    await mockSource.query(migration);
    expect((await repo.findOneByOrFail({ id: legacy.id })).ownerId).toBeNull();

    const alice = await users.create({ username: 'activity-alice', password: 'old-hash' });
    const other = await users.create({ username: 'activity-alice2', password: 'other-hash' });
    const admin = await users.create({
      username: 'activity-admin',
      password: 'admin-hash',
      isAdmin: true,
    });
    const log = (user: IUser, label: string, duration: number, status: 'success' | 'error') =>
      UserContextService.getInstance().runWithContext(
        () =>
          getActivityLoggingService().logToolCall({
            username: user.username,
            server: `${label}-server`,
            tool: `${label}-tool`,
            group: `${label}-group`,
            keyName: `${label}-key`,
            duration,
            status,
            input: { prompt: label },
            output: { result: label },
            errorMessage: 'operator diagnostics',
          }),
        user,
      );
    await Promise.all([log(alice, 'own', 30, 'success'), log(other, 'other', 110, 'error')]);
    const ownRow = await repo.findOneByOrFail({ server: 'own-server' });
    const otherRow = await repo.findOneByOrFail({ server: 'other-server' });

    const get = (user: IUser, suffix = '') =>
      request(app)
        .get(path + suffix)
        .set('x-auth-token', signDashboardToken(user));

    const list = await get(alice, '?username=activity-alice2').expect(200);
    expect(list.body.pagination.total).toBe(1);
    expect(list.body.data).toEqual([
      expect.objectContaining({ id: ownRow.id, keyName: 'own-key' }),
    ]);
    expect(list.body.data[0]).not.toHaveProperty('input');
    expect(list.body.data[0]).not.toHaveProperty('output');

    const stats = await get(alice, '/stats?username=activity-alice2').expect(200);
    expect(stats.body.data).toEqual({
      totalCalls: 1,
      successCount: 1,
      errorCount: 0,
      avgDuration: 30,
    });
    const filters = await get(alice, '/filters').expect(200);
    expect(filters.body.data).toEqual({
      servers: ['own-server'],
      tools: ['own-tool'],
      groups: ['own-group'],
      keyNames: ['own-key'],
      usernames: [],
    });

    const detail = await get(alice, `/${ownRow.id}`)
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(JSON.parse(detail.body.data.input)).toEqual({ prompt: 'own' });
    expect(JSON.parse(detail.body.data.output)).toEqual({ result: 'own' });
    expect(detail.body.data).not.toHaveProperty('errorMessage');
    expect(detail.body.data).not.toHaveProperty('policy');
    expect(detail.body.data).not.toHaveProperty('ownerId');
    await get(alice, `/${otherRow.id}`).expect(404);
    await get(alice, `/${legacy.id}`).expect(404);
    await get(other, `/${ownRow.id}`).expect(404);

    await users.delete(alice.username);
    const recreated = await users.create({ username: alice.username, password: 'new-hash' });
    await get(alice).expect(401);
    await get(recreated, `/${ownRow.id}`).expect(404);
    expect((await get(recreated).expect(200)).body.pagination.total).toBe(0);

    const adminList = await get(admin, '?username=activity-alice').expect(200);
    expect(adminList.body.pagination.total).toBe(3);
    expect((await get(admin, `/${ownRow.id}`).expect(200)).body.data.errorMessage).toBe(
      'operator diagnostics',
    );
    const cleanup = (user: IUser) =>
      request(app).delete(`${path}/cleanup`).set('x-auth-token', signDashboardToken(user));
    await cleanup(recreated).expect(403);
    expect((await cleanup(admin).expect(200)).body.data.deletedCount).toBe(1);
  });
});
