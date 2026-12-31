-- Enterprise OIDC Group Mapping (#49) — additive schema for deployments with
-- DB_SYNCHRONIZE=false.
--
-- Prerequisites:
--   Apply upstream docs/migrations/0019-user-groups.sql first so the `user_groups`
--   and `user_group_memberships` tables exist.
--
-- Every statement is idempotent.

CREATE TABLE IF NOT EXISTS ee_oidc_group_mapping_config (
  id integer PRIMARY KEY CHECK (id = 1),
  enabled boolean NOT NULL DEFAULT false,
  provider_id varchar(120) NOT NULL DEFAULT 'oidc',
  trusted_issuer varchar(512) NULL,
  expected_tenant_id varchar(128) NULL,
  group_claim_name varchar(120) NOT NULL DEFAULT 'groups',
  updated_by uuid NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO ee_oidc_group_mapping_config (id, enabled, provider_id, group_claim_name)
VALUES (1, false, 'oidc', 'groups')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS ee_oidc_group_mappings (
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
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ee_oidc_group_mappings_binding
  ON ee_oidc_group_mappings
  (provider_id, trusted_issuer, COALESCE(expected_tenant_id, ''), external_group_id, local_user_group_id);

CREATE INDEX IF NOT EXISTS idx_ee_oidc_group_mappings_local_group
  ON ee_oidc_group_mappings (local_user_group_id);

CREATE TABLE IF NOT EXISTS ee_oidc_group_sync_diagnostics (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  provider_id varchar(120) NOT NULL,
  last_status varchar(32) NOT NULL,
  last_reason_code varchar(64) NULL,
  matched_mapping_count integer NOT NULL DEFAULT 0,
  granted_group_count integer NOT NULL DEFAULT 0,
  synced_at timestamptz NOT NULL DEFAULT now()
);
