-- Required before upgrading deployments with DB_SYNCHRONIZE=false.
--
-- Adds the SHA-256 columns for OAuth client secrets and tokens, and allows
-- access_token to be empty. Existing values are kept, so older versions keep
-- working. Every statement is idempotent; names match the ones TypeORM generates.

ALTER TABLE "oauth_clients" ADD COLUMN IF NOT EXISTS "client_secret_hash" character varying(64);

ALTER TABLE "oauth_tokens" ADD COLUMN IF NOT EXISTS "access_token_hash" character varying(64) CONSTRAINT "UQ_106cc08f99327d67172b5ecf4ae" UNIQUE;
ALTER TABLE "oauth_tokens" ADD COLUMN IF NOT EXISTS "refresh_token_hash" character varying(64) CONSTRAINT "UQ_c740cc0990265bb0e8e51ca986b" UNIQUE;
ALTER TABLE "oauth_tokens" ALTER COLUMN "access_token" DROP NOT NULL;

CREATE INDEX IF NOT EXISTS "IDX_106cc08f99327d67172b5ecf4a" ON "oauth_tokens" ("access_token_hash");
CREATE INDEX IF NOT EXISTS "IDX_c740cc0990265bb0e8e51ca986" ON "oauth_tokens" ("refresh_token_hash");
