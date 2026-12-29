import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AuditEvent, BrandingAsset, Group, Server, SystemConfig } from '../../src/db/entities/index.js';
import { BrandingAssetDaoDbImpl } from '../../src/dao/BrandingAssetDaoDbImpl.js';
import { createPngBuffer } from '../fixtures/branding/images.js';
import { GroupDaoDbImpl } from '../../src/dao/GroupDaoDbImpl.js';
import { ServerDaoDbImpl } from '../../src/dao/ServerDaoDbImpl.js';
import type { ServerConfig } from '../../src/types/index.js';
import { SystemConfigDaoDbImpl } from '../../src/dao/SystemConfigDaoDbImpl.js';
import { AuditDaoDbImpl } from '../../src/dao/AuditDao.js';
import { installReplicaSchema } from '../../src/db/replicaSchema.js';
import { scopedDataSource } from '../../src/db/transactionContext.js';
import {
  AUDIT_RETENTION_LOCK_CLASS,
  pruneExpiredAuditEvents,
  queryAuditEvents,
} from '../../src/services/auditService.js';

let mockSource: DataSource;
let replicaModeFlag = false;
const mockSetCachedSystemConfig = jest.fn();

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () => scopedDataSource(mockSource),
  isDatabaseInitialized: () => Boolean(mockSource?.isInitialized),
  reconnectDatabase: jest.fn(async () => mockSource),
}));

jest.mock('../../src/utils/replicaMode.js', () => ({
  isReplicaMode: () => replicaModeFlag,
}));

jest.mock('../../src/services/replicaService.js', () => {
  const actual = jest.requireActual('../../src/services/replicaService.js');
  return {
    getConfigurationVersion: actual.getConfigurationVersion,
    replicaStatus: jest.fn(() => ({ nodeId: 'pg-test-node', appliedVersion: 0, accepting: true })),
    markReplicaConfigurationDirty: jest.fn(),
  };
});

jest.mock('../../src/utils/systemConfigCache.js', () => ({
  getCachedSystemConfig: () => ({}),
  setCachedSystemConfig: (...args: unknown[]) => mockSetCachedSystemConfig(...args),
  isDatabaseModeEnabled: () => true,
}));

jest.mock('openid-client', () => ({}));

jest.mock('../../src/services/embeddingSyncScheduler.js', () => ({
  enqueueServerCleanup: jest.fn(async () => undefined),
  requestFullResync: jest.fn(async () => undefined),
}));

jest.mock('../../src/services/mcpService.js', () => ({
  getServersInfo: jest.fn(() => []),
  getServerByName: jest.fn(),
  addServer: jest.fn(async (name: string, config: ServerConfig) => {
    // Exercise the real database write without initializing upstream servers.
    const server = await new ServerDaoDbImpl().create({ name, ...config });
    return { success: Boolean(server) };
  }),
  addOrUpdateServer: jest.fn(),
  startImportedServers: jest.fn(async () => undefined),
  removeServer: jest.fn(),
  closeServer: jest.fn(),
  notifyToolChanged: jest.fn(async () => undefined),
  broadcastToolListChanged: jest.fn(),
  broadcastPromptListChanged: jest.fn(),
  broadcastResourceListChanged: jest.fn(),
  syncToolEmbedding: jest.fn(),
  toggleServerStatus: jest.fn(),
  reconnectServer: jest.fn(),
  waitForServerConnect: jest.fn(),
  reinstallServer: jest.fn(),
  updateServerInfoVisibility: jest.fn(),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getSystemConfigDao: () => new SystemConfigDaoDbImpl(),
  getAuditDao: () => new AuditDaoDbImpl(),
  getBrandingAssetDao: () => new BrandingAssetDaoDbImpl(),
  isAuditLoggingEnabled: () => true,
  getServerDao: () => new ServerDaoDbImpl(),
  getGroupDao: () => new GroupDaoDbImpl(),
  getBearerKeyDao: () => ({ findAll: jest.fn(async () => []) }),
  getUserDao: () => ({ findAll: jest.fn(async () => []) }),
  getUserConfigDao: () => ({ getAll: jest.fn(async () => ({})) }),
  getOAuthClientDao: () => ({ findAll: jest.fn(async () => []) }),
  getOAuthTokenDao: () => ({ findAll: jest.fn(async () => []) }),
  getBuiltinPromptDao: () => ({ findAll: jest.fn(async () => []) }),
  getBuiltinResourceDao: () => ({ findAll: jest.fn(async () => []) }),
}));

jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: () => new SystemConfigDaoDbImpl(),
  getAuditDao: () => new AuditDaoDbImpl(),
  isAuditLoggingEnabled: () => true,
  getServerDao: () => new ServerDaoDbImpl(),
  getGroupDao: () => new GroupDaoDbImpl(),
  getBearerKeyDao: () => ({ findAll: jest.fn(async () => []) }),
  getUserDao: () => ({ findAll: jest.fn(async () => []) }),
  getUserConfigDao: () => ({ getAll: jest.fn(async () => ({})) }),
  getOAuthClientDao: () => ({ findAll: jest.fn(async () => []) }),
  getOAuthTokenDao: () => ({ findAll: jest.fn(async () => []) }),
  getBuiltinPromptDao: () => ({ findAll: jest.fn(async () => []) }),
  getBuiltinResourceDao: () => ({ findAll: jest.fn(async () => []) }),
}));

import { replicaConfiguration, replicaRequestContext } from '../../src/middlewares/replicaConfig.js';
import { batchCreateGroups } from '../../src/controllers/groupController.js';
import { batchCreateServers, updateSystemConfig } from '../../src/controllers/serverController.js';
import { importConfigTemplate } from '../../src/controllers/templateController.js';
import {
  brandingUploadMiddleware,
  uploadBrandingAsset,
  deleteBrandingAsset,
} from '../../src/controllers/brandingController.js';

const createPgDataSource = (synchronize: boolean): DataSource =>
  new DataSource({
    type: 'postgres',
    host: '127.0.0.1',
    port: Number(process.env.MCPHUB_TEST_PG_PORT),
    username: process.env.MCPHUB_TEST_PG_USER || 'mcphub_test',
    password: process.env.MCPHUB_TEST_PG_PASSWORD || 'mcphub_test',
    database: process.env.MCPHUB_TEST_PG_DB || 'mcphub_test',
    entities: [SystemConfig, AuditEvent, BrandingAsset, Server, Group],
    synchronize,
  });

const buildAuditApp = () => {
  const app = express();
  app.use(express.json());
  app.use(replicaRequestContext);
  app.use((req, _res, next) => {
    (req as express.Request & { requestId?: string }).requestId = 'branding-audit-request';
    (req as express.Request & { user?: { username: string; isAdmin: boolean }; authVia?: string }).user =
      { username: 'pg-admin', isAdmin: true };
    (req as express.Request & { authVia?: string }).authVia = 'jwt';
    next();
  });
  app.use('/api', replicaConfiguration);
  app.put('/api/system-config', updateSystemConfig);
  app.post('/api/servers/batch', batchCreateServers);
  app.post('/api/groups/batch', batchCreateGroups);
  app.post('/api/templates/import', importConfigTemplate);
  app.put('/api/branding/:kind', brandingUploadMiddleware, uploadBrandingAsset);
  app.delete('/api/branding/:kind', deleteBrandingAsset);
  return app;
};

const MIGRATION_SQL_PATH = path.resolve(
  process.cwd(),
  'docs/migrations/0016-audit-events.sql',
);

// Only run against an explicitly supplied disposable local PostgreSQL database.
const dbSuite = process.env.MCPHUB_TEST_PG_PORT ? describe : describe.skip;

