const dbState = {
  existingTables: [] as string[],
  seededRoleCount: 0,
  seedTransactions: 0,
  sql: [] as string[],
  dataSourceSql: [] as string[],
  transactionSql: [] as string[],
  registered: [] as string[],
  unregistered: 0,
  stateRow: null as { activated: boolean; schemaVersion: number } | null,
  preflight: {
    ok: true,
    issues: [] as Array<{ code: string; message: string }>,
    usersToInitialize: [] as Array<{ id: string; username: string; targetRoleSlug: string }>,
  },
  activateCalls: 0,
};

const makeQuery =
  (log: string[]) =>
  async (sql: string, parameters?: unknown[]) => {
    dbState.sql.push(sql);
    log.push(sql);
    if (sql.includes('to_regclass')) {
      return [{ exists: dbState.existingTables.includes(String(parameters?.[0])) }];
    }
    if (sql.includes('count(*)')) {
      return [{ seeded: dbState.seededRoleCount }];
    }
    return [];
  };

const fakeManager = { query: makeQuery(dbState.dataSourceSql) };

// Deliberately a different object from the data source so a regression that
// seeds through the pooled connection instead of the transaction's manager is
// observable rather than passing by identity accident.
const transactionManager = { query: makeQuery(dbState.transactionSql) };

const fakeDataSource = {
  query: fakeManager.query,
  manager: fakeManager,
  transaction: async (work: (manager: typeof transactionManager) => Promise<unknown>) => {
    dbState.seedTransactions += 1;
    return work(transactionManager);
  },
  createQueryRunner: () => ({}),
  getRepository: () => ({}),
};

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () => fakeDataSource,
  isDatabaseInitialized: () => true,
}));

jest.mock('../../src/services/authorization/index.js', () => ({
  registerAuthorizationEvaluator: (evaluator: { id: string }) => {
    dbState.registered.push(evaluator.id);
    return () => {
      dbState.unregistered += 1;
    };
  },
  legacyAuthorizationEvaluator: {
    evaluate: async () => ({ allowed: true, effect: 'allow', reason: 'legacy', mode: 'legacy' }),
    evaluateSync: () => ({ allowed: true, effect: 'allow', reason: 'legacy', mode: 'legacy' }),
  },
  authorizationEngine: {
    evaluate: async () => ({ allowed: true, effect: 'allow', reason: 'stub', mode: 'legacy' }),
    evaluateSync: () => ({ allowed: true, effect: 'allow', reason: 'stub', mode: 'legacy' }),
  },
  resolveAuthorizationSubject: () => ({}),
}));

jest.mock('../../src/features/rbac/repository.js', () => ({
  EeRbacRepository: class {
    async getState(): Promise<{ activated: boolean; schemaVersion: number } | null> {
      return dbState.stateRow;
    }
  },
}));

// The service's own behaviour is covered by rbac-service.test.ts; this
// suite only asserts what startup does with it.
jest.mock('../../src/features/rbac/service.js', () => ({
  EeRbacError: class EeRbacError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string,
      message: string,
    ) {
      super(message);
      this.name = 'EeRbacError';
    }
  },
  EeRbacService: class {
    async runPreflight() {
      return dbState.preflight;
    }
    async activate() {
      dbState.activateCalls += 1;
    }
  },
}));

import {
  EE_RBAC_EVALUATOR_ID,
  EE_RBAC_TABLE_LIST,
  initializeEeRbac,
  shutdownEeRbac,
} from '../../src/features/rbac/index.js';

const ALL_TABLES = [...EE_RBAC_TABLE_LIST];

const originalEnv = { ...process.env };

beforeEach(async () => {
  await shutdownEeRbac();
  dbState.existingTables = [...ALL_TABLES];
  dbState.seededRoleCount = 0;
  dbState.seedTransactions = 0;
  dbState.sql.length = 0;
  dbState.dataSourceSql.length = 0;
  dbState.transactionSql.length = 0;
  dbState.registered = [];
  dbState.unregistered = 0;
  dbState.stateRow = { activated: false, schemaVersion: 1 };
  dbState.preflight = { ok: true, issues: [], usersToInitialize: [] };
  dbState.activateCalls = 0;
  process.env.USE_DB = 'true';
  delete process.env.DB_SYNCHRONIZE;
});

afterEach(async () => {
  await shutdownEeRbac();
  process.env = { ...originalEnv };
});

