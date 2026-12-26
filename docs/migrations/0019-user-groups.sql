-- First-class flat User Groups — schema for deployments with DB_SYNCHRONIZE=false.
--
-- TypeORM creates these tables automatically when synchronization is enabled.
-- Every statement is idempotent and backfills existing user group names from
-- users, servers, and groups without changing current sharing behavior.

CREATE TABLE IF NOT EXISTS "user_groups" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid(),
  "name" character varying(120) NOT NULL,
  "description" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "PK_user_groups" PRIMARY KEY ("id"),
  CONSTRAINT "UQ_user_groups_name" UNIQUE ("name")
);

CREATE TABLE IF NOT EXISTS "user_group_memberships" (
  "user_id" uuid NOT NULL,
  "group_id" uuid NOT NULL,
  "source" character varying(64) NOT NULL DEFAULT 'manual',
  "granted_by" character varying(255),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "PK_user_group_memberships" PRIMARY KEY ("user_id", "group_id", "source"),
  CONSTRAINT "FK_user_group_memberships_user" FOREIGN KEY ("user_id")
    REFERENCES "users"("id") ON DELETE CASCADE,
  CONSTRAINT "FK_user_group_memberships_group" FOREIGN KEY ("group_id")
    REFERENCES "user_groups"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_user_group_memberships_group"
  ON "user_group_memberships" ("group_id");

-- Idempotent backfill of existing user group names referenced by users, servers, and groups.
-- Note: users."userGroups" and servers."sharedWithUserGroups" are PostgreSQL text[] columns,
-- whereas groups."sharedWithUserGroups" is a TypeORM simple-json (text) column.
INSERT INTO "user_groups" ("name")
SELECT DISTINCT BTRIM(g)
FROM (
  SELECT unnest(COALESCE("userGroups", ARRAY[]::text[])) AS g FROM "users"
  UNION
  SELECT unnest(COALESCE("sharedWithUserGroups", ARRAY[]::text[])) AS g FROM "servers"
  UNION
  SELECT jsonb_array_elements_text("sharedWithUserGroups"::jsonb) AS g
  FROM "groups"
  WHERE "sharedWithUserGroups" IS NOT NULL
    AND BTRIM("sharedWithUserGroups") LIKE '[%'
) existing
WHERE BTRIM(g) <> '' AND char_length(BTRIM(g)) <= 120
ON CONFLICT ("name") DO NOTHING;

-- Backfill existing users."userGroups" as manual memberships without promoting
-- user/group pairs already covered by an external membership source.
INSERT INTO "user_group_memberships" ("user_id", "group_id", "source")
SELECT DISTINCT u."id", ug."id", 'manual'
FROM "users" u
CROSS JOIN LATERAL unnest(COALESCE(u."userGroups", ARRAY[]::text[])) AS raw_name
JOIN "user_groups" ug ON ug."name" = BTRIM(raw_name)
WHERE BTRIM(raw_name) <> ''
  AND NOT EXISTS (
    SELECT 1
    FROM "user_group_memberships" existing
    WHERE existing."user_id" = u."id"
      AND existing."group_id" = ug."id"
  )
ON CONFLICT ("user_id", "group_id", "source") DO NOTHING;
