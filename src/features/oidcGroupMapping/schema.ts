import type { DataSource, EntityManager } from 'typeorm';
import {
  DEFAULT_GROUP_CLAIM_NAME,
  DEFAULT_OIDC_PROVIDER_ID,
  EE_OIDC_GROUP_MAPPING_TABLES,
  EE_OIDC_GROUP_MAPPING_TABLE_LIST,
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
 * Idempotent additive DDL for Enterprise OIDC Group Mapping.
 * Preserves all upstream tables and rolls back cleanly without dropping data.
 */
export const EE_OIDC_GROUP_MAPPING_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ${EE_OIDC_GROUP_MAPPING_TABLES.config} (
    id integer PRIMARY KEY CHECK (id = 1),
    enabled boolean NOT NULL DEFAULT false,
    provider_id varchar(120) NOT NULL DEFAULT '${DEFAULT_OIDC_PROVIDER_ID}',
    trusted_issuer varchar(512) NULL,
    expected_tenant_id varchar(128) NULL,
    group_claim_name varchar(120) NOT NULL DEFAULT '${DEFAULT_GROUP_CLAIM_NAME}',
    updated_by uuid NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `INSERT INTO ${EE_OIDC_GROUP_MAPPING_TABLES.config} (id, enabled, provider_id, group_claim_name)
   VALUES (1, false, '${DEFAULT_OIDC_PROVIDER_ID}', '${DEFAULT_GROUP_CLAIM_NAME}')
   ON CONFLICT (id) DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS ${EE_OIDC_GROUP_MAPPING_TABLES.mappings} (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_id varchar(120) NOT NULL,
    trusted_issuer varchar(512) NOT NULL,
    expected_tenant_id varchar(128) NULL,
    external_group_id varchar(255) NOT NULL,
    external_group_label varchar(255) NULL,
    local_user_group_id uuid NOT NULL REFERENCES user_groups(id) ON DELETE RESTRICT,
    enabled boolean NOT NULL DEFAULT true,
    created_by uuid NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_ee_oidc_group_mappings_binding
    ON ${EE_OIDC_GROUP_MAPPING_TABLES.mappings}
    (provider_id, trusted_issuer, COALESCE(expected_tenant_id, ''), external_group_id, local_user_group_id)`,
  `CREATE INDEX IF NOT EXISTS idx_ee_oidc_group_mappings_local_group
    ON ${EE_OIDC_GROUP_MAPPING_TABLES.mappings} (local_user_group_id)`,
  `CREATE TABLE IF NOT EXISTS ${EE_OIDC_GROUP_MAPPING_TABLES.diagnostics} (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    provider_id varchar(120) NOT NULL,
    last_status varchar(32) NOT NULL,
    last_reason_code varchar(64) NULL,
    matched_mapping_count integer NOT NULL DEFAULT 0,
    granted_group_count integer NOT NULL DEFAULT 0,
    synced_at timestamptz NOT NULL DEFAULT now()
  )`,
];

export const ensureEeOidcGroupMappingSchema = async (
  executor: SqlQueryExecutor | DataSource | EntityManager,
): Promise<void> => {
  await runInOptionalTransaction(executor, async (tx) => {
    for (const statement of EE_OIDC_GROUP_MAPPING_DDL_STATEMENTS) {
      await tx.query(statement);
    }
  });
};

export const verifyEeOidcGroupMappingSchemaExists = async (
  executor: SqlQueryExecutor,
): Promise<{ ready: boolean; missingTables: string[] }> => {
  const rows = (await executor.query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = current_schema()
       AND table_name = ANY($1::text[])`,
    [[...EE_OIDC_GROUP_MAPPING_TABLE_LIST]],
  )) as Array<{ table_name: string }>;

  const present = new Set(rows.map((r) => r.table_name));
  const missingTables = EE_OIDC_GROUP_MAPPING_TABLE_LIST.filter((name) => !present.has(name));
  return { ready: missingTables.length === 0, missingTables };
};