describe('Enterprise RBAC initialization', () => {
  it('creates the schema and seeds the built-in roles when DDL is allowed', async () => {
    const runtime = await initializeEeRbac();
    expect(runtime).not.toBeNull();
    expect(dbState.sql.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS'))).toBe(true);
    expect(dbState.sql.some((sql) => sql.includes('INSERT INTO ee_rbac_roles'))).toBe(true);
    expect(dbState.registered).toEqual([EE_RBAC_EVALUATOR_ID]);
  });

  it('seeds the built-in roles without running DDL on a serving replica', async () => {
    process.env.DB_SYNCHRONIZE = 'false';
    const runtime = await initializeEeRbac();
    expect(runtime).not.toBeNull();
    expect(dbState.sql.some((sql) => sql.includes('CREATE TABLE'))).toBe(false);
    // Without this seed activation could never succeed after applying the
    // documented migration, which deliberately creates schema only.
    expect(dbState.sql.some((sql) => sql.includes('INSERT INTO ee_rbac_roles'))).toBe(true);
    expect(dbState.registered).toEqual([EE_RBAC_EVALUATOR_ID]);
  });

  it('seeds atomically so a crash cannot suppress the repair on the next boot', async () => {
    process.env.DB_SYNCHRONIZE = 'false';
    await initializeEeRbac();
    expect(dbState.seedTransactions).toBe(1);

    // Every seed write must run on the transaction's manager: a write on the
    // pooled data source would survive a crash between the role insert and its
    // permission sync, leaving a role row that suppresses the repair forever.
    for (const statement of [
      'INSERT INTO ee_rbac_roles',
      'INSERT INTO ee_rbac_role_permissions',
      'DELETE FROM ee_rbac_role_permissions',
    ]) {
      expect(dbState.transactionSql.some((sql) => sql.includes(statement))).toBe(true);
      expect(dbState.dataSourceSql.some((sql) => sql.includes(statement))).toBe(false);
    }
  });

  it('stays read-only on a serving replica that already has the built-in roles', async () => {
    process.env.DB_SYNCHRONIZE = 'false';
    dbState.seededRoleCount = 2;
    const runtime = await initializeEeRbac();
    expect(runtime).not.toBeNull();
    // A replica whose database role holds read-only grants on ee_rbac_* must
    // still be able to boot.
    expect(dbState.sql.some((sql) => sql.includes('INSERT INTO ee_rbac_roles'))).toBe(false);
    expect(dbState.sql.some((sql) => sql.includes('DELETE FROM'))).toBe(false);
  });

  it('stays unavailable when no RBAC table exists', async () => {
    process.env.DB_SYNCHRONIZE = 'false';
    dbState.existingTables = [];
    const runtime = await initializeEeRbac();
    expect(runtime).toBeNull();
    expect(dbState.registered).toEqual([]);
  });

  it('refuses to start on a partially migrated schema', async () => {
    process.env.DB_SYNCHRONIZE = 'false';
    dbState.existingTables = ALL_TABLES.slice(1);
    await expect(initializeEeRbac()).rejects.toThrow(/Incomplete Enterprise RBAC schema/);
  });

  it('refuses to start when the state marker row is missing', async () => {
    dbState.stateRow = null;
    await expect(initializeEeRbac()).rejects.toThrow(/state row is missing/);
    expect(dbState.registered).toEqual([]);
  });

  describe('activation at startup', () => {
    it('activates a deployment that has never been activated', async () => {
      const runtime = await initializeEeRbac();
      expect(runtime).not.toBeNull();
      expect(dbState.activateCalls).toBe(1);
      expect(dbState.registered).toEqual([EE_RBAC_EVALUATOR_ID]);
    });

    it('does not activate again a deployment that is already activated', async () => {
      dbState.stateRow = { activated: true, schemaVersion: 1 };
      const runtime = await initializeEeRbac();
      expect(runtime).not.toBeNull();
      expect(dbState.activateCalls).toBe(0);
    });

    it('refuses to start rather than serve un-enforced when preflight fails', async () => {
      dbState.preflight = {
        ok: false,
        issues: [{ code: 'no-administrator', message: 'No enabled user would hold the role.' }],
        usersToInitialize: [],
      };
      await expect(initializeEeRbac()).rejects.toThrow(
        /cannot activate at startup: no-administrator/,
      );
      expect(dbState.activateCalls).toBe(0);
      expect(dbState.registered).toEqual([]);
    });
  });

  it('unregisters the evaluator on shutdown', async () => {
    await initializeEeRbac();
    await shutdownEeRbac();
    expect(dbState.unregistered).toBe(1);
  });
});
