import { EventEmitter } from 'node:events';
import express from 'express';
import request from 'supertest';
import type { DataSource, QueryRunner } from 'typeorm';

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
  decodeAuditCursor,
  encodeAuditCursor,
  extractAuditActor,
  pruneExpiredAuditEvents,
  queryAuditEvents,
  recordAuditEvent,
  sanitizeAuditDetail,
  sanitizeChangedFields,
  sanitizeResourceUriForAudit,
} from '../../src/services/auditService.js';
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
import { AUDIT_CSV_HEADER, sanitizeCsvCell } from '../../src/services/auditService.js';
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
});
