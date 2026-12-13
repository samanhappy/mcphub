import type { DataSource } from 'typeorm';

const BUILTIN_REPLICA_WATCHED_TABLES = [
  'servers',
  'groups',
  'system_config',
  'users',
  'user_groups',
  'user_group_memberships',
  'user_configs',
  'bearer_keys',
  'oauth_clients',
  'builtin_prompts',
  'builtin_resources',
  'credential_bindings',
] as const;

const SAFE_TABLE_NAME_PATTERN = /^[a-z_][a-z0-9_]*$/;
const RESERVED_REVISION_TABLE = 'mcphub_revision';
const extraWatchedTableRegistrations = new Map<string, Set<symbol>>();

/**
 * Register an additional PostgreSQL table whose writes bump `mcphub_revision`.
 * Returns an idempotent unregister callback scoped strictly to this registration.
 */
export const registerReplicaWatchedTable = (tableName: string): (() => void) => {
  const normalized = tableName.trim();
  if (!SAFE_TABLE_NAME_PATTERN.test(normalized) || normalized === RESERVED_REVISION_TABLE) {
    throw new Error(`Invalid replica watched table name: '${tableName}'`);
  }
  const isBuiltin = (BUILTIN_REPLICA_WATCHED_TABLES as readonly string[]).includes(normalized);
  if (isBuiltin) {
    return () => {};
  }
  const token = Symbol(normalized);
  let registrations = extraWatchedTableRegistrations.get(normalized);
  if (!registrations) {
    registrations = new Set<symbol>();
    extraWatchedTableRegistrations.set(normalized, registrations);
  }
  registrations.add(token);
  return () => {
    const active = extraWatchedTableRegistrations.get(normalized);
    if (!active) return;
    active.delete(token);
    if (active.size === 0) {
      extraWatchedTableRegistrations.delete(normalized);
    }
  };
};

export const getReplicaWatchedTables = (): string[] => [
  ...BUILTIN_REPLICA_WATCHED_TABLES,
  ...extraWatchedTableRegistrations.keys(),
];

// Capture every persistence path, including imports and direct SQL, in the writer's transaction.
export const installReplicaSchema = async (source: DataSource): Promise<void> => {
  await source.transaction(async (manager) => {
    await manager.query(`
      CREATE TABLE IF NOT EXISTS mcphub_revision (
        id integer PRIMARY KEY CHECK (id = 1), version bigint NOT NULL DEFAULT 0
      );
      INSERT INTO mcphub_revision (id) VALUES (1) ON CONFLICT DO NOTHING;
      CREATE OR REPLACE FUNCTION mcphub_bump_revision() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE mcphub_revision SET version = version + 1 WHERE id = 1;
        RETURN NULL;
      END $$;
    `);
    for (const table of getReplicaWatchedTables()) {
      const [{ exists }] = await manager.query('SELECT to_regclass($1) IS NOT NULL AS exists', [
        table,
      ]);
      if (!exists) continue;
      await manager.query(`
        DROP TRIGGER IF EXISTS mcphub_revision_changed ON "${table}";
        CREATE TRIGGER mcphub_revision_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
        ON "${table}" FOR EACH STATEMENT EXECUTE FUNCTION mcphub_bump_revision();
      `);
    }
  });
};