const batchNames = ['batch-first', 'batch-rejected', 'batch-last'];
const batchSuccessNames = ['batch-first', 'batch-last'];
const batchConfig = { type: 'streamable-http', url: 'https://example.com/mcp' };
const batchResults = batchNames.map((name) => ({
  name,
  success: name !== 'batch-rejected',
}));

dbSuite('audit trail PostgreSQL integration', () => {
  jest.setTimeout(30000);

  beforeAll(async () => {
    const setupSource = createPgDataSource(false);
    await setupSource.initialize();
    try {
      await setupSource.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
      await setupSource.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";');
    } finally {
      await setupSource.destroy();
    }

    mockSource = createPgDataSource(true);
    await mockSource.initialize();
    await mockSource.query(`
      ALTER TABLE servers ADD CONSTRAINT test_server_name CHECK (name <> 'batch-rejected');
      ALTER TABLE groups ADD CONSTRAINT test_group_name CHECK (name <> 'batch-rejected');
    `);
  }, 60000);

  beforeEach(async () => {
    replicaModeFlag = false;
    jest.clearAllMocks();
    await mockSource.query(
      'DROP TRIGGER IF EXISTS block_audit_insert ON audit_events; DROP FUNCTION IF EXISTS fail_audit_insert();',
    );
    await mockSource.getRepository(AuditEvent).clear();
    await mockSource.getRepository(BrandingAsset).clear();
    await mockSource.getRepository(SystemConfig).clear();
    await mockSource.getRepository(Server).clear();
    await mockSource.getRepository(Group).clear();
  }, 30000);

  afterAll(async () => {
    if (mockSource?.isInitialized) {
      await mockSource.query(
        'DROP TRIGGER IF EXISTS block_audit_insert ON audit_events; DROP FUNCTION IF EXISTS fail_audit_insert();',
      );
      await mockSource.destroy();
    }
  }, 30000);

  it('applies 0016-audit-events.sql idempotently twice and operates with DB_SYNCHRONIZE=false', async () => {
    const migrationSql = fs.readFileSync(MIGRATION_SQL_PATH, 'utf8');

    // Simulate pre-upgrade PostgreSQL schema without audit_events or system_config.audit
    await mockSource.query('DROP TABLE IF EXISTS audit_events');
    await mockSource.query('ALTER TABLE system_config DROP COLUMN IF EXISTS "audit"');

    // Apply migration twice to confirm idempotency
    await mockSource.query(migrationSql);
    await mockSource.query(migrationSql);

    await mockSource.destroy();
    mockSource = createPgDataSource(false);
    await mockSource.initialize();

    const indexes = (await mockSource.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'audit_events'`,
    )) as Array<{ indexname: string }>;
    const indexNames = new Set(indexes.map((row) => row.indexname));
    expect(indexNames.has('idx_audit_events_occurred_id')).toBe(true);
    expect(indexNames.has('idx_audit_events_actor')).toBe(true);
    expect(indexNames.has('idx_audit_events_action')).toBe(true);
    expect(indexNames.has('idx_audit_events_target')).toBe(true);

    const app = buildAuditApp();
    await request(app).put('/api/system-config').send({ audit: { retentionDays: 200 } }).expect(200);

    const cfg = await new SystemConfigDaoDbImpl().get();
    expect(cfg.audit?.retentionDays).toBe(200);
    const events = await mockSource.getRepository(AuditEvent).find();
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe('config.update');
    expect(events[0].changedFields).toEqual(['audit.retentionDays']);
  });

  it('commits and rolls back atomically in single-node PostgreSQL', async () => {
    const app = buildAuditApp();
    const dao = new SystemConfigDaoDbImpl();
    await dao.update({ audit: { retentionDays: 365 } });

    // Force an audit insert failure via a PostgreSQL trigger
    await mockSource.query(`
      CREATE FUNCTION fail_audit_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'forced audit insert failure';
      END $$;
      CREATE TRIGGER block_audit_insert BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION fail_audit_insert();
    `);

    const failRes = await request(app)
      .put('/api/system-config')
      .send({ audit: { retentionDays: 90 } });

    expect([500, 503]).toContain(failRes.status);
    expect((await dao.get()).audit?.retentionDays).toBe(365);
    expect(await mockSource.getRepository(AuditEvent).count()).toBe(0);
    expect(mockSetCachedSystemConfig).not.toHaveBeenCalled();

    // Remove failure trigger and verify normal transactional commit
    await mockSource.query(
      'DROP TRIGGER block_audit_insert ON audit_events; DROP FUNCTION fail_audit_insert();',
    );
    await request(app).put('/api/system-config').send({ audit: { retentionDays: 90 } }).expect(200);
    expect((await dao.get()).audit?.retentionDays).toBe(90);
    expect(await mockSource.getRepository(AuditEvent).count()).toBe(1);
    expect(mockSetCachedSystemConfig).toHaveBeenCalledTimes(1);
  });

  it('audits branding mutations and rolls back replacement and reset on audit failure', async () => {
    const app = buildAuditApp();
    const png = createPngBuffer(32, 32);
    const replacement = createPngBuffer(40, 40);
    const dao = new BrandingAssetDaoDbImpl();
    await request(app).delete('/api/branding/logo').expect(200);
    await request(app)
      .put('/api/branding/logo')
      .attach('file', Buffer.from('bad'), 'bad.png')
      .expect(400);
    expect(await mockSource.getRepository(AuditEvent).count()).toBe(0);
    await request(app).put('/api/branding/logo').attach('file', png, 'secret.png').expect(200);
    expect(await mockSource.getRepository(AuditEvent).find()).toMatchObject([
      {
        actorUsername: 'pg-admin',
        action: 'branding.upload',
        targetType: 'system_config',
        targetId: 'logo',
        detail: null,
        requestId: 'branding-audit-request',
      },
    ]);
    await mockSource.query(`
      CREATE FUNCTION fail_audit_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced audit insert failure'; END $$;
      CREATE TRIGGER block_audit_insert BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION fail_audit_insert();
    `);
    await request(app).put('/api/branding/logo').attach('file', replacement, 'new.png').expect(500);
    expect((await dao.get('logo'))?.data).toEqual(png);
    await request(app).delete('/api/branding/logo').expect(500);
    expect((await dao.get('logo'))?.data).toEqual(png);
    await mockSource.query(
      'DROP TRIGGER block_audit_insert ON audit_events; DROP FUNCTION fail_audit_insert();',
    );
    await request(app).delete('/api/branding/logo').expect(200);
    await request(app).delete('/api/branding/logo').expect(200);
    expect(await mockSource.getRepository(AuditEvent).find({ order: { id: 'ASC' } })).toMatchObject([
      { action: 'branding.upload', targetId: 'logo' },
      { action: 'branding.reset', targetId: 'logo', actorUsername: 'pg-admin', detail: null },
    ]);
  });

  it('commits and rolls back system_config, audit_events, and mcphub_revision in replica mode', async () => {
    await installReplicaSchema(mockSource);
    replicaModeFlag = true;
    const dao = new SystemConfigDaoDbImpl();
    await dao.update({ audit: { retentionDays: 365 } });

    const [{ version: baselineVersion }] = (await mockSource.query(
      'SELECT version::text FROM mcphub_revision WHERE id = 1',
    )) as Array<{ version: string }>;

    await mockSource.query(`
      CREATE FUNCTION fail_audit_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'forced replica audit insert failure';
      END $$;
      CREATE TRIGGER block_audit_insert BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION fail_audit_insert();
    `);

    const app = buildAuditApp();
    const failRes = await request(app)
      .put('/api/system-config')
      .set('If-Match', `"${baselineVersion}"`)
      .send({ audit: { retentionDays: 120 } });

    expect([500, 503]).toContain(failRes.status);
    const [{ version: afterFailVersion }] = (await mockSource.query(
      'SELECT version::text FROM mcphub_revision WHERE id = 1',
    )) as Array<{ version: string }>;
    expect(afterFailVersion).toBe(baselineVersion);
    expect((await dao.get()).audit?.retentionDays).toBe(365);
    expect(await mockSource.getRepository(AuditEvent).count()).toBe(0);

    await mockSource.query(
      'DROP TRIGGER block_audit_insert ON audit_events; DROP FUNCTION fail_audit_insert();',
    );
    const okRes = await request(app)
      .put('/api/system-config')
      .set('If-Match', `"${baselineVersion}"`)
      .send({ audit: { retentionDays: 120 } });
    expect(okRes.status).toBe(200);
    expect((await dao.get()).audit?.retentionDays).toBe(120);
    expect(await mockSource.getRepository(AuditEvent).count()).toBe(1);
    const [{ version: committedVersion }] = (await mockSource.query(
      'SELECT version::text FROM mcphub_revision WHERE id = 1',
    )) as Array<{ version: string }>;
    expect(BigInt(committedVersion)).toBeGreaterThan(BigInt(baselineVersion));
  });

  it('keeps successful server batch items and their audit after a PostgreSQL constraint failure', async () => {
    const response = await request(buildAuditApp())
      .post('/api/servers/batch')
      .send({ servers: batchNames.map((name) => ({ name, config: batchConfig })) })
      .expect(207);

    expect(response.body.data).toMatchObject({
      success: true,
      successCount: 2,
      failureCount: 1,
      results: batchResults,
    });
    const servers = await mockSource.getRepository(Server).find({ order: { name: 'ASC' } });
    expect(servers.map(({ name }) => name)).toEqual(batchSuccessNames);
    expect(await mockSource.getRepository(AuditEvent).find()).toMatchObject([
      {
        action: 'server.batch_create',
        detail: { count: 2, targetIds: batchSuccessNames, skippedCount: 1 },
      },
    ]);
  });

  it('keeps successful group batch items and their audit after a PostgreSQL constraint failure', async () => {
    const response = await request(buildAuditApp())
      .post('/api/groups/batch')
      .send({ groups: batchNames.map((name) => ({ name })) })
      .expect(207);

    expect(response.body).toMatchObject({
      success: true,
      successCount: 2,
      failureCount: 1,
      results: batchResults,
    });
    const groups = await mockSource.getRepository(Group).find({ order: { name: 'ASC' } });
    expect(groups.map(({ name }) => name)).toEqual(batchSuccessNames);
    expect(await mockSource.getRepository(AuditEvent).find()).toMatchObject([
      {
        action: 'group.batch_create',
        detail: { count: 2, targetIds: groups.map(({ id }) => id), skippedCount: 1 },
      },
    ]);
  });

  it('keeps successful template servers and groups and their audit after PostgreSQL constraint failures', async () => {
    const response = await request(buildAuditApp())
      .post('/api/templates/import')
      .send({
        version: '1.0',
        name: 'Partial import',
        servers: Object.fromEntries(batchNames.map((name) => [name, batchConfig])),
        groups: batchNames.map((name) => ({ name, servers: [] })),
      })
      .expect(200);

    expect(response.body.data).toMatchObject({
      success: true,
      serversCreated: 2,
      groupsCreated: 2,
      details: ['server', 'group'].flatMap((type) =>
        batchResults.map(({ name, success }) => ({
          type,
          name,
          action: success ? 'created' : 'failed',
        })),
      ),
    });
    const servers = await mockSource.getRepository(Server).find({ order: { name: 'ASC' } });
    const groups = await mockSource.getRepository(Group).find({ order: { name: 'ASC' } });
    expect(servers.map(({ name }) => name)).toEqual(batchSuccessNames);
    expect(groups.map(({ name }) => name)).toEqual(batchSuccessNames);
    expect(await mockSource.getRepository(AuditEvent).find()).toMatchObject([
      {
        action: 'template.import',
        detail: { createdServers: 2, createdGroups: 2 },
      },
    ]);
  });

  it('paginates identical-millisecond events without gaps and escapes LIKE wildcards', async () => {
    const repo = mockSource.getRepository(AuditEvent);
    const sameTimestamp = new Date('2026-12-01T10:00:00.123Z');
    const insertedIds: string[] = [];

    for (let i = 0; i < 5; i++) {
      const saved = await repo.save(
        repo.create({
          occurredAt: sameTimestamp,
          actorUsername: i % 2 === 0 ? 'alice' : 'bob',
          actorVia: 'jwt',
          action: i < 3 ? 'server_test.update' : 'serverXtest.update',
          targetType: 'server',
          targetId: `srv-${i}`,
          outcome: 'success',
        }),
      );
      insertedIds.push(String(saved.id));
    }

    const page1 = await queryAuditEvents(2, {});
    expect(page1.hasMore).toBe(true);
    expect(page1.data.map((e) => e.id)).toEqual([insertedIds[4], insertedIds[3]]);

    const page2 = await queryAuditEvents(2, {}, (await import('../../src/services/auditService.js')).decodeAuditCursor(page1.nextCursor!)!);
    expect(page2.hasMore).toBe(true);
    expect(page2.data.map((e) => e.id)).toEqual([insertedIds[2], insertedIds[1]]);

    const { decodeAuditCursor } = await import('../../src/services/auditService.js');
    const page3 = await queryAuditEvents(2, {}, decodeAuditCursor(page2.nextCursor!)!);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextCursor).toBeNull();
    expect(page3.data.map((e) => e.id)).toEqual([insertedIds[0]]);

    // Underscore wildcard must be escaped so `server_test.` does not match `serverXtest.update`
    const escaped = await queryAuditEvents(20, { actionPrefix: 'server_test.', actor: 'alice' });
    expect(escaped.data.map((e) => e.id)).toEqual([insertedIds[2], insertedIds[0]]);
  });

  it('skips cleanup when advisory lock is held and deletes only expired rows once released', async () => {
    const repo = mockSource.getRepository(AuditEvent);
    const oldDate = new Date(Date.now() - 40 * 86_400_000);
    const freshDate = new Date(Date.now() - 5 * 86_400_000);

    await repo.save([
      repo.create({
        occurredAt: oldDate,
        actorUsername: 'admin',
        actorVia: 'jwt',
        action: 'server.delete',
        targetType: 'server',
        targetId: 'old-1',
        outcome: 'success',
      }),
      repo.create({
        occurredAt: oldDate,
        actorUsername: 'admin',
        actorVia: 'jwt',
        action: 'server.delete',
        targetType: 'server',
        targetId: 'old-2',
        outcome: 'success',
      }),
      repo.create({
        occurredAt: freshDate,
        actorUsername: 'admin',
        actorVia: 'jwt',
        action: 'server.create',
        targetType: 'server',
        targetId: 'fresh-1',
        outcome: 'success',
      }),
    ]);

    // Hold the cleanup advisory lock in a separate PostgreSQL transaction
    const lockRunner = mockSource.createQueryRunner();
    await lockRunner.connect();
    await lockRunner.startTransaction();
    try {
      await lockRunner.query('SELECT pg_advisory_xact_lock($1, 0)', [AUDIT_RETENTION_LOCK_CLASS]);
      const contested = await pruneExpiredAuditEvents(30);
      expect(contested).toEqual({ deletedCount: 0, retentionDays: 30, skipped: true });
      expect(await repo.count()).toBe(3);
    } finally {
      await lockRunner.rollbackTransaction();
      await lockRunner.release();
    }

    const cleaned = await pruneExpiredAuditEvents(30);
    expect(cleaned).toEqual({ deletedCount: 2, retentionDays: 30, skipped: false });
    const remaining = await repo.find();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].targetId).toBe('fresh-1');
  });
});
