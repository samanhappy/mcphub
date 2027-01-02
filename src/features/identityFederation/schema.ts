import type { DataSource, EntityManager } from 'typeorm';
import { EE_FEDERATION_TABLES, EE_FEDERATION_TABLE_LIST } from './types.js';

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
 * Additive, idempotent DDL for Enterprise Identity Federation policies.
 * Never alters upstream tables. Raw secrets are never stored in these tables.
 */
export const EE_FEDERATION_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ${EE_FEDERATION_TABLES.providers} (
    id uuid PRIMARY KEY,
    name varchar(120) UNIQUE NOT NULL,
    protocol varchar(32) NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    issuer text NOT NULL,
    jwks_uri text NOT NULL,
    token_endpoint text NOT NULL,
    tenant_id varchar(128) NULL,
    client_id varchar(255) NOT NULL,
    client_auth_method varchar(32) NOT NULL DEFAULT 'client_secret_post',
    client_secret_ref varchar(128) NOT NULL,
    hub_audience varchar(255) NOT NULL,
    allowed_callers jsonb NOT NULL DEFAULT '[]'::jsonb,
    inbound_scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
    allowed_algorithms jsonb NOT NULL DEFAULT '["RS256","ES256"]'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS ${EE_FEDERATION_TABLES.targets} (
    server_id varchar(128) PRIMARY KEY,
    provider_id uuid NOT NULL REFERENCES ${EE_FEDERATION_TABLES.providers}(id) ON DELETE RESTRICT,
    enabled boolean NOT NULL DEFAULT false,
    expected_url text NOT NULL,
    target_audience varchar(255) NOT NULL,
    target_scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
    require_exact_downstream_scopes boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ee_federation_targets_provider
    ON ${EE_FEDERATION_TABLES.targets} (provider_id)`,
];

export const ensureEeFederationSchema = async (
  executor: SqlQueryExecutor | DataSource | EntityManager,
): Promise<void> => {
  await runInOptionalTransaction(executor, async (tx) => {
    for (const statement of EE_FEDERATION_DDL_STATEMENTS) {
      await tx.query(statement);
    }
  });
};

export interface SchemaVerificationResult {
  ready: boolean;
  missingTables: string[];
}

export const verifyEeFederationSchemaExists = async (
  executor: SqlQueryExecutor,
): Promise<SchemaVerificationResult> => {
  const missingTables: string[] = [];
  for (const tableName of EE_FEDERATION_TABLE_LIST) {
    const rows = await executor.query<Array<{ reg: string | null }>>(
      `SELECT to_regclass($1) AS reg`,
      [tableName],
    );
    if (!rows?.[0]?.reg) {
      missingTables.push(tableName);
    }
  }
  return { ready: missingTables.length === 0, missingTables };
};
