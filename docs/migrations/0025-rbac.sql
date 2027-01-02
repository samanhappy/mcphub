-- Enterprise Edition Migration 0001: Enterprise RBAC persistence schema
--
-- The single Enterprise RBAC migration. It creates the ee_rbac_* tables and
-- removes the tables of the two engines that preceded it, so a fresh
-- deployment needs exactly this file.
--
-- Never alters upstream tables. Required before running serving replicas
-- (DB_SYNCHRONIZE=false), and before activation can succeed. The built-in
-- roles are seeded by the service on startup (`seedBuiltinRoles`) so this file
-- stays a pure schema migration. Applying it is idempotent.
--
-- Enterprise RBAC has never been released, so there is no in-place upgrade
-- path from the pre-rename `ee_simple_*` schema: a database that already has
-- those tables must be reset. This file refuses to run against one rather than
-- leaving two generations of tables side by side.

BEGIN;

-- Pre-rename schema. Refuse rather than silently coexist: an operator who
-- believes they upgraded in place would keep reading stale role assignments
-- from tables nothing writes to any more.
DO $$
BEGIN
  IF to_regclass('ee_simple_rbac_state') IS NOT NULL
     OR to_regclass('ee_simple_roles') IS NOT NULL
     OR to_regclass('ee_simple_role_permissions') IS NOT NULL
     OR to_regclass('ee_simple_user_roles') IS NOT NULL THEN
    RAISE EXCEPTION
      'Refusing to migrate: this database still holds the pre-rename ee_simple_* schema. Enterprise RBAC was never released, so there is no in-place upgrade. Reset the database and re-apply this migration.';
  END IF;
END
$$;

-- Retired predecessor engine. Bindings are the only table that carried
-- authorization state, so the drop is refused while any row remains.
-- ee_role_permissions is deliberately not guarded: the retired engine seeded
-- its built-in roles on every startup, so guarding it would refuse every
-- deployment that ever booted with the old code present.
--
-- The guard and the drops both resolve unqualified names through search_path on
-- purpose. The retired migration created these tables unqualified, so a
-- schema-qualified guard would inspect public.ee_role_bindings while the drops
-- hit whichever schema search_path resolves first: on a deployment whose
-- search_path does not start with public the guard would see NULL, skip the
-- check, and drop a non-empty bindings table.
DO $$
DECLARE
  binding_count bigint;
BEGIN
  IF to_regclass('ee_role_bindings') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM ee_role_bindings' INTO binding_count;
    IF binding_count > 0 THEN
      RAISE EXCEPTION
        'Refusing to drop the retired predecessor tables: ee_role_bindings still holds % row(s). Export them before applying this migration.',
        binding_count;
    END IF;
  END IF;
END
$$;

-- ee_role_bindings references ee_roles with ON DELETE RESTRICT, so the order
-- matters even though the guard above guarantees the table is empty.
DROP TABLE IF EXISTS ee_role_bindings;
DROP TABLE IF EXISTS ee_role_permissions;
DROP TABLE IF EXISTS ee_roles;
DROP TABLE IF EXISTS ee_rbac_settings;

CREATE TABLE IF NOT EXISTS ee_rbac_state (
  id integer PRIMARY KEY CHECK (id = 1),
  schema_version integer NOT NULL DEFAULT 1,
  activated boolean NOT NULL DEFAULT false,
  policy_revision varchar(64) NOT NULL DEFAULT '0',
  activated_at timestamptz NULL,
  activated_by uuid NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO ee_rbac_state (id, schema_version, activated, policy_revision)
VALUES (1, 1, false, '0')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS ee_rbac_roles (
  id uuid PRIMARY KEY,
  slug varchar(63) UNIQUE NOT NULL,
  name varchar(120) NOT NULL,
  description text NULL,
  is_builtin boolean NOT NULL DEFAULT false,
  created_by uuid NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ee_rbac_role_permissions (
  role_id uuid NOT NULL REFERENCES ee_rbac_roles(id) ON DELETE CASCADE,
  action varchar(64) NOT NULL,
  PRIMARY KEY (role_id, action)
);

CREATE TABLE IF NOT EXISTS ee_rbac_user_roles (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  role_id uuid NOT NULL REFERENCES ee_rbac_roles(id) ON DELETE RESTRICT,
  assigned_by uuid NULL REFERENCES users(id) ON DELETE SET NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ee_rbac_user_roles_role
  ON ee_rbac_user_roles (role_id);

COMMIT;
