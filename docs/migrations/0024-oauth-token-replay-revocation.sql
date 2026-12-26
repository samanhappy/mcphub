-- Required before upgrading deployments with DB_SYNCHRONIZE=false.
--
-- Adds grant-family tracking and rotated refresh-token hash retention columns
-- to oauth_tokens so refresh-token reuse and authorization-code replay can
-- revoke the affected grant family while keeping rotated tokens invisible to
-- older readers. Every statement is idempotent; names match TypeORM's defaults.

ALTER TABLE "oauth_tokens" ADD COLUMN IF NOT EXISTS "rotated_refresh_token_hash" character varying(64) CONSTRAINT "UQ_f6f43c04ed6558d8c0c226832f3" UNIQUE;
ALTER TABLE "oauth_tokens" ADD COLUMN IF NOT EXISTS "family_id" character varying(64);
ALTER TABLE "oauth_tokens" ADD COLUMN IF NOT EXISTS "rotated_at" TIMESTAMP;

CREATE INDEX IF NOT EXISTS "IDX_f6f43c04ed6558d8c0c226832f" ON "oauth_tokens" ("rotated_refresh_token_hash");
CREATE INDEX IF NOT EXISTS "IDX_fb68d5bec45b82dcb66f1e347c" ON "oauth_tokens" ("family_id");
