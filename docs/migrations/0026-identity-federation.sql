-- Enterprise Edition Migration 0002: Enterprise Identity Federation policy schema
--
-- Purely additive schema for outbound OAuth 2.0 Token Exchange (RFC 8693 / Keycloak)
-- and Microsoft Entra ID On-Behalf-Of (OBO) provider and per-server target policies.
--
-- Never alters upstream tables. Raw client secrets are never persisted here;
-- `client_secret_ref` stores only an environment-variable reference (`env:MCPHUB_EE_FED_*`).
-- Applying this migration is idempotent and safe to roll back by disabling the feature.

BEGIN;

CREATE TABLE IF NOT EXISTS ee_federation_providers (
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
);

CREATE TABLE IF NOT EXISTS ee_federation_targets (
  server_id varchar(128) PRIMARY KEY,
  provider_id uuid NOT NULL REFERENCES ee_federation_providers(id) ON DELETE RESTRICT,
  enabled boolean NOT NULL DEFAULT false,
  expected_url text NOT NULL,
  target_audience varchar(255) NOT NULL,
  target_scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
  require_exact_downstream_scopes boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ee_federation_targets_provider
  ON ee_federation_targets (provider_id);

DO $$
BEGIN
  IF to_regprocedure('mcphub_bump_revision()') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS mcphub_revision_changed ON "ee_federation_providers";
    CREATE TRIGGER mcphub_revision_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
      ON "ee_federation_providers" FOR EACH STATEMENT EXECUTE FUNCTION mcphub_bump_revision();
    DROP TRIGGER IF EXISTS mcphub_revision_changed ON "ee_federation_targets";
    CREATE TRIGGER mcphub_revision_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
      ON "ee_federation_targets" FOR EACH STATEMENT EXECUTE FUNCTION mcphub_bump_revision();
  END IF;
END $$;

COMMIT;
