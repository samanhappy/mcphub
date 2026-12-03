-- Configuration & access audit trail (#1530) — schema for deployments with DB_SYNCHRONIZE=false.
--
-- TypeORM creates these objects automatically when synchronization is enabled.
-- When DB_SYNCHRONIZE=false, apply this script before upgrading PostgreSQL deployments.
-- Every statement is idempotent. Do not add mcphub_revision triggers to audit_events.

ALTER TABLE "system_config" ADD COLUMN IF NOT EXISTS "audit" text;

CREATE TABLE IF NOT EXISTS "audit_events" (
  "id" BIGSERIAL PRIMARY KEY,
  "occurred_at" timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  "actor_username" character varying(255) NOT NULL,
  "actor_via" character varying(32) NOT NULL,
  "actor_key_id" character varying(255),
  "action" character varying(128) NOT NULL,
  "target_type" character varying(64) NOT NULL,
  "target_id" character varying(255) NOT NULL,
  "outcome" character varying(32) NOT NULL DEFAULT 'success',
  "changed_fields" text,
  "detail" text,
  "ip" character varying(64),
  "request_id" character varying(128)
);

CREATE INDEX IF NOT EXISTS "idx_audit_events_occurred_id" ON "audit_events" ("occurred_at", "id");
CREATE INDEX IF NOT EXISTS "idx_audit_events_actor" ON "audit_events" ("actor_username");
CREATE INDEX IF NOT EXISTS "idx_audit_events_action" ON "audit_events" ("action");
CREATE INDEX IF NOT EXISTS "idx_audit_events_target" ON "audit_events" ("target_type", "target_id");
