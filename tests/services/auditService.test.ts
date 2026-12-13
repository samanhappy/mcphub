import { EventEmitter } from 'node:events';
import express from 'express';
import request from 'supertest';
import { DataSource, type QueryRunner } from 'typeorm';

const mockGetAuditDao = jest.fn();
const mockGetSystemConfigDao = jest.fn();
const mockIsAuditLoggingEnabled = jest.fn(() => true);
const mockGetAppDataSource = jest.fn();
const mockIsDatabaseInitialized = jest.fn(() => false);

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getAuditDao: () => mockGetAuditDao(),
  getSystemConfigDao: () => mockGetSystemConfigDao(),
  isAuditLoggingEnabled: () => mockIsAuditLoggingEnabled(),
}));

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () => mockGetAppDataSource(),
  isDatabaseInitialized: () => mockIsDatabaseInitialized(),
}));

jest.mock('../../src/services/replicaService.js', () => ({
  getConfigurationVersion: jest.fn(async () => '1'),
  replicaStatus: jest.fn(() => ({ nodeId: 'node-1', appliedVersion: 1, accepting: true })),
  markReplicaConfigurationDirty: jest.fn(),
}));

jest.mock('../../src/utils/replicaMode.js', () => ({
  isReplicaMode: jest.fn(() => false),
}));

import {
  AUDIT_CSV_HEADER,
  buildLoginAuditDataSourceOptions,
  closeLoginAuditPool,
  decodeAuditCursor,
  encodeAuditCursor,
  extractAuditActor,
  getLoginAuditDropCounts,
  getLoginAuditSuccessQueueDepth,
  isAuditTableAvailable,
  LOCAL_LOGIN_FAILURE_ACTION,
  LOCAL_LOGIN_SUCCESS_ACTION,
  LOGIN_AUDIT_POOL_MAX_CONNECTIONS,
  LOGIN_AUDIT_POOL_TEARDOWN_WAIT_TIMEOUT_MS,
  LOGIN_AUDIT_WRITE_TIMEOUT_MS,
  MAX_CONCURRENT_LOGIN_AUDIT_WRITES,
  MAX_LOGIN_AUDIT_SUCCESS_QUEUE_SIZE,
  MAX_LOGIN_AUDIT_SUCCESS_RETRY_ATTEMPTS,
  pruneExpiredAuditEvents,
  queryAuditEvents,
  recordAuditEvent,
  recordLoginAuditEvent,
  resetLoginAuditRuntimeForTests,
  sanitizeAuditDetail,
  sanitizeChangedFields,
  sanitizeCsvCell,
  sanitizeResourceUriForAudit,
} from '../../src/services/auditService.js';
import { AuditEvent } from '../../src/db/entities/AuditEvent.js';
import { metricsRegistry } from '../../src/services/metricsService.js';
import { logger } from '../../src/utils/logger.js';
import {
  flushAfterCommitHooks,
  isInDatabaseTransaction,
  markTransactionAborted,
  runAfterTransactionCommit,
  runInDatabaseTransaction,
  scopedDataSource,
} from '../../src/db/transactionContext.js';
import { AuditEventRepository } from '../../src/db/repositories/AuditEventRepository.js';
import { withDbRetry } from '../../src/utils/dbRetry.js';
import { replicaConfiguration, replicaRequestContext } from '../../src/middlewares/replicaConfig.js';
import {
  checkAuditAvailable,
  cleanupAuditEvents,
  exportAuditEventsHandler,
  getAuditEvents,
} from '../../src/controllers/auditController.js';
import { registerAuthorizationEvaluator } from '../../src/services/authorization/index.js';
import { authenticatedRouteRateLimiter } from '../../src/utils/rateLimit.js';

const makeFakeRunner = (): QueryRunner & {
  committed: boolean;
  rolledBack: boolean;
  released: boolean;
} => {
  const runner: any = {
    isTransactionActive: true,
    isReleased: false,
    committed: false,
    rolledBack: false,
    released: false,
    manager: {},
    connect: jest.fn(async () => undefined),
    startTransaction: jest.fn(async () => {
      runner.isTransactionActive = true;
    }),
    commitTransaction: jest.fn(async () => {
      runner.committed = true;
      runner.isTransactionActive = false;
    }),
    rollbackTransaction: jest.fn(async () => {
      runner.rolledBack = true;
      runner.isTransactionActive = false;
    }),
    release: jest.fn(async () => {
      runner.released = true;
      runner.isReleased = true;
    }),
    query: jest.fn(async () => [{ locked: true }]),
  };
  return runner;
};

