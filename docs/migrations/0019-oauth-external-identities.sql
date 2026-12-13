-- JWT bearer grant (ID-JAG) external identity links — schema for deployments with DB_SYNCHRONIZE=false.
--
-- TypeORM creates this table itself when synchronization is enabled. When it is
-- disabled, apply this file once before upgrading. Every statement is idempotent.
--
-- Column names follow TypeORM's default naming strategy: a camelCase property
-- keeps its case and must be quoted, exactly as the entity declares it.

CREATE TABLE IF NOT EXISTS "oauth_external_identities" (
  "id" uuid NOT NULL,
  "issuer" text NOT NULL,
  "subjectHash" character varying(64) NOT NULL,
  "username" character varying(255) NOT NULL,
  "createdAt" character varying(30) NOT NULL,
  "lastUsedAt" character varying(30),
  CONSTRAINT "PK_oauth_external_identities" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "IDX_oauth_external_identities_subject" ON "oauth_external_identities" ("issuer", "subjectHash");
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_oauth_external_identities_user" ON "oauth_external_identities" ("issuer", "username");
CREATE INDEX IF NOT EXISTS "IDX_oauth_external_identities_username" ON "oauth_external_identities" ("username");
