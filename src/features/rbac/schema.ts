import type { DataSource, EntityManager } from 'typeorm';
import {
  BUILTIN_ROLE_SEEDS,
  EE_RBAC_SCHEMA_VERSION,
  EE_RBAC_TABLES,
  EE_RBAC_TABLE_LIST,
} from './types.js';

export interface SqlQueryExecutor {
  query<T = any>(query: string, parameters?: any[]): Promise<T>;
}

const isDataSourceWithTransaction = (
  executor: SqlQueryExecutor | DataSource | EntityManager,
): executor is DataSource =>
  typeof (executor as DataSource).transaction === 'function' &&
  typeof (executor as DataSource).createQueryRunner === 'function';

const runInOptionalTransaction = async (
  executor: SqlQueryExecutor | DataSource | EntityManager,
  fn: (tx: SqlQueryExecutor) => Promise<void>,
): Promise<void> => {
  if (isDataSourceWithTransaction(executor)) {
    await executor.transaction(async (manager) => {
      await fn(manager);
    });
    return;
  }
  await fn(executor);
};

/**
 * Idempotent DDL for the Enterprise RBAC tables. It only ever creates new
 * Enterprise tables: the tables of the retired predecessor engines are dropped
 * by docs/ee/migrations/0001-rbac.sql, not by startup, so a rollback to a build
 * that still reads them is not blocked by a boot-time drop.
 */
export const EE_RBAC_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ${EE_RBAC_TABLES.state} (
    id integer PRIMARY KEY CHECK (id = 1),
    schema_version integer NOT NULL DEFAULT ${EE_RBAC_SCHEMA_VERSION},
    activated boolean NOT NULL DEFAULT false,
    policy_revision varchar(64) NOT NULL DEFAULT '0',
    activated_at timestamptz NULL,
    activated_by uuid NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `INSERT INTO ${EE_RBAC_TABLES.state} (id, schema_version, activated, policy_revision)
   VALUES (1, ${EE_RBAC_SCHEMA_VERSION}, false, '0')
   ON CONFLICT (id) DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS ${EE_RBAC_TABLES.roles} (
    id uuid PRIMARY KEY,
    slug varchar(63) UNIQUE NOT NULL,
    name varchar(120) NOT NULL,
    description text NULL,
    is_builtin boolean NOT NULL DEFAULT false,
    created_by uuid NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS ${EE_RBAC_TABLES.rolePermissions} (
    role_id uuid NOT NULL REFERENCES ${EE_RBAC_TABLES.roles}(id) ON DELETE CASCADE,
    action varchar(64) NOT NULL,
    PRIMARY KEY (role_id, action)
  )`,
  `CREATE TABLE IF NOT EXISTS ${EE_RBAC_TABLES.userRoles} (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    role_id uuid NOT NULL REFERENCES ${EE_RBAC_TABLES.roles}(id) ON DELETE RESTRICT,
    assigned_by uuid NULL REFERENCES users(id) ON DELETE SET NULL,
    assigned_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ee_rbac_user_roles_role
    ON ${EE_RBAC_TABLES.userRoles} (role_id)`,
];

export const ensureEeRbacSchema = async (
  executor: SqlQueryExecutor | DataSource | EntityManager,
): Promise<void> => {
  await runInOptionalTransaction(executor, async (tx) => {
    for (const statement of EE_RBAC_DDL_STATEMENTS) {
      await tx.query(statement);
    }
    await seedBuiltinRoles(tx);
  });
};

/**
 * Upserts the two protected built-in roles and synchronizes their canonical
 * permission sets. Custom roles are never touched.
 */
export const seedBuiltinRoles = async (executor: SqlQueryExecutor): Promise<void> => {
  for (const role of BUILTIN_ROLE_SEEDS) {
    await executor.query(
      `INSERT INTO ${EE_RBAC_TABLES.roles} (id, slug, name, description, is_builtin)
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (id) DO UPDATE SET
         slug = EXCLUDED.slug,
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         is_builtin = true,
         updated_at = now()`,
      [role.id, role.slug, role.name, role.description],
    );

    for (const action of role.permissions) {
      await executor.query(
        `INSERT INTO ${EE_RBAC_TABLES.rolePermissions} (role_id, action)
         VALUES ($1, $2)
         ON CONFLICT (role_id, action) DO NOTHING`,
        [role.id, action],
      );
    }

    await executor.query(
      `DELETE FROM ${EE_RBAC_TABLES.rolePermissions}
       WHERE role_id = $1 AND NOT (action = ANY($2::varchar[]))`,
      [role.id, [...role.permissions]],
    );
  }
};

/**
 * Reports whether both protected built-in roles already exist. A serving replica
 * that has them must not be forced to write on every boot, because its database
 * role may hold read-only grants on the `ee_rbac_*` tables.
 */
export const areBuiltinRolesSeeded = async (executor: SqlQueryExecutor): Promise<boolean> => {
  const rows = await executor.query<Array<{ seeded: number }>>(
    `SELECT count(*)::int AS seeded FROM ${EE_RBAC_TABLES.roles}
     WHERE id = ANY($1::uuid[])`,
    [BUILTIN_ROLE_SEEDS.map((role) => role.id)],
  );
  return Number(rows[0]?.seeded ?? 0) === BUILTIN_ROLE_SEEDS.length;
};

export const verifyEeRbacSchemaExists = async (
  executor: SqlQueryExecutor,
): Promise<{ ready: boolean; missingTables: string[] }> => {
  const missingTables: string[] = [];
  for (const table of EE_RBAC_TABLE_LIST) {
    const rows = await executor.query<Array<{ exists: boolean }>>(
      'SELECT to_regclass($1) IS NOT NULL AS exists',
      [table],
    );
    if (!rows[0]?.exists) {
      missingTables.push(table);
    }
  }
  return { ready: missingTables.length === 0, missingTables };
};