describe('auditService & transactional audit foundation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsAuditLoggingEnabled.mockReturnValue(true);
    mockIsDatabaseInitialized.mockReturnValue(false);
    mockGetSystemConfigDao.mockReturnValue({
      get: jest.fn(async () => ({})),
    });
  });

  describe('field and detail sanitization', () => {
    it('collapses sensitive containers, enforces allowlist, and deduplicates changed fields', () => {
      const sanitized = sanitizeChangedFields(
        [
          'enabled',
          'env.API_KEY',
          'env.DB_PASS',
          'headers.Authorization',
          'oauth.clientSecret',
          'proxy.password',
          'proxy.url',
          'credentials.secret',
          'unknownField',
          ' enabled ',
        ],
        new Set(['enabled', 'env', 'headers', 'oauth', 'proxy']),
      );
      expect(sanitized).toEqual(['enabled', 'env', 'headers', 'oauth', 'proxy']);
      expect(sanitized.join(',')).not.toMatch(/API_KEY|DB_PASS|Authorization|clientSecret|password|url/);
    });

    it('drops non-allowlisted detail keys and caps targetIds at 50 entries', () => {
      const ids = Array.from({ length: 55 }, (_, i) => `srv-${i}`);
      const sanitized = sanitizeAuditDetail({
        count: 55,
        targetIds: ids,
        token: 'raw-secret-token',
        password: 'super-secret-password',
        body: { env: { KEY: 'secret' } },
        enabled: true,
      });

      expect(sanitized).toEqual({
        count: 55,
        targetIds: ids.slice(0, 50),
        truncated: true,
        enabled: true,
      });
      expect(JSON.stringify(sanitized)).not.toMatch(/raw-secret|super-secret|token|password|body/);
    });
  });

  describe('cursor encoding and decoding', () => {
    it('round-trips valid cursors and rejects malformed cursors', () => {
      const ts = new Date('2026-12-03T01:00:00.123Z');
      const encoded = encodeAuditCursor({ occurredAt: ts, id: '9007199254740993' });
      const decoded = decodeAuditCursor(encoded);

      expect(decoded).toEqual({ occurredAt: ts, id: '9007199254740993' });
      expect(decodeAuditCursor('')).toBeNull();
      expect(decodeAuditCursor('not-valid-json')).toBeNull();
      expect(
        decodeAuditCursor(
          Buffer.from(JSON.stringify({ v: 2, ts: ts.toISOString(), id: '1' })).toString('base64url'),
        ),
      ).toBeNull();
      expect(
        decodeAuditCursor(
          Buffer.from(JSON.stringify({ v: 1, ts: 'not-a-date', id: '1' })).toString('base64url'),
        ),
      ).toBeNull();
      expect(
        decodeAuditCursor(
          Buffer.from(JSON.stringify({ v: 1, ts: ts.toISOString(), id: '1; DROP TABLE' })).toString(
            'base64url',
          ),
        ),
      ).toBeNull();
    });
  });

  describe('transaction lifecycle, afterCommit hooks, and dbRetry guard', () => {
    it('defers afterCommit hooks inside a transaction and runs immediately outside', async () => {
      const events: string[] = [];
      await runAfterTransactionCommit(() => {
        events.push('outside');
      });
      expect(events).toEqual(['outside']);

      const runner = makeFakeRunner();
      const { lifecycle } = runInDatabaseTransaction(runner, () => {
        expect(isInDatabaseTransaction()).toBe(true);
        void runAfterTransactionCommit(() => {
          events.push('inside-deferred');
        });
      });
      expect(events).toEqual(['outside']);
      await flushAfterCommitHooks(lifecycle);
      expect(events).toEqual(['outside', 'inside-deferred']);
    });

    it('never retries failing DB operations while inside an active transaction', async () => {
      const runner = makeFakeRunner();
      const op = jest.fn(async () => {
        const err: any = new Error('connection reset');
        err.code = 'ECONNRESET';
        throw err;
      });

      const { result } = runInDatabaseTransaction(runner, () =>
        withDbRetry(op, { maxRetries: 3, initialDelayMs: 1 }),
      );
      await expect(result).rejects.toThrow('connection reset');
      expect(op).toHaveBeenCalledTimes(1);
    });
  });

  describe('single-node transaction middleware & recordAuditEvent atomicity', () => {
    const buildApp = () => {
      const app = express();
      app.use(express.json());
      app.use(replicaRequestContext);
      app.use((req, _res, next) => {
        (req as any).user = { username: 'alice', isAdmin: true };
        (req as any).authVia = 'jwt';
        next();
      });
      app.use('/api', replicaConfiguration);
      return app;
    };

    it('commits config and audit together and runs afterCommit hooks on 2xx', async () => {
      const runner = makeFakeRunner();
      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);
      const createMock = jest.fn(async (event) => ({
        id: '1',
        occurredAt: new Date(),
        ...event,
      }));
      mockGetAuditDao.mockReturnValue({ create: createMock });

      const sideEffects: string[] = [];
      const app = buildApp();
      app.post('/api/servers', async (req, res) => {
        await runAfterTransactionCommit(() => {
          sideEffects.push('reconnected-mcp');
        });
        await recordAuditEvent(req, {
          action: 'server.create',
          targetType: 'server',
          targetId: 'github',
          changedFields: ['url', 'headers.Authorization'],
        });
        expect(sideEffects).toEqual([]);
        res.status(201).json({ success: true });
      });

      const res = await request(app).post('/api/servers').send({});
      expect(res.status).toBe(201);
      expect(runner.committed).toBe(true);
      expect(runner.rolledBack).toBe(false);
      expect(runner.released).toBe(true);
      expect(sideEffects).toEqual(['reconnected-mcp']);
      expect(createMock).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUsername: 'alice',
          actorVia: 'jwt',
          action: 'server.create',
          targetType: 'server',
          targetId: 'github',
          changedFields: ['headers', 'url'],
        }),
      );
    });

    it('rolls back config, fails 503, and skips afterCommit when audit insert fails even if handler returns 200', async () => {
      const runner = makeFakeRunner();
      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);
      mockGetAuditDao.mockReturnValue({
        create: jest.fn(async () => {
          throw new Error('audit insert failed');
        }),
      });

      const sideEffects: string[] = [];
      const app = buildApp();
      app.put('/api/system-config', async (req, res) => {
        await runAfterTransactionCommit(() => {
          sideEffects.push('cache-refreshed');
        });
        try {
          await recordAuditEvent(req, {
            action: 'config.update',
            targetType: 'system_config',
            targetId: 'default',
            changedFields: ['routing.skipAuth'],
          });
          res.json({ success: true });
        } catch {
          // Even if a caller mistakenly swallows the error and attempts 200,
          // markTransactionAborted() forces rollback and 503.
          res.status(200).json({ success: true });
        }
      });

      const res = await request(app).put('/api/system-config').send({});
      expect(res.status).toBe(503);
      expect(runner.committed).toBe(false);
      expect(runner.rolledBack).toBe(true);
      expect(runner.released).toBe(true);
      expect(sideEffects).toEqual([]);
    });

    it('rolls back and skips afterCommit hooks on 4xx rejection without audit insert', async () => {
      const runner = makeFakeRunner();
      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);

      const sideEffects: string[] = [];
      const app = buildApp();
      app.delete('/api/servers/:name', async (_req, res) => {
        await runAfterTransactionCommit(() => {
          sideEffects.push('removed-from-runtime');
        });
        res.status(403).json({ success: false, message: 'Admin privileges required' });
      });

      const res = await request(app).delete('/api/servers/github');
      expect(res.status).toBe(403);
      expect(runner.committed).toBe(false);
      expect(runner.rolledBack).toBe(true);
      expect(sideEffects).toEqual([]);
    });
  });

  describe('auditController & retention cleanup', () => {
    const makeAuthedApp = (isAdmin: boolean, username = isAdmin ? 'admin' : 'viewer') => {
      const app = express();
      app.use('/api', authenticatedRouteRateLimiter);
      app.use((req, _res, next) => {
        (req as any).user = { username, isAdmin };
        (req as any).authVia = 'jwt';
        next();
      });
      app.get('/api/audit/available', checkAuditAvailable);
      app.get('/api/audit', getAuditEvents);
      app.get('/api/audit/export', exportAuditEventsHandler);
      app.delete('/api/audit/cleanup', cleanupAuditEvents);
      return app;
    };

    it('rejects non-admin access on all audit endpoints', async () => {
      const app = makeAuthedApp(false);
      expect((await request(app).get('/api/audit/available')).status).toBe(403);
      expect((await request(app).get('/api/audit')).status).toBe(403);
      expect((await request(app).get('/api/audit/export?format=jsonl')).status).toBe(403);
      expect((await request(app).delete('/api/audit/cleanup')).status).toBe(403);
    });

    it('honors delegated audit.read while requiring audit.export for export and audit.manage for cleanup', async () => {
      mockGetAuditDao.mockReturnValue({
        findByCursor: jest.fn(async () => ({ data: [], hasMore: false })),
        deleteOlderThan: jest.fn(async () => 0),
      });

      const unregister = registerAuthorizationEvaluator({
        id: 'test-audit-read-delegation',
        applies: (req) =>
          req.action === 'audit.read' ||
          req.action === 'audit.export' ||
          req.action === 'audit.manage',
        evaluate: (req) => {
          const username = req.subject.principal?.username;
          const allowed =
            (req.action === 'audit.read' && (username === 'auditor' || username === 'exporter')) ||
            (req.action === 'audit.export' && username === 'exporter');
          return {
            allowed,
            effect: allowed ? 'allow' : 'deny',
            mode: 'managed',
            reason: allowed ? 'delegated-audit-permission' : 'denied-by-test-evaluator',
            evaluatorId: 'test-audit-read-delegation',
          };
        },
      });

      try {
        const auditorApp = makeAuthedApp(false, 'auditor');
        const availRes = await request(auditorApp).get('/api/audit/available');
        expect(availRes.status).toBe(200);
        expect(availRes.body.data).toEqual({ available: true });

        const listRes = await request(auditorApp).get('/api/audit');
        expect(listRes.status).toBe(200);
        expect(listRes.body.data).toEqual([]);

        // Delegated audit.read alone must not permit audit export or cleanup
        const auditorExportRes = await request(auditorApp).get('/api/audit/export?format=jsonl');
        expect(auditorExportRes.status).toBe(403);

        const cleanupRes = await request(auditorApp).delete('/api/audit/cleanup');
        expect(cleanupRes.status).toBe(403);

        // Explicit audit.export permission permits export while keeping cleanup protected
        const exporterApp = makeAuthedApp(false, 'exporter');
        const exportRes = await request(exporterApp).get('/api/audit/export?format=jsonl');
        expect(exportRes.status).toBe(200);
        expect(exportRes.headers['x-audit-export-count']).toBe('0');
        expect((await request(exporterApp).delete('/api/audit/cleanup')).status).toBe(403);

        const viewerApp = makeAuthedApp(false, 'viewer');
        expect((await request(viewerApp).get('/api/audit/available')).status).toBe(403);
        expect((await request(viewerApp).get('/api/audit')).status).toBe(403);
        expect((await request(viewerApp).get('/api/audit/export?format=csv')).status).toBe(403);
        expect((await request(viewerApp).delete('/api/audit/cleanup')).status).toBe(403);
      } finally {
        unregister();
      }
    });

    it('validates query parameters and returns stable cursor pagination', async () => {
      const app = makeAuthedApp(true);
      const t1 = new Date('2026-12-03T01:02:00.000Z');
      const t2 = new Date('2026-12-03T01:01:00.000Z');
      mockGetAuditDao.mockReturnValue({
        findByCursor: jest.fn(async () => ({
          data: [
            {
              id: '20',
              occurredAt: t1,
              actorUsername: 'admin',
              actorVia: 'jwt',
              actorKeyId: null,
              action: 'server.create',
              targetType: 'server',
              targetId: 'srv-a',
              outcome: 'success',
              changedFields: ['url'],
              detail: null,
              ip: '127.0.0.1',
              requestId: 'req-1',
            },
            {
              id: '19',
              occurredAt: t2,
              actorUsername: 'admin',
              actorVia: 'jwt',
              actorKeyId: null,
              action: 'server.update',
              targetType: 'server',
              targetId: 'srv-a',
              outcome: 'success',
              changedFields: ['enabled'],
              detail: null,
              ip: '127.0.0.1',
              requestId: 'req-2',
            },
          ],
          hasMore: true,
        })),
        deleteOlderThan: jest.fn(async () => 7),
      });

      expect((await request(app).get('/api/audit?cursor=bad!')).status).toBe(400);
      expect((await request(app).get('/api/audit?limit=0')).status).toBe(400);
      expect((await request(app).get('/api/audit?targetType=unknown')).status).toBe(400);
      expect((await request(app).get('/api/audit?startDate=not-a-date')).status).toBe(400);
      expect((await request(app).delete('/api/audit/cleanup?days=0')).status).toBe(400);
      expect((await request(app).get('/api/audit/export?format=xml')).status).toBe(400);
      expect((await request(app).get('/api/audit/export?maxRows=0')).status).toBe(400);
      expect((await request(app).get('/api/audit/export?maxRows=10001')).status).toBe(400);
      expect((await request(app).get('/api/audit/export?targetType=unknown')).status).toBe(400);

      const pageRes = await request(app).get('/api/audit?limit=2&actionPrefix=server.');
      expect(pageRes.status).toBe(200);
      expect(pageRes.body.pagination.hasMore).toBe(true);
      expect(decodeAuditCursor(pageRes.body.pagination.nextCursor)).toEqual({
        occurredAt: t2,
        id: '19',
      });

      const cleanupRes = await request(app).delete('/api/audit/cleanup?days=30');
      expect(cleanupRes.status).toBe(200);
      expect(cleanupRes.body.data).toEqual({
        deletedCount: 7,
        retentionDays: 30,
        skipped: false,
      });
    });

    it('exports JSONL and CSV with formula-injection protection and bounded truncation headers', async () => {
      expect(sanitizeCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
      expect(sanitizeCsvCell('  +cmd|calc')).toBe("'  +cmd|calc");
      expect(sanitizeCsvCell('-1+1')).toBe("'-1+1");
      expect(sanitizeCsvCell('@evil')).toBe("'@evil");
      expect(sanitizeCsvCell('a,"b"\nc')).toBe('"a,""b""\nc"');

      const app = makeAuthedApp(true);
      const t1 = new Date('2026-12-03T01:02:00.000Z');
      const t2 = new Date('2026-12-03T01:01:00.000Z');
      const sampleEvents = [
        {
          id: '20',
          occurredAt: t1,
          actorUsername: 'admin',
          actorVia: 'jwt',
          actorKeyId: null,
          action: 'server.create',
          targetType: 'server',
          targetId: '=HYPERLINK("http://evil")',
          outcome: 'success',
          changedFields: ['url'],
          detail: { serverName: 'srv,a' },
          ip: '127.0.0.1',
          requestId: 'req-1',
        },
        {
          id: '19',
          occurredAt: t2,
          actorUsername: 'admin',
          actorVia: 'jwt',
          actorKeyId: null,
          action: 'server.update',
          targetType: 'server',
          targetId: 'srv-a',
          outcome: 'success',
          changedFields: ['enabled'],
          detail: null,
          ip: '127.0.0.1',
          requestId: 'req-2',
        },
      ];

      const findByCursor = jest.fn(async (limit: number) => ({
        data: sampleEvents.slice(0, limit),
        hasMore: sampleEvents.length > limit,
      }));
      mockGetAuditDao.mockReturnValue({
        findByCursor,
        deleteOlderThan: jest.fn(async () => 0),
      });

      const jsonlRes = await request(app).get('/api/audit/export?format=jsonl&actor=admin');
      expect(jsonlRes.status).toBe(200);
      expect(jsonlRes.headers['content-type']).toContain('application/x-ndjson');
      expect(jsonlRes.headers['cache-control']).toBe('no-store');
      expect(jsonlRes.headers['x-content-type-options']).toBe('nosniff');
      expect(jsonlRes.headers['content-disposition']).toMatch(
        /^attachment; filename="mcphub-audit-\d{4}-\d{2}-\d{2}\.jsonl"$/,
      );
      expect(jsonlRes.headers['x-audit-export-count']).toBe('2');
      expect(jsonlRes.headers['x-audit-export-truncated']).toBe('false');
      const jsonlLines = jsonlRes.text.trim().split('\n');
      expect(jsonlLines).toHaveLength(2);
      expect(JSON.parse(jsonlLines[0])).toMatchObject({
        id: '20',
        occurredAt: '2026-12-03T01:02:00.000Z',
        action: 'server.create',
      });

      const csvRes = await request(app).get('/api/audit/export?format=csv&maxRows=1');
      expect(csvRes.status).toBe(200);
      expect(csvRes.headers['content-type']).toContain('text/csv');
      expect(csvRes.headers['x-audit-export-count']).toBe('1');
      expect(csvRes.headers['x-audit-export-truncated']).toBe('true');
      const csvLines = csvRes.text.trim().split('\n');
      expect(csvLines).toHaveLength(2);
      expect(csvLines[0]).toBe(AUDIT_CSV_HEADER);
      // Formula-prefixed targetId is neutralized with leading single quote and RFC-4180 escaped
      expect(csvLines[1]).toContain('"\'=HYPERLINK(""http://evil"")"');
    });

    it('rejects out-of-range bigint cursor IDs with null and HTTP 400', async () => {
      const zeroCursor = Buffer.from(
        JSON.stringify({ v: 1, ts: '2026-12-03T01:02:00.000Z', id: '0' }),
        'utf8',
      ).toString('base64url');
      const overflowCursor = Buffer.from(
        JSON.stringify({ v: 1, ts: '2026-12-03T01:02:00.000Z', id: '9223372036854775808' }),
        'utf8',
      ).toString('base64url');
      const maxValidCursor = Buffer.from(
        JSON.stringify({ v: 1, ts: '2026-12-03T01:02:00.000Z', id: '9223372036854775807' }),
        'utf8',
      ).toString('base64url');

      expect(decodeAuditCursor(zeroCursor)).toBeNull();
      expect(decodeAuditCursor(overflowCursor)).toBeNull();
      expect(decodeAuditCursor(maxValidCursor)?.id).toBe('9223372036854775807');

      const app = makeAuthedApp(true);
      expect((await request(app).get(`/api/audit?cursor=${zeroCursor}`)).status).toBe(400);
      expect((await request(app).get(`/api/audit?cursor=${overflowCursor}`)).status).toBe(400);
    });

    it('returns skipped=true and HTTP 409 when cleanup advisory lock is held elsewhere', async () => {
      const deleteOlderThan = jest.fn(async () => 9);
      mockGetAuditDao.mockReturnValue({ deleteOlderThan });
      const runner = makeFakeRunner();
      (runner.query as jest.Mock).mockResolvedValueOnce([{ locked: false }]);
      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);

      const app = makeAuthedApp(true);
      const res = await request(app).delete('/api/audit/cleanup');
      expect(res.status).toBe(409);
      expect(res.body.success).toBe(false);
      expect(res.body.data).toMatchObject({ deletedCount: 0, skipped: true });
      expect(deleteOlderThan).not.toHaveBeenCalled();
      expect(runner.rolledBack).toBe(true);
      expect(runner.released).toBe(true);
    });

    it('extracts actorKeyId only for bearer authentication and validates IP addresses', async () => {
      const deleteOlderThan = jest.fn(async () => 4);
      mockGetAuditDao.mockReturnValue({ deleteOlderThan });
      mockGetSystemConfigDao.mockReturnValue({
        get: jest.fn(async () => ({ audit: { retentionDays: 90 } })),
      });

      const pruned = await pruneExpiredAuditEvents();
      expect(pruned).toEqual({ deletedCount: 4, retentionDays: 90, skipped: false });
      expect(deleteOlderThan).toHaveBeenCalledTimes(1);

      const bearerActor = extractAuditActor({
        user: { username: 'ops' },
        authVia: 'bearer',
        bearerKey: { id: 'key-123' },
        ip: '::ffff:10.0.0.1',
        requestId: 'req-9',
      } as unknown as express.Request);
      expect(bearerActor).toEqual({
        actorUsername: 'ops',
        actorVia: 'bearer',
        actorKeyId: 'key-123',
        ip: '::ffff:10.0.0.1',
        requestId: 'req-9',
      });

      const spoofedIpActor = extractAuditActor({
        user: { username: 'ops' },
        authVia: 'jwt',
        ip: '1.2.3.4, spoofed-proxy',
      } as unknown as express.Request);
      expect(spoofedIpActor.ip).toBeNull();
      expect(spoofedIpActor.actorKeyId).toBeNull();

      const zonedIpv6Actor = extractAuditActor({
        user: { username: 'ops' },
        authVia: 'jwt',
        ip: 'fe80::1%eth0',
      } as unknown as express.Request);
      expect(zonedIpv6Actor.ip).toBeNull();
    });
  });

  describe('Round 1 & 2 hardening safeguards', () => {
    it('hashes resourceUri irreversibly across URL, protocol-relative, and data URIs', () => {
      const httpsHash = sanitizeResourceUriForAudit(
        'https://alice:top-secret@example.com/path/doc?sig=abc#frag',
      );
      const relativeHash = sanitizeResourceUriForAudit('//alice:secret@example.com/path/doc?token=1');
      const dataHash = sanitizeResourceUriForAudit('data:text/plain;base64,VE9QLVNFQ1JFVA==');

      expect(httpsHash).toMatch(/^sha256:[0-9a-f]{24}$/);
      expect(relativeHash).toMatch(/^sha256:[0-9a-f]{24}$/);
      expect(dataHash).toMatch(/^sha256:[0-9a-f]{24}$/);
      expect(httpsHash).not.toContain('top-secret');
      expect(relativeHash).not.toContain('secret');
      expect(dataHash).not.toContain('VE9QLVNFQ1JFVA');
      expect(sanitizeResourceUriForAudit('  https://example.com/a  ')).toBe(
        sanitizeResourceUriForAudit('https://example.com/a'),
      );
      expect(
        sanitizeAuditDetail({ resourceUri: 'https://user:pass@host.local/a?token=123#sec' }),
      ).toEqual({
        resourceUri: sanitizeResourceUriForAudit('https://user:pass@host.local/a?token=123#sec'),
      });
    });

    it('rejects scopedDataSource DB writes after transaction rollback/abort and never runs hooks on aborted lifecycle', async () => {
      const runner = makeFakeRunner();
      const baseSource = {
        manager: { sourceId: 'global' },
        getRepository: jest.fn(),
        query: jest.fn(),
      } as unknown as DataSource;

      // Outside TX returns base source directly
      expect(scopedDataSource(baseSource)).toBe(baseSource);

      let insideHookTx = true;
      const abortedHook = jest.fn();
      const { result, lifecycle } = runInDatabaseTransaction(runner, async () => {
        await runAfterTransactionCommit(() => {
          insideHookTx = isInDatabaseTransaction();
        });
        expect(() => scopedDataSource(baseSource)).not.toThrow();
        markTransactionAborted();
        expect(() => scopedDataSource(baseSource)).toThrow('Database transaction is no longer active');

        // Simulate runner already deactivated while lifecycle is aborted
        runner.isTransactionActive = false;
        await runAfterTransactionCommit(abortedHook);
      });
      await result;
      expect(abortedHook).not.toHaveBeenCalled();

      await runner.commitTransaction();
      await runInDatabaseTransaction(runner, () => flushAfterCommitHooks(lifecycle)).result;
      expect(insideHookTx).toBe(false);
    });

    it('returns 503 for single-node PG config mutations while database is uninitialized/reconnecting', async () => {
      mockIsAuditLoggingEnabled.mockReturnValue(true);
      mockIsDatabaseInitialized.mockReturnValue(false);

      const app = express();
      app.use(express.json());
      app.use('/api', replicaConfiguration);
      const handlerSpy = jest.fn((_req, res) => res.json({ success: true }));
      app.put('/api/system-config', handlerSpy);

      const res = await request(app).put('/api/system-config').send({ audit: { retentionDays: 90 } });
      expect(res.status).toBe(503);
      expect(handlerSpy).not.toHaveBeenCalled();
    });

    it('blocks new queries on client disconnect and waits for in-flight query before rollback', async () => {
      const queryLog: string[] = [];
      let releaseSelect!: () => void;
      const selectGate = new Promise<void>((resolve) => {
        releaseSelect = resolve;
      });
      const runner = makeFakeRunner();
      (runner.query as jest.Mock).mockImplementation(async (sql: string) => {
        queryLog.push(sql);
        if (sql === 'SELECT_WAIT') {
          await selectGate;
        }
        return [];
      });
      (runner.rollbackTransaction as jest.Mock).mockImplementation(async () => {
        queryLog.push('ROLLBACK');
        runner.rolledBack = true;
        runner.isTransactionActive = false;
      });

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);

      const res = new EventEmitter() as any;
      res.statusCode = 200;
      res.writableEnded = false;
      res.destroyed = false;
      res.setHeader = jest.fn();
      res.removeHeader = jest.fn();
      res.status = jest.fn(() => res);
      res.json = jest.fn(() => res);
      res.end = jest.fn(() => {
        res.writableEnded = true;
        return res;
      });

      const req = { method: 'PUT', path: '/system-config', destroyed: false } as any;

      let selectPromise!: Promise<unknown>;
      let rejectedAfterClose: Error | null = null;
      await new Promise<void>((resolveNext) => {
        void replicaConfiguration(req, res, (() => {
          selectPromise = runner.query('SELECT_WAIT');
          res.emit('close');
          void runner
            .query('UPDATE_AFTER_CLOSE')
            .catch((err: Error) => {
              rejectedAfterClose = err;
            })
            .finally(resolveNext);
        }) as any);
      });

      expect(rejectedAfterClose).toBeInstanceOf(Error);
      expect((rejectedAfterClose as Error).message).toBe('Database transaction is no longer active');
      // Rollback must wait for the already-started SELECT_WAIT before running
      expect(queryLog).toEqual(['SELECT_WAIT']);

      releaseSelect();
      await selectPromise;
      await new Promise((r) => setTimeout(r, 10));
      expect(queryLog).toEqual(['SELECT_WAIT', 'ROLLBACK']);
      expect(runner.rolledBack).toBe(true);
      expect(runner.released).toBe(true);
    });

    it('does not misclassify completed body req.destroyed=true as client disconnect', async () => {
      const runner = makeFakeRunner();
      mockIsAuditLoggingEnabled.mockReturnValue(true);
      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);

      const res = new EventEmitter() as any;
      res.statusCode = 200;
      res.writableEnded = false;
      res.destroyed = false;
      res.setHeader = jest.fn();
      res.removeHeader = jest.fn();
      let endDone!: () => void;
      const ended = new Promise<void>((resolve) => {
        endDone = resolve;
      });
      res.end = jest.fn(() => {
        res.writableEnded = true;
        endDone();
        return res;
      });

      const req = {
        method: 'PUT',
        path: '/system-config',
        destroyed: true,
        complete: true,
        socket: { destroyed: false },
      } as any;

      let nextCalled = false;
      await replicaConfiguration(req, res, (() => {
        nextCalled = true;
        res.end(JSON.stringify({ success: true }));
      }) as any);

      await ended;
      expect(nextCalled).toBe(true);
      expect(runner.committed).toBe(true);
      expect(runner.rolledBack).toBe(false);
      expect(runner.released).toBe(true);
      expect(res.statusCode).toBe(200);
    });

    it('rejects concurrent non-cleanup runner queries while async rollbackTransaction is in flight', async () => {
      const queryLog: string[] = [];
      let rollbackStarted!: () => void;
      const onRollbackStarted = new Promise<void>((resolve) => {
        rollbackStarted = resolve;
      });
      let releaseRollback!: () => void;
      const rollbackGate = new Promise<void>((resolve) => {
        releaseRollback = resolve;
      });

      const runner = makeFakeRunner();
      (runner.query as jest.Mock).mockImplementation(async (sql: string) => {
        queryLog.push(sql);
        return [];
      });
      (runner.rollbackTransaction as jest.Mock).mockImplementation(async () => {
        rollbackStarted();
        await rollbackGate;
        await runner.query('ROLLBACK');
        runner.rolledBack = true;
        runner.isTransactionActive = false;
      });

      mockIsAuditLoggingEnabled.mockReturnValue(true);
      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);

      const res = new EventEmitter() as any;
      res.statusCode = 200;
      res.writableEnded = false;
      res.destroyed = false;
      res.setHeader = jest.fn();
      res.removeHeader = jest.fn();
      res.end = jest.fn(() => {
        res.writableEnded = true;
        return res;
      });
      const req = { method: 'PUT', path: '/system-config', destroyed: false } as any;

      await new Promise<void>((resolveNext) => {
        void replicaConfiguration(req, res, (() => {
          void runner.query('SELECT_BEFORE_CLOSE').then(() => {
            res.emit('close');
            resolveNext();
          });
        }) as any);
      });

      await onRollbackStarted;
      await expect(runner.query('UPDATE_DURING_ROLLBACK')).rejects.toThrow(
        'Database transaction is no longer active',
      );

      releaseRollback();
      await new Promise((r) => setTimeout(r, 10));
      expect(queryLog).toEqual(['SELECT_BEFORE_CLOSE', 'ROLLBACK']);
      expect(runner.rolledBack).toBe(true);
      expect(runner.released).toBe(true);
    });

    it('unwinds nested savepoint transactions completely before releasing runner on disconnect', async () => {
      let depth = 2;
      let activeOnRelease = true;
      const runner = makeFakeRunner();
      (runner.rollbackTransaction as jest.Mock).mockImplementation(async () => {
        depth -= 1;
        if (depth <= 0) {
          runner.rolledBack = true;
          runner.isTransactionActive = false;
        }
      });
      (runner.release as jest.Mock).mockImplementation(async () => {
        activeOnRelease = runner.isTransactionActive;
        runner.released = true;
        runner.isReleased = true;
      });

      mockIsAuditLoggingEnabled.mockReturnValue(true);
      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);

      const res = new EventEmitter() as any;
      res.statusCode = 200;
      res.writableEnded = false;
      res.destroyed = false;
      res.setHeader = jest.fn();
      res.removeHeader = jest.fn();
      res.end = jest.fn(() => res);
      const req = { method: 'PUT', path: '/groups/g1', destroyed: false } as any;

      await new Promise<void>((resolveNext) => {
        void replicaConfiguration(req, res, (() => {
          res.emit('close');
          resolveNext();
        }) as any);
      });

      await new Promise((r) => setTimeout(r, 10));
      expect(runner.rollbackTransaction).toHaveBeenCalledTimes(2);
      expect(depth).toBe(0);
      expect(runner.isTransactionActive).toBe(false);
      expect(activeOnRelease).toBe(false);
      expect(runner.released).toBe(true);
    });

    it('requires active DB transaction in recordAuditEvent when database is initialized', async () => {
      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAuditDao.mockReturnValue({ create: jest.fn() });

      await expect(
        recordAuditEvent({ user: { username: 'admin' } } as unknown as express.Request, {
          action: 'server.update',
          targetType: 'server',
          targetId: 'srv1',
        }),
      ).rejects.toThrow('Audit event requires an active database transaction');
    });

    it('builds composite (occurredAt, id) cursor predicate for same-millisecond pagination', async () => {
      const sameTs = new Date('2026-12-03T01:02:00.123Z');
      const qb: any = {
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn(async () => [
          { id: '9', occurredAt: sameTs },
          { id: '8', occurredAt: sameTs },
          { id: '7', occurredAt: sameTs },
        ]),
      };
      mockGetAppDataSource.mockReturnValue({
        getRepository: () => ({
          createQueryBuilder: () => qb,
        }),
      } as unknown as DataSource);

      const repo = new AuditEventRepository();
      const page = await repo.findByCursor(2, { actionPrefix: 'server_%\\' }, { occurredAt: sameTs, id: '10' });

      expect(qb.andWhere).toHaveBeenCalledWith(
        "audit.action LIKE :actionPrefix ESCAPE '\\'",
        { actionPrefix: 'server\\_\\%\\\\%' },
      );
      expect(qb.andWhere).toHaveBeenCalledWith(
        '(audit.occurredAt < :cursorTs OR (audit.occurredAt = :cursorTs AND audit.id < :cursorId))',
        { cursorTs: sameTs, cursorId: '10' },
      );
      expect(page.hasMore).toBe(true);
      expect(page.data.map((row) => row.id)).toEqual(['9', '8']);
    });
  });

  describe('queryAuditEvents error when audit disabled', () => {
    it('throws when audit DAO is unavailable', async () => {
      mockGetAuditDao.mockReturnValue(undefined);
      await expect(queryAuditEvents(10)).rejects.toThrow(
        'Audit logging is only available in PostgreSQL database mode',
      );
    });
  });

  describe('local sign-in audit helpers (recordLoginAuditEvent)', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      resetLoginAuditRuntimeForTests();
      metricsRegistry.resetMetrics();
      mockIsAuditLoggingEnabled.mockReturnValue(true);
      mockIsDatabaseInitialized.mockReturnValue(false);
    });

    afterEach(() => {
      resetLoginAuditRuntimeForTests();
    });

    it('records success event with exact verified username (including whitespace) and actorVia=password', async () => {
      const createMock = jest.fn(async (event) => ({
        id: '101',
        occurredAt: new Date(),
        ...event,
      }));
      mockGetAuditDao.mockReturnValue({ create: createMock });

      const req = {
        ip: '198.51.100.12',
        requestId: 'req-login-ok',
        body: { username: 'AdminInput', password: 'super-secret-password' },
      } as unknown as express.Request;

      const saved = await recordLoginAuditEvent(req, {
        outcome: 'success',
        verifiedUsername: ' alice ',
      });

      expect(saved?.id).toBe('101');
      expect(createMock).toHaveBeenCalledTimes(1);
      expect(createMock).toHaveBeenCalledWith({
        occurredAt: expect.any(Date),
        actorUsername: ' alice ',
        actorVia: 'password',
        actorKeyId: null,
        action: LOCAL_LOGIN_SUCCESS_ACTION,
        targetType: 'user',
        targetId: ' alice ',
        outcome: 'success',
        changedFields: null,
        detail: null,
        ip: '198.51.100.12',
        requestId: 'req-login-ok',
      });
    });

    it('records fixed unknown targetId for unknown/lookup failures and verified target for matched accounts', async () => {
      const createMock = jest.fn(async (event) => ({
        id: '102',
        occurredAt: new Date(),
        ...event,
      }));
      mockGetAuditDao.mockReturnValue({ create: createMock });

      const req = {
        ip: '203.0.113.9',
        requestId: 'req-login-fail',
        body: { username: 'mistyped-secret-token', password: 'wrong-password-secret' },
      } as unknown as express.Request;

      await recordLoginAuditEvent(req, {
        outcome: 'failure',
        reason: 'unknown_user',
      });
      await recordLoginAuditEvent(req, {
        outcome: 'failure',
        reason: 'lookup_error',
      });
      await recordLoginAuditEvent(req, {
        outcome: 'failure',
        reason: 'invalid_password',
        verifiedTargetUsername: ' alice ',
      });

      expect(createMock).toHaveBeenCalledTimes(3);
      expect(createMock.mock.calls[0][0]).toEqual({
        occurredAt: expect.any(Date),
        actorUsername: 'anonymous',
        actorVia: 'password',
        actorKeyId: null,
        action: LOCAL_LOGIN_FAILURE_ACTION,
        targetType: 'user',
        targetId: 'unknown',
        outcome: 'failure',
        changedFields: null,
        detail: { reason: 'unknown_user' },
        ip: '203.0.113.9',
        requestId: 'req-login-fail',
      });
      expect(createMock.mock.calls[1][0].targetId).toBe('unknown');
      expect(createMock.mock.calls[1][0].detail).toEqual({ reason: 'lookup_error' });
      expect(createMock.mock.calls[2][0].targetId).toBe(' alice ');
      expect(createMock.mock.calls[2][0].actorUsername).toBe('anonymous');
      expect(JSON.stringify(createMock.mock.calls)).not.toContain('wrong-password-secret');
      expect(JSON.stringify(createMock.mock.calls)).not.toContain('mistyped-secret-token');
    });

    it('executes login audit write outside any ambient database transaction', async () => {
      const observedInTx: boolean[] = [];
      mockGetAuditDao.mockReturnValue({
        create: jest.fn(async (event) => {
          observedInTx.push(isInDatabaseTransaction());
          return { id: '103', occurredAt: new Date(), ...event };
        }),
      });
      const runner = makeFakeRunner();
      const req = { ip: '127.0.0.1', requestId: 'req-tx-escape' } as unknown as express.Request;

      const { result } = runInDatabaseTransaction(runner, () =>
        recordLoginAuditEvent(req, {
          outcome: 'failure',
          verifiedTargetUsername: 'alice',
          reason: 'invalid_password',
        }),
      );
      await result;

      expect(observedInTx).toEqual([false]);
    });

    it('is a silent no-op in file mode when audit logging is disabled', async () => {
      mockIsAuditLoggingEnabled.mockReturnValue(false);
      const createMock = jest.fn();
      mockGetAuditDao.mockReturnValue({ create: createMock });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        const res = await recordLoginAuditEvent(
          { ip: '127.0.0.1' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
        );
        expect(res).toBeNull();
        expect(createMock).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('logs sanitized operational error and returns null when audit write fails', async () => {
      const dbError = Object.assign(
        new Error('INSERT failed for password=SecretPassword123 user=alice token=jwt-tok'),
        { code: '57P01' },
      );
      mockGetAuditDao.mockReturnValue({
        create: jest.fn(async () => {
          throw dbError;
        }),
      });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        const req = {
          ip: '127.0.0.1',
          requestId: 'req-fail-log',
          body: { username: 'alice', password: 'SecretPassword123' },
        } as unknown as express.Request;
        const result = await recordLoginAuditEvent(req, {
          outcome: 'failure',
          verifiedTargetUsername: 'alice',
          reason: 'invalid_password',
        });

        expect(result).toBeNull();
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const loggedText = JSON.stringify(errorSpy.mock.calls[0]);
        expect(loggedText).toContain('auth.login.failure');
        expect(loggedText).toContain('req-fail-log');
        expect(loggedText).toContain('57P01');
        expect(loggedText).not.toContain('SecretPassword123');
        expect(loggedText).not.toContain('jwt-tok');
        expect(loggedText).not.toContain('alice');
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('bounds slow audit writes with timeout, enforces concurrency cap until settlement, and absorbs late rejection', async () => {
      const pendingResolvers: Array<() => void> = [];
      let rejectFirstLate!: (err: Error) => void;
      const createMock = jest
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectFirstLate = reject;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              pendingResolvers.push(() => resolve({ id: '2', occurredAt: new Date() }));
            }),
        )
        .mockImplementationOnce(async (event) => ({ id: '3', occurredAt: new Date(), ...event }));
      mockGetAuditDao.mockReturnValue({ create: createMock });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        expect(MAX_CONCURRENT_LOGIN_AUDIT_WRITES).toBe(2);

        const firstPromise = recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-timeout-1' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 25 },
        );
        const secondPromise = recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-timeout-2' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 25 },
        );

        // A 3rd failure write while 2 slots are occupied must skip immediately without hitting the DAO.
        const thirdResult = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-capped-3' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 25 },
        );
        expect(thirdResult).toBeNull();
        expect(createMock).toHaveBeenCalledTimes(2);
        expect(errorSpy).toHaveBeenCalledWith('Login audit write skipped due to concurrency limit', {
          action: 'auth.login.failure',
          outcome: 'failure',
          requestId: 'req-capped-3',
          maxConcurrent: MAX_CONCURRENT_LOGIN_AUDIT_WRITES,
        });

        expect(await firstPromise).toBeNull();
        expect(await secondPromise).toBeNull();
        expect(errorSpy).toHaveBeenCalledWith(
          'Login audit write timed out',
          expect.objectContaining({
            action: 'auth.login.failure',
            outcome: 'failure',
            requestId: 'req-timeout-1',
            timeoutMs: 25,
          }),
        );
        expect(getLoginAuditDropCounts()).toEqual({
          success: { cap_skip: 0, timeout: 0, queue_overflow: 0, write_error: 0 },
          failure: { cap_skip: 1, timeout: 2, queue_overflow: 0, write_error: 0 },
        });
        expect(getLoginAuditSuccessQueueDepth()).toBe(0);

        // Settle both underlying writes; slots are released only once settled.
        rejectFirstLate(new Error('late secret failure'));
        pendingResolvers.forEach((resolve) => resolve());
        await new Promise((resolve) => setTimeout(resolve, 15));

        const recovered = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-recovered' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
        );
        expect(recovered?.id).toBe('3');
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('releases late-arriving TypeORM PostgresQueryRunner pool clients after connect timeout and holds concurrency slots until release', async () => {
      const ds = new DataSource({
        type: 'postgres',
        host: '127.0.0.1',
        database: 'test',
        username: 'test',
        password: 'pw',
      });

      const releaseSpies: jest.Mock[] = [];
      const pendingConnects: Array<() => void> = [];
      let connectCount = 0;

      (ds.driver as any).master = {
        connect: jest.fn(
          (cb: (err: Error | null, client?: unknown, release?: () => void) => void) => {
            connectCount += 1;
            const release = jest.fn();
            releaseSpies.push(release);
            const client = {
              query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
              on: jest.fn(),
              removeListener: jest.fn(),
            };
            if (connectCount <= 2) {
              pendingConnects.push(() => cb(null, client, release));
              return;
            }
            cb(null, client, release);
          },
        ),
      };

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue(ds);
      const createMock = jest.fn(async (event) => ({
        id: '201',
        occurredAt: new Date(),
        ...event,
      }));
      mockGetAuditDao.mockReturnValue({ create: createMock });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        const p1 = recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-pg-connect-1' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 25 },
        );
        const p2 = recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-pg-connect-2' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 25 },
        );

        expect(await p1).toBeNull();
        expect(await p2).toBeNull();

        // While the two late connect() calls are still pending, slots stay held so a 3rd write skips.
        const p3 = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-pg-connect-3' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 25 },
        );
        expect(p3).toBeNull();
        expect(connectCount).toBe(2);
        expect(createMock).not.toHaveBeenCalled();

        // Once the late clients arrive, TypeORM must release both back to the pool and free the slots.
        pendingConnects.forEach((resolveClient) => resolveClient());
        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(releaseSpies[0]).toHaveBeenCalledTimes(1);
        expect(releaseSpies[1]).toHaveBeenCalledTimes(1);
        expect(createMock).not.toHaveBeenCalled();

        const recovered = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-pg-connect-4' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
        );
        expect(recovered?.id).toBe('201');
        expect(createMock).toHaveBeenCalledTimes(1);
        expect(releaseSpies[2]).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('resolves dataSource inside runOutsideDatabaseTransaction so an aborted outer transaction never throws or leaks slots', async () => {
      const createMock = jest.fn(async (event) => ({
        id: '301',
        occurredAt: new Date(),
        ...event,
      }));
      mockGetAuditDao.mockReturnValue({ create: createMock });
      mockIsDatabaseInitialized.mockReturnValue(false);
      mockGetAppDataSource.mockImplementation(() => scopedDataSource({} as DataSource));

      const outerRunner = makeFakeRunner();
      for (let i = 0; i < 3; i += 1) {
        const { result } = runInDatabaseTransaction(outerRunner, async () => {
          markTransactionAborted();
          return await recordLoginAuditEvent(
            { ip: '127.0.0.1', requestId: `req-aborted-outer-${i}` } as unknown as express.Request,
            { outcome: 'failure', reason: 'unknown_user' },
          );
        });
        const saved = await result;
        expect(saved?.id).toBe('301');
      }
      expect(createMock).toHaveBeenCalledTimes(3);
    });

    it('preserves single-space actor and targetId filters in auditController.getAuditEvents', async () => {
      const findByCursorMock = jest.fn(async () => ({ data: [], hasMore: false }));
      mockGetAuditDao.mockReturnValue({ findByCursor: findByCursorMock });

      const app = express();
      app.use((req, _res, next) => {
        (req as express.Request & { user?: { username: string; isAdmin: boolean } }).user = {
          username: 'admin',
          isAdmin: true,
        };
        next();
      });
      app.get('/api/audit', getAuditEvents);

      await request(app).get('/api/audit?actor=%20&targetId=%20').expect(200);
      expect(findByCursorMock).toHaveBeenCalledWith(50, { actor: ' ', targetId: ' ' }, undefined);
    });

    it('aborts without SET LOCAL, INSERT, or COMMIT when startTransaction (BEGIN) resolves after deadline', async () => {
      let releaseBegin!: () => void;
      const beginGate = new Promise<void>((resolve) => {
        releaseBegin = resolve;
      });
      const runner = makeFakeRunner();
      runner.isTransactionActive = false;
      (runner.startTransaction as jest.Mock).mockImplementation(async () => {
        await beginGate;
        runner.isTransactionActive = true;
      });

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);
      const createMock = jest.fn(async (event) => ({
        id: '401',
        occurredAt: new Date(),
        ...event,
      }));
      mockGetAuditDao.mockReturnValue({ create: createMock });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        const result = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-late-begin' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 25 },
        );
        expect(result).toBeNull();
        expect(errorSpy).toHaveBeenCalledWith(
          'Login audit write timed out',
          expect.objectContaining({
            action: 'auth.login.failure',
            outcome: 'failure',
            requestId: 'req-late-begin',
            timeoutMs: 25,
            commitDispatched: false,
          }),
        );

        releaseBegin();
        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(runner.query).not.toHaveBeenCalled();
        expect(createMock).not.toHaveBeenCalled();
        expect(runner.commitTransaction).not.toHaveBeenCalled();
        expect(runner.rollbackTransaction).toHaveBeenCalledTimes(1);
        expect(runner.release).toHaveBeenCalledTimes(1);

        // Verify concurrency slot was released after delayed BEGIN rolled back.
        const secondRunner = makeFakeRunner();
        secondRunner.isTransactionActive = false;
        mockGetAppDataSource.mockReturnValue({
          createQueryRunner: () => secondRunner,
        } as unknown as DataSource);
        const recovered = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-after-late-begin' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
        );
        expect(recovered?.id).toBe('401');
        expect(createMock).toHaveBeenCalledTimes(1);
        expect(secondRunner.commitTransaction).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('aborts without INSERT or COMMIT when SET LOCAL resolves after deadline', async () => {
      let releaseSetLocal!: () => void;
      const setLocalGate = new Promise<void>((resolve) => {
        releaseSetLocal = resolve;
      });
      const runner = makeFakeRunner();
      runner.isTransactionActive = false;
      (runner.query as jest.Mock).mockImplementationOnce(async () => {
        await setLocalGate;
        return [];
      });

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);
      const createMock = jest.fn(async (event) => ({
        id: '402',
        occurredAt: new Date(),
        ...event,
      }));
      mockGetAuditDao.mockReturnValue({ create: createMock });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        const result = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-late-setlocal' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 25 },
        );
        expect(result).toBeNull();

        releaseSetLocal();
        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(runner.query).toHaveBeenCalledTimes(1);
        expect(runner.query).toHaveBeenCalledWith(
          expect.stringMatching(/^SET LOCAL lock_timeout = '\d+ms'$/),
        );
        expect(createMock).not.toHaveBeenCalled();
        expect(runner.commitTransaction).not.toHaveBeenCalled();
        expect(runner.rollbackTransaction).toHaveBeenCalledTimes(1);
        expect(runner.release).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('aborts without INSERT or COMMIT when the second SET LOCAL resolves after deadline', async () => {
      let releaseStatementTimeout!: () => void;
      const statementTimeoutGate = new Promise<void>((resolve) => {
        releaseStatementTimeout = resolve;
      });
      const runner = makeFakeRunner();
      runner.isTransactionActive = false;
      (runner.query as jest.Mock)
        .mockResolvedValueOnce([])
        .mockImplementationOnce(async () => {
          await statementTimeoutGate;
          return [];
        });

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);
      const createMock = jest.fn(async (event) => ({
        id: '402b',
        occurredAt: new Date(),
        ...event,
      }));
      mockGetAuditDao.mockReturnValue({ create: createMock });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        const result = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-late-second-setlocal' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 25 },
        );
        expect(result).toBeNull();

        releaseStatementTimeout();
        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(runner.query).toHaveBeenCalledTimes(2);
        expect(runner.query).toHaveBeenNthCalledWith(
          2,
          expect.stringMatching(/^SET LOCAL statement_timeout = '\d+ms'$/),
        );
        expect(createMock).not.toHaveBeenCalled();
        expect(runner.commitTransaction).not.toHaveBeenCalled();
        expect(runner.rollbackTransaction).toHaveBeenCalledTimes(1);
        expect(runner.release).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('isolates initialized Postgres login audit writes into a dedicated bounded pool and closes it cleanly', async () => {
      const primarySource = new DataSource({
        type: 'postgres',
        host: '127.0.0.1',
        port: 5432,
        username: 'mcphub',
        password: 'pw',
        database: 'mcphub',
        schema: 'custom_audit',
        extra: {
          max: 1,
          connectionTimeoutMillis: 60000,
          options: '-c search_path=custom_audit',
        },
      });

      const auditOptions = buildLoginAuditDataSourceOptions(primarySource);
      expect(auditOptions.type).toBe('postgres');
      expect(auditOptions.applicationName).toBe('mcphub-login-audit');
      expect(auditOptions.entities).toEqual([AuditEvent]);
      expect(auditOptions.subscribers).toEqual([]);
      expect(auditOptions.migrations).toEqual([]);
      expect(auditOptions.synchronize).toBe(false);
      expect(auditOptions.schema).toBe('custom_audit');
      expect(auditOptions.extra).toMatchObject({
        application_name: 'mcphub-login-audit',
        max: LOGIN_AUDIT_POOL_MAX_CONNECTIONS,
        connectionTimeoutMillis: LOGIN_AUDIT_WRITE_TIMEOUT_MS,
        options: '-c search_path=custom_audit',
      });

      const urlPrimarySource = new DataSource({
        type: 'postgres',
        url: 'postgresql://mcphub:pw@127.0.0.1:5432/mcphub?application_name=prod-app&sslmode=disable',
      });
      const urlAuditOptions = buildLoginAuditDataSourceOptions(urlPrimarySource);
      expect(urlAuditOptions.applicationName).toBe('prod-app:login-audit');
      expect(urlAuditOptions.extra).toMatchObject({
        application_name: 'prod-app:login-audit',
      });
      const parsedAuditUrl = new URL(String(urlAuditOptions.url));
      expect(parsedAuditUrl.searchParams.get('application_name')).toBe('prod-app:login-audit');
      expect(parsedAuditUrl.searchParams.get('sslmode')).toBe('disable');

      const unixSocketSource = new DataSource({
        type: 'postgres',
        url: 'postgres://mcphub:pw@/mcphub?host=%2Fvar%2Frun%2Fpostgresql&application_name=sock-app',
      });
      const unixSocketAuditOptions = buildLoginAuditDataSourceOptions(unixSocketSource);
      expect(unixSocketAuditOptions.applicationName).toBe('sock-app:login-audit');
      expect(unixSocketAuditOptions.extra).toMatchObject({
        application_name: 'sock-app:login-audit',
      });
      const sockQuery = String(unixSocketAuditOptions.url).split('?')[1] ?? '';
      const sockParams = new URLSearchParams(sockQuery);
      expect(sockParams.get('host')).toBe('/var/run/postgresql');
      expect(sockParams.get('application_name')).toBe('sock-app:login-audit');

      Object.defineProperty(primarySource, 'isInitialized', { value: true, configurable: true });
      const primaryCreateRunnerSpy = jest.spyOn(primarySource, 'createQueryRunner');
      const dedicatedRunner = makeFakeRunner();
      dedicatedRunner.isTransactionActive = false;

      const initSpy = jest
        .spyOn(DataSource.prototype, 'initialize')
        .mockImplementation(async function (this: any) {
          this.isInitialized = true;
          return this;
        });
      const destroySpy = jest
        .spyOn(DataSource.prototype, 'destroy')
        .mockImplementation(async function (this: any) {
          this.isInitialized = false;
        });
      const protoCreateRunnerSpy = jest
        .spyOn(DataSource.prototype, 'createQueryRunner')
        .mockReturnValue(dedicatedRunner);

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue(primarySource);
      const createMock = jest.fn(async (event) => ({
        id: '450',
        occurredAt: new Date(),
        ...event,
      }));
      mockGetAuditDao.mockReturnValue({ create: createMock });

      try {
        const first = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-dedicated-pool-1' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
        );
        const second = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-dedicated-pool-2' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
        );

        expect(first?.id).toBe('450');
        expect(second?.id).toBe('450');
        expect(primaryCreateRunnerSpy).not.toHaveBeenCalled();
        expect(initSpy).toHaveBeenCalledTimes(1);
        expect(protoCreateRunnerSpy).toHaveBeenCalledTimes(2);

        await closeLoginAuditPool();
        expect(destroySpy).toHaveBeenCalledTimes(1);
      } finally {
        await closeLoginAuditPool();
        primaryCreateRunnerSpy.mockRestore();
        initSpy.mockRestore();
        destroySpy.mockRestore();
        protoCreateRunnerSpy.mockRestore();
      }
    });

    it('deduplicates concurrent pool initialization, recreates pool when driver.master changes, and shares teardown on reset', async () => {
      const primarySource = new DataSource({
        type: 'postgres',
        host: '127.0.0.1',
        port: 5432,
        username: 'mcphub',
        password: 'pw',
        database: 'mcphub',
        applicationName: 'mcphub-primary',
      });
      Object.defineProperty(primarySource, 'isInitialized', { value: true, configurable: true });
      (primarySource as any).driver = { master: { id: 'master-1' } };

      const auditOptions = buildLoginAuditDataSourceOptions(primarySource);
      expect(auditOptions.applicationName).toBe('mcphub-primary:login-audit');

      let releaseInit!: () => void;
      const firstInitGate = new Promise<void>((resolve) => {
        releaseInit = resolve;
      });
      let initCount = 0;
      let releaseDestroy!: () => void;
      const destroyGate = new Promise<void>((resolve) => {
        releaseDestroy = resolve;
      });
      let blockNextDestroy = false;

      const dedicatedRunner = makeFakeRunner();
      dedicatedRunner.isTransactionActive = false;

      const initSpy = jest
        .spyOn(DataSource.prototype, 'initialize')
        .mockImplementation(async function (this: any) {
          initCount += 1;
          if (initCount === 1) {
            await firstInitGate;
          }
          this.isInitialized = true;
          return this;
        });
      const destroySpy = jest
        .spyOn(DataSource.prototype, 'destroy')
        .mockImplementation(async function (this: any) {
          if (blockNextDestroy) {
            blockNextDestroy = false;
            await destroyGate;
          }
          this.isInitialized = false;
        });
      const protoCreateRunnerSpy = jest
        .spyOn(DataSource.prototype, 'createQueryRunner')
        .mockReturnValue(dedicatedRunner);

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue(primarySource);
      const createMock = jest.fn(async (event) => ({
        id: '451',
        occurredAt: new Date(),
        ...event,
      }));
      mockGetAuditDao.mockReturnValue({ create: createMock });

      try {
        // Concurrent callers must share one in-flight initialize() call.
        const p1 = recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-concurrent-init-1' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
        );
        const p2 = recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-concurrent-init-2' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(initSpy).toHaveBeenCalledTimes(1);
        releaseInit();

        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1?.id).toBe('451');
        expect(r2?.id).toBe('451');

        // Replacing driver.master on the same primary DataSource (in-place reconnect) must retire the old pool.
        (primarySource as any).driver = { master: { id: 'master-2' } };
        const r3 = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-reconnect-master' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
        );
        expect(r3?.id).toBe('451');
        expect(destroySpy).toHaveBeenCalledTimes(1);
        expect(initSpy).toHaveBeenCalledTimes(2);

        // resetLoginAuditRuntimeForTests() followed by await closeLoginAuditPool() must wait for the in-flight destroy.
        blockNextDestroy = true;
        let closeSettled = false;
        resetLoginAuditRuntimeForTests();
        const closePromise = closeLoginAuditPool().then(() => {
          closeSettled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        expect(closeSettled).toBe(false);

        releaseDestroy();
        await closePromise;
        expect(closeSettled).toBe(true);
        expect(destroySpy).toHaveBeenCalledTimes(2);
      } finally {
        releaseInit?.();
        releaseDestroy?.();
        await closeLoginAuditPool();
        initSpy.mockRestore();
        destroySpy.mockRestore();
        protoCreateRunnerSpy.mockRestore();
      }
    });

    it('cleans up partially initialized driver.master on probe error and hung initialize without blocking closeLoginAuditPool', async () => {
      const primarySource = new DataSource({
        type: 'postgres',
        host: '127.0.0.1',
        port: 5432,
        username: 'mcphub',
        password: 'pw',
        database: 'mcphub',
      });
      Object.defineProperty(primarySource, 'isInitialized', { value: true, configurable: true });

      let disconnectCallsOnSecondAttempt = 0;
      let createdSecondPool: { end: jest.Mock } | null = null;
      const driverDisconnectSpy = jest.fn(async function (this: any) {
        if (initAttempt === 2) {
          disconnectCallsOnSecondAttempt += 1;
          if (disconnectCallsOnSecondAttempt > 1) {
            throw new Error('Called end on pool more than once');
          }
        }
        // Mirror TypeORM PostgresDriver.disconnect() clearing driver.master after teardown.
        if (this && typeof this === 'object') {
          this.master = undefined;
        }
      });
      let releaseLateInit!: (ds: DataSource) => void;
      let rejectLateInit!: (err: Error) => void;
      let initAttempt = 0;
      const initSpy = jest
        .spyOn(DataSource.prototype, 'initialize')
        .mockImplementation(async function (this: any) {
          initAttempt += 1;
          const pool = { end: jest.fn((cb?: () => void) => cb?.()) };
          if (initAttempt === 2) {
            createdSecondPool = pool;
          }
          this.driver = {
            ...this.driver,
            master: pool,
            disconnect: driverDisconnectSpy,
          };
          if (initAttempt === 1) {
            // Simulate SQL probe failure after driver.master creation while isInitialized remains false.
            throw Object.assign(new Error('probe query canceled'), { code: '57014' });
          }
          // Simulate hung probe query during initialize() that rejects late and triggers TypeORM self-destroy.
          return await new Promise<DataSource>((resolve, reject) => {
            releaseLateInit = resolve;
            rejectLateInit = reject;
          });
        });

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue(primarySource);
      mockGetAuditDao.mockReturnValue({ create: jest.fn() });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

      try {
        // 1. Probe error cleans up driver.master even though isInitialized stayed false.
        const errRes = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-probe-error' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 50 },
        );
        expect(errRes).toBeNull();
        expect(driverDisconnectSpy).toHaveBeenCalledTimes(1);

        // 2. Hung probe times out within deadline, tears down half-initialized driver once (clearing master),
        // and late rejection/self-destroy does not call disconnect() or pool.end() a second time.
        const hungRes = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-probe-hung' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 30 },
        );
        expect(hungRes).toBeNull();
        expect(driverDisconnectSpy).toHaveBeenCalledTimes(2);
        expect(disconnectCallsOnSecondAttempt).toBe(1);

        // Simulate TypeORM internal destroy() after clearing driver.master on late failure settlement.
        const secondCandidate = initSpy.mock.contexts[1] as DataSource | undefined;
        expect(secondCandidate).toBeInstanceOf(DataSource);
        expect(secondCandidate).not.toBe(primarySource);
        await secondCandidate?.destroy();
        rejectLateInit?.(new Error('late probe failure'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(driverDisconnectSpy).toHaveBeenCalledTimes(2);
        expect(disconnectCallsOnSecondAttempt).toBe(1);
        expect(createdSecondPool).not.toBeNull();

        const closeStart = Date.now();
        await closeLoginAuditPool({ stopQueue: true });
        expect(Date.now() - closeStart).toBeLessThan(500);
      } finally {
        releaseLateInit?.(primarySource);
        await closeLoginAuditPool();
        initSpy.mockRestore();
        errorSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it('cancels queued retries and rejects new login audit writes after closeLoginAuditPool({ stopQueue: true })', async () => {
      const primarySource = new DataSource({
        type: 'postgres',
        host: '127.0.0.1',
        port: 5432,
        username: 'mcphub',
        password: 'pw',
        database: 'mcphub',
      });
      Object.defineProperty(primarySource, 'isInitialized', { value: true, configurable: true });

      const pendingResolvers: Array<() => void> = [];
      const auditRunner = makeFakeRunner();
      auditRunner.isTransactionActive = false;

      const initSpy = jest
        .spyOn(DataSource.prototype, 'initialize')
        .mockImplementation(async function (this: any) {
          this.isInitialized = true;
          return this;
        });
      const destroySpy = jest
        .spyOn(DataSource.prototype, 'destroy')
        .mockImplementation(async function (this: any) {
          this.isInitialized = false;
        });
      const protoCreateRunnerSpy = jest
        .spyOn(DataSource.prototype, 'createQueryRunner')
        .mockReturnValue(auditRunner);

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue(primarySource);
      const createMock = jest
        .fn()
        .mockImplementationOnce(
          (event) =>
            new Promise((resolve) => {
              pendingResolvers.push(() => resolve({ id: 'sd-1', occurredAt: new Date(), ...event }));
            }),
        )
        .mockImplementationOnce(
          (event) =>
            new Promise((resolve) => {
              pendingResolvers.push(() => resolve({ id: 'sd-2', occurredAt: new Date(), ...event }));
            }),
        )
        .mockImplementation(async (event) => ({
          id: 'sd-unexpected',
          occurredAt: new Date(),
          ...event,
        }));
      mockGetAuditDao.mockReturnValue({ create: createMock });
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        // Fill both concurrent slots so a 3rd success event enters the retry queue.
        const p1 = recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-shutdown-1' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
          { timeoutMs: 500, retryDelayMs: 5 },
        );
        const p2 = recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-shutdown-2' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
          { timeoutMs: 500, retryDelayMs: 5 },
        );
        await new Promise((resolve) => setTimeout(resolve, 15));

        const queuedRes = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-shutdown-queued' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
          { retryDelayMs: 5 },
        );
        expect(queuedRes).toBeNull();
        expect(getLoginAuditSuccessQueueDepth()).toBe(1);

        await closeLoginAuditPool({ stopQueue: true });
        expect(getLoginAuditSuccessQueueDepth()).toBe(0);
        expect(destroySpy).toHaveBeenCalledTimes(1);

        // Release in-flight writes and attempt a post-shutdown login audit; neither may replay nor reopen a pool.
        pendingResolvers.forEach((resolve) => resolve());
        await Promise.all([p1, p2]);
        const postShutdown = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-post-shutdown' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
        );
        expect(postShutdown).toBeNull();

        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(getLoginAuditSuccessQueueDepth()).toBe(0);
        expect(createMock).toHaveBeenCalledTimes(2);
        expect(initSpy).toHaveBeenCalledTimes(1);
      } finally {
        pendingResolvers.forEach((resolve) => resolve());
        await closeLoginAuditPool();
        initSpy.mockRestore();
        destroySpy.mockRestore();
        protoCreateRunnerSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it('rolls back instead of calling commitTransaction when auditDao.create resolves after deadline', async () => {
      let releaseInsert!: () => void;
      const insertGate = new Promise<void>((resolve) => {
        releaseInsert = resolve;
      });
      const runner = makeFakeRunner();
      runner.isTransactionActive = false;

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);
      const createMock = jest.fn(async (event) => {
        await insertGate;
        return {
          id: '403',
          occurredAt: new Date(),
          ...event,
        };
      });
      mockGetAuditDao.mockReturnValue({ create: createMock });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        const result = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-late-insert' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 25 },
        );
        expect(result).toBeNull();
        expect(createMock).toHaveBeenCalledTimes(1);

        releaseInsert();
        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(runner.commitTransaction).not.toHaveBeenCalled();
        expect(runner.rollbackTransaction).toHaveBeenCalledTimes(1);
        expect(runner.release).toHaveBeenCalledTimes(1);

        // Verify concurrency slot was released after rollback.
        const secondRunner = makeFakeRunner();
        secondRunner.isTransactionActive = false;
        mockGetAppDataSource.mockReturnValue({
          createQueryRunner: () => secondRunner,
        } as unknown as DataSource);
        const recovered = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-after-late-insert' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
        );
        expect(recovered?.id).toBe('403');
        expect(secondRunner.commitTransaction).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('queues success events on concurrency cap or pre-COMMIT timeout and replays each once with overflow & Prometheus counters', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
      try {
        // Part A: concurrency cap skips failure immediately while queueing bounded success retries
        const pendingResolvers: Array<() => void> = [];
        const savedPayloads: any[] = [];
        const createMock = jest
          .fn()
          .mockImplementationOnce(
            (event) =>
              new Promise((resolve) => {
                pendingResolvers.push(() => resolve({ id: 's1', occurredAt: new Date(), ...event }));
              }),
          )
          .mockImplementationOnce(
            (event) =>
              new Promise((resolve) => {
                pendingResolvers.push(() => resolve({ id: 's2', occurredAt: new Date(), ...event }));
              }),
          )
          .mockImplementation(async (event) => {
            savedPayloads.push(event);
            return { id: `q-${savedPayloads.length}`, occurredAt: new Date(), ...event };
          });
        mockGetAuditDao.mockReturnValue({ create: createMock });

        const p1 = recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-hold-1' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
          { timeoutMs: 500, retryDelayMs: 5 },
        );
        const p2 = recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-hold-2' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'admin' },
          { timeoutMs: 500, retryDelayMs: 5 },
        );

        // One failure skipped (dropped), then MAX_LOGIN_AUDIT_SUCCESS_QUEUE_SIZE + 1 successes queued
        expect(
          await recordLoginAuditEvent(
            { ip: '127.0.0.1', requestId: 'req-drop-fail' } as unknown as express.Request,
            { outcome: 'failure', reason: 'unknown_user' },
            { retryDelayMs: 5 },
          ),
        ).toBeNull();
        for (let i = 0; i < MAX_LOGIN_AUDIT_SUCCESS_QUEUE_SIZE + 1; i += 1) {
          expect(
            await recordLoginAuditEvent(
              { ip: '127.0.0.1', requestId: `req-q-${i}` } as unknown as express.Request,
              { outcome: 'success', verifiedUsername: `user-${i}` },
              { retryDelayMs: 5 },
            ),
          ).toBeNull();
        }

        expect(getLoginAuditSuccessQueueDepth()).toBe(MAX_LOGIN_AUDIT_SUCCESS_QUEUE_SIZE);
        expect(getLoginAuditDropCounts()).toEqual({
          success: {
            cap_skip: MAX_LOGIN_AUDIT_SUCCESS_QUEUE_SIZE + 1,
            timeout: 0,
            queue_overflow: 1,
            write_error: 0,
          },
          failure: { cap_skip: 1, timeout: 0, queue_overflow: 0, write_error: 0 },
        });

        const metricsText = await metricsRegistry.metrics();
        expect(metricsText).toContain(
          `mcphub_login_audit_drops_total{outcome="success",reason="cap_skip"} ${MAX_LOGIN_AUDIT_SUCCESS_QUEUE_SIZE + 1}`,
        );
        expect(metricsText).toContain(
          'mcphub_login_audit_drops_total{outcome="success",reason="queue_overflow"} 1',
        );
        expect(metricsText).toContain(
          'mcphub_login_audit_drops_total{outcome="failure",reason="cap_skip"} 1',
        );

        // Release initial blockers and verify queued success events persist once each
        pendingResolvers.forEach((resolve) => resolve());
        await Promise.all([p1, p2]);
        for (let wait = 0; wait < 150 && getLoginAuditSuccessQueueDepth() > 0; wait += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(getLoginAuditSuccessQueueDepth()).toBe(0);
        expect(savedPayloads).toHaveLength(MAX_LOGIN_AUDIT_SUCCESS_QUEUE_SIZE);
        expect(savedPayloads[0].occurredAt).toBeInstanceOf(Date);
        expect(new Set(savedPayloads.map((e) => e.requestId)).size).toBe(
          MAX_LOGIN_AUDIT_SUCCESS_QUEUE_SIZE,
        );

        // Part B: pre-COMMIT timeout on PG QueryRunner rolls back and retries via queue once
        resetLoginAuditRuntimeForTests();
        let releaseBeginOnce!: () => void;
        const beginGate = new Promise<void>((resolve) => {
          releaseBeginOnce = resolve;
        });
        let attemptIndex = 0;
        const runners: Array<ReturnType<typeof makeFakeRunner>> = [];
        mockIsDatabaseInitialized.mockReturnValue(true);
        mockGetAppDataSource.mockReturnValue({
          createQueryRunner: () => {
            const runner = makeFakeRunner();
            runner.isTransactionActive = false;
            const currentAttempt = ++attemptIndex;
            if (currentAttempt === 1) {
              (runner.startTransaction as jest.Mock).mockImplementationOnce(async () => {
                await beginGate;
                runner.isTransactionActive = true;
              });
            }
            runners.push(runner);
            return runner;
          },
        } as unknown as DataSource);
        const retryCreateMock = jest.fn(async (event) => ({
          id: 'retry-ok-1',
          occurredAt: new Date(),
          ...event,
        }));
        mockGetAuditDao.mockReturnValue({ create: retryCreateMock });

        const originalStartMs = Date.now();
        const preCommitRes = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-precommit-retry' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'retry-user' },
          { timeoutMs: 20, retryDelayMs: 5 },
        );
        const initialAttemptSettledMs = Date.now();
        expect(preCommitRes).toBeNull();
        expect(getLoginAuditSuccessQueueDepth()).toBe(1);
        expect(getLoginAuditDropCounts().success.timeout).toBe(1);

        // Wait briefly before unblocking BEGIN so replay happens distinctly later than initial attempt.
        await new Promise((resolve) => setTimeout(resolve, 25));
        releaseBeginOnce();
        for (let wait = 0; wait < 40 && getLoginAuditSuccessQueueDepth() > 0; wait += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(runners).toHaveLength(2);
        expect(runners[0].rollbackTransaction).toHaveBeenCalledTimes(1);
        expect(runners[0].commitTransaction).not.toHaveBeenCalled();
        expect(runners[1].commitTransaction).toHaveBeenCalledTimes(1);
        expect(retryCreateMock).toHaveBeenCalledTimes(1);
        const persistedOccurredAt = retryCreateMock.mock.calls[0][0].occurredAt as Date;
        expect(persistedOccurredAt).toBeInstanceOf(Date);
        expect(persistedOccurredAt.getTime()).toBeGreaterThanOrEqual(originalStartMs);
        expect(persistedOccurredAt.getTime()).toBeLessThanOrEqual(initialAttemptSettledMs);

        // Part C: stops retrying after MAX_LOGIN_AUDIT_SUCCESS_RETRY_ATTEMPTS persistent errors
        resetLoginAuditRuntimeForTests();
        mockIsDatabaseInitialized.mockReturnValue(false);
        const alwaysFailMock = jest.fn(async () => {
          throw Object.assign(new Error('transient lock error'), { code: '40P01' });
        });
        mockGetAuditDao.mockReturnValue({ create: alwaysFailMock });

        await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-max-attempts' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'retry-exhaust' },
          { retryDelayMs: 5 },
        );
        for (let wait = 0; wait < 40 && getLoginAuditSuccessQueueDepth() > 0; wait += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(alwaysFailMock).toHaveBeenCalledTimes(MAX_LOGIN_AUDIT_SUCCESS_RETRY_ATTEMPTS);
        expect(getLoginAuditDropCounts().success.write_error).toBe(
          MAX_LOGIN_AUDIT_SUCCESS_RETRY_ATTEMPTS,
        );
        expect(getLoginAuditSuccessQueueDepth()).toBe(0);
      } finally {
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it('never enqueues or retries a success write when timeout occurs after COMMIT was dispatched', async () => {
      let releaseCommit!: () => void;
      const commitGate = new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
      const runner = makeFakeRunner();
      runner.isTransactionActive = false;
      (runner.commitTransaction as jest.Mock).mockImplementationOnce(async () => {
        await commitGate;
        runner.committed = true;
        runner.isTransactionActive = false;
      });

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue({ createQueryRunner: () => runner } as unknown as DataSource);
      const createMock = jest.fn(async (event) => ({
        id: 'commit-unknown-1',
        occurredAt: new Date(),
        ...event,
      }));
      mockGetAuditDao.mockReturnValue({ create: createMock });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        const res = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-unknown-commit' } as unknown as express.Request,
          { outcome: 'success', verifiedUsername: 'commit-user' },
          { timeoutMs: 20, retryDelayMs: 5 },
        );
        expect(res).toBeNull();
        expect(getLoginAuditSuccessQueueDepth()).toBe(0);
        expect(getLoginAuditDropCounts().success.timeout).toBe(1);
        expect(errorSpy).toHaveBeenCalledWith(
          'Login audit write timed out',
          expect.objectContaining({
            requestId: 'req-unknown-commit',
            commitDispatched: true,
            queuedForRetry: false,
          }),
        );

        releaseCommit();
        await new Promise((resolve) => setTimeout(resolve, 35));

        expect(createMock).toHaveBeenCalledTimes(1);
        expect(runner.commitTransaction).toHaveBeenCalledTimes(1);
        expect(getLoginAuditSuccessQueueDepth()).toBe(0);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('detects missing audit_events table in ORM resolved schema and default search_path', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      try {
        const searchPathQueryMock = jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ exists_flag: 1 }]);
        mockIsDatabaseInitialized.mockReturnValue(true);
        mockGetAppDataSource.mockReturnValue({
          query: searchPathQueryMock,
        } as unknown as DataSource);

        expect(await isAuditTableAvailable()).toBe(false);
        expect(warnSpy).toHaveBeenCalledTimes(1);

        const app = express();
        app.use((req, _res, next) => {
          (req as any).user = { username: 'admin', isAdmin: true };
          next();
        });
        app.get('/api/audit/available', checkAuditAvailable);

        const resAfterCreate = await request(app).get('/api/audit/available').expect(200);
        expect(resAfterCreate.body).toEqual({ success: true, data: { available: true } });
        expect(searchPathQueryMock).toHaveBeenCalledWith(
          expect.stringContaining('pg_catalog.pg_table_is_visible(c.oid)'),
          ['audit_events'],
        );

        // Explicit ORM schema/table metadata must be queried instead of relying on search_path.
        const schemaQueryMock = jest
          .fn()
          .mockResolvedValueOnce([{ exists_flag: 1 }])
          .mockResolvedValueOnce([]);
        mockGetAppDataSource.mockReturnValue({
          options: { schema: 'custom_audit_schema' },
          hasMetadata: () => true,
          getMetadata: () => ({ tableName: 'custom_audit_table', schema: 'custom_audit_schema' }),
          query: schemaQueryMock,
        } as unknown as DataSource);

        expect(await isAuditTableAvailable()).toBe(true);
        expect(await isAuditTableAvailable()).toBe(false);
        expect(schemaQueryMock).toHaveBeenCalledWith(
          expect.stringContaining('WHERE n.nspname = $1'),
          ['custom_audit_schema', 'custom_audit_table'],
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('preserves whitespace for actor/targetId while trimming actionPrefix across list and CSV/JSONL export', async () => {
      const findByCursorMock = jest.fn(async () => ({ data: [], hasMore: false }));
      mockGetAuditDao.mockReturnValue({ findByCursor: findByCursorMock });

      const app = express();
      app.use((req, _res, next) => {
        (req as any).user = { username: 'admin', isAdmin: true };
        next();
      });
      app.get('/api/audit', getAuditEvents);
      app.get('/api/audit/export', exportAuditEventsHandler);

      await request(app)
        .get('/api/audit?actor=%20alice%20&targetId=%20alice%20&actionPrefix=%20auth.%20')
        .expect(200);
      await request(app)
        .get('/api/audit/export?format=csv&actor=%20alice%20&targetId=%20alice%20&actionPrefix=%20auth.%20')
        .expect(200);
      await request(app)
        .get('/api/audit/export?format=jsonl&actor=%20alice%20&targetId=%20alice%20&actionPrefix=%20auth.%20')
        .expect(200);

      expect(findByCursorMock).toHaveBeenNthCalledWith(
        1,
        50,
        { actor: ' alice ', targetId: ' alice ', actionPrefix: 'auth.' },
        undefined,
      );
      expect(findByCursorMock).toHaveBeenNthCalledWith(
        2,
        500,
        { actor: ' alice ', targetId: ' alice ', actionPrefix: 'auth.' },
        undefined,
      );
      expect(findByCursorMock).toHaveBeenNthCalledWith(
        3,
        500,
        { actor: ' alice ', targetId: ' alice ', actionPrefix: 'auth.' },
        undefined,
      );
    });

    it('gates replacement audit pool creation on actual teardown completion even after the 5s teardown wait expires', async () => {
      const primarySource = new DataSource({
        type: 'postgres',
        host: '127.0.0.1',
        port: 5432,
        username: 'mcphub',
        password: 'pw',
        database: 'mcphub',
      });
      Object.defineProperty(primarySource, 'isInitialized', { value: true, configurable: true });

      let releaseOldDisconnect!: () => void;
      const oldDisconnectGate = new Promise<void>((resolve) => {
        releaseOldDisconnect = resolve;
      });
      let releaseLateInit!: (ds: DataSource) => void;
      let oldDisconnectCalls = 0;

      const recoveredRunner = makeFakeRunner();
      recoveredRunner.isTransactionActive = false;

      let initAttempt = 0;
      const initSpy = jest
        .spyOn(DataSource.prototype, 'initialize')
        .mockImplementation(async function (this: any) {
          initAttempt += 1;
          if (initAttempt === 1) {
            this.driver = {
              ...this.driver,
              master: { end: jest.fn((cb?: () => void) => cb?.()) },
              disconnect: jest.fn(async () => {
                oldDisconnectCalls += 1;
                await oldDisconnectGate;
                this.driver.master = undefined;
              }),
            };
            return await new Promise<DataSource>((resolve) => {
              releaseLateInit = resolve;
            });
          }
          this.isInitialized = true;
          this.driver = {
            ...this.driver,
            master: { id: 'recovered-master', end: jest.fn((cb?: () => void) => cb?.()) },
          };
          return this;
        });
      const destroySpy = jest
        .spyOn(DataSource.prototype, 'destroy')
        .mockImplementation(async function (this: any) {
          this.isInitialized = false;
        });
      const protoCreateRunnerSpy = jest
        .spyOn(DataSource.prototype, 'createQueryRunner')
        .mockReturnValue(recoveredRunner);

      mockIsDatabaseInitialized.mockReturnValue(true);
      mockGetAppDataSource.mockReturnValue(primarySource);
      const savedIds: string[] = [];
      const createMock = jest.fn(async (event) => {
        const id = `teardown-gate-${savedIds.length + 1}`;
        savedIds.push(id);
        return {
          id,
          occurredAt: new Date(),
          ...event,
        };
      });
      mockGetAuditDao.mockReturnValue({ create: createMock });
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        // 1. Initial audit pool probe hangs and starts tearing down its half-initialized driver.
        const firstResult = await recordLoginAuditEvent(
          { ip: '127.0.0.1', requestId: 'req-stall-init-1' } as unknown as express.Request,
          { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
          { timeoutMs: 30, retryDelayMs: 5000 },
        );
        expect(firstResult).toBeNull();
        expect(initSpy).toHaveBeenCalledTimes(1);
        expect(oldDisconnectCalls).toBe(1);

        // 2. Advance real time past the 5s teardown wait timeout while old disconnect remains pending.
        await new Promise((resolve) =>
          setTimeout(resolve, LOGIN_AUDIT_POOL_TEARDOWN_WAIT_TIMEOUT_MS + 150),
        );
        await closeLoginAuditPool({ waitTimeoutMs: 50 });
        expect(initSpy).toHaveBeenCalledTimes(1);

        // 3. Concurrent login audit calls while old disconnect is still pending must degrade cleanly
        //    within their caller timeout and must never create a second audit pool.
        const [concurrentSuccess1, concurrentSuccess2, concurrentFailure] = await Promise.all([
          recordLoginAuditEvent(
            { ip: '127.0.0.1', requestId: 'req-stall-concurrent-ok-1' } as unknown as express.Request,
            { outcome: 'success', verifiedUsername: 'admin' },
            { timeoutMs: 40, retryDelayMs: 5000 },
          ),
          recordLoginAuditEvent(
            { ip: '127.0.0.1', requestId: 'req-stall-concurrent-ok-2' } as unknown as express.Request,
            { outcome: 'success', verifiedUsername: 'admin' },
            { timeoutMs: 40, retryDelayMs: 5000 },
          ),
          recordLoginAuditEvent(
            { ip: '127.0.0.1', requestId: 'req-stall-concurrent-fail' } as unknown as express.Request,
            { outcome: 'failure', verifiedTargetUsername: 'admin', reason: 'invalid_password' },
            { timeoutMs: 40, retryDelayMs: 5000 },
          ),
        ]);
        expect(concurrentSuccess1).toBeNull();
        expect(concurrentSuccess2).toBeNull();
        expect(concurrentFailure).toBeNull();
        expect(initSpy).toHaveBeenCalledTimes(1);
        expect(createMock).not.toHaveBeenCalled();

        const dropsDuringStall = getLoginAuditDropCounts();
        expect(dropsDuringStall.failure.timeout + dropsDuringStall.failure.cap_skip).toBe(2);
        expect(dropsDuringStall.success.timeout + dropsDuringStall.success.cap_skip).toBe(2);
        expect(getLoginAuditSuccessQueueDepth()).toBe(2);

        // 4. Release the old pool disconnect; concurrent logins now create exactly one replacement pool
        //    and queued success audits drain cleanly.
        releaseOldDisconnect();
        await new Promise((resolve) => setTimeout(resolve, 20));

        const [recovered1, recovered2] = await Promise.all([
          recordLoginAuditEvent(
            { ip: '127.0.0.1', requestId: 'req-recovered-after-disconnect-1' } as unknown as express.Request,
            { outcome: 'success', verifiedUsername: 'admin' },
          ),
          recordLoginAuditEvent(
            { ip: '127.0.0.1', requestId: 'req-recovered-after-disconnect-2' } as unknown as express.Request,
            { outcome: 'success', verifiedUsername: 'admin' },
          ),
        ]);
        expect(recovered1?.id).toBeTruthy();
        expect(recovered2?.id).toBeTruthy();

        for (let wait = 0; wait < 100 && getLoginAuditSuccessQueueDepth() > 0; wait += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        expect(initSpy).toHaveBeenCalledTimes(2);
        expect(getLoginAuditSuccessQueueDepth()).toBe(0);
        expect(createMock).toHaveBeenCalledTimes(4);
      } finally {
        releaseOldDisconnect?.();
        releaseLateInit?.(primarySource);
        await closeLoginAuditPool({ stopQueue: true });
        initSpy.mockRestore();
        destroySpy.mockRestore();
        protoCreateRunnerSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    }, 20000);
  });
});
