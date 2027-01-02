import type { AuthorizationAction } from '../../services/authorization/index.js';
import type { SqlQueryExecutor } from './schema.js';
import {
  ADMINISTRATOR_ROLE_SLUG,
  EE_RBAC_TABLES,
  type EeAssignmentRecord,
  type EePrincipalRole,
  type EeRbacState,
  type EeRoleRecord,
} from './types.js';

interface StateRow {
  schema_version: number;
  activated: boolean;
  policy_revision: string;
  activated_at: Date | string | null;
  activated_by: string | null;
  updated_at: Date | string;
}

interface RoleRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  is_builtin: boolean;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  actions: string[] | null;
}

interface AssignmentRow {
  user_id: string;
  username: string;
  disabled: boolean;
  role_id: string | null;
  role_slug: string | null;
  role_name: string | null;
  role_is_builtin: boolean | null;
  assigned_by: string | null;
  assigned_at: Date | string | null;
  updated_at: Date | string | null;
}

const toIso = (value: Date | string | null): string | null => {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
};

const toRoleRecord = (row: RoleRow): EeRoleRecord => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  description: row.description,
  isBuiltin: row.is_builtin,
  permissions: (row.actions ?? []) as AuthorizationAction[],
  createdBy: row.created_by,
  createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
  updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
});

const ROLE_SELECT = `
  SELECT r.id, r.slug, r.name, r.description, r.is_builtin, r.created_by, r.created_at, r.updated_at,
         COALESCE(
           ARRAY(SELECT p.action FROM ${EE_RBAC_TABLES.rolePermissions} p
                 WHERE p.role_id = r.id ORDER BY p.action),
           ARRAY[]::varchar[]
         ) AS actions
  FROM ${EE_RBAC_TABLES.roles} r`;

export class EeRbacRepository {
  constructor(private readonly getExecutor: () => SqlQueryExecutor) {}

  private executor(): SqlQueryExecutor {
    return this.getExecutor();
  }

  public async getState(executor?: SqlQueryExecutor): Promise<EeRbacState | null> {
    const rows = await (executor ?? this.executor()).query<StateRow[]>(
      `SELECT schema_version, activated, policy_revision, activated_at, activated_by, updated_at
       FROM ${EE_RBAC_TABLES.state} WHERE id = 1`,
    );
    const row = rows[0];
    if (!row) {
      return null;
    }
    return {
      schemaVersion: row.schema_version,
      activated: row.activated,
      policyRevision: row.policy_revision,
      activatedAt: toIso(row.activated_at),
      activatedBy: row.activated_by,
      updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
    };
  }

  public async listRoles(executor?: SqlQueryExecutor): Promise<EeRoleRecord[]> {
    const rows = await (executor ?? this.executor()).query<RoleRow[]>(
      `${ROLE_SELECT} ORDER BY r.is_builtin DESC, r.slug ASC`,
    );
    return rows.map(toRoleRecord);
  }

  public async getRoleById(
    roleId: string,
    executor?: SqlQueryExecutor,
  ): Promise<EeRoleRecord | null> {
    const rows = await (executor ?? this.executor()).query<RoleRow[]>(
      `${ROLE_SELECT} WHERE r.id = $1`,
      [roleId],
    );
    return rows[0] ? toRoleRecord(rows[0]) : null;
  }

  public async getRoleBySlug(
    slug: string,
    executor?: SqlQueryExecutor,
  ): Promise<EeRoleRecord | null> {
    const rows = await (executor ?? this.executor()).query<RoleRow[]>(
      `${ROLE_SELECT} WHERE r.slug = $1`,
      [slug],
    );
    return rows[0] ? toRoleRecord(rows[0]) : null;
  }

  public async insertRole(
    input: { id: string; slug: string; name: string; description: string | null; createdBy: string | null },
    permissions: readonly AuthorizationAction[],
    executor?: SqlQueryExecutor,
  ): Promise<void> {
    const tx = executor ?? this.executor();
    await tx.query(
      `INSERT INTO ${EE_RBAC_TABLES.roles} (id, slug, name, description, is_builtin, created_by)
       VALUES ($1, $2, $3, $4, false, $5)`,
      [input.id, input.slug, input.name, input.description, input.createdBy],
    );
    for (const action of permissions) {
      await tx.query(
        `INSERT INTO ${EE_RBAC_TABLES.rolePermissions} (role_id, action) VALUES ($1, $2)`,
        [input.id, action],
      );
    }
  }

  public async updateRole(
    roleId: string,
    input: { name: string; description: string | null },
    executor?: SqlQueryExecutor,
  ): Promise<void> {
    await (executor ?? this.executor()).query(
      `UPDATE ${EE_RBAC_TABLES.roles}
       SET name = $2, description = $3, updated_at = now()
       WHERE id = $1`,
      [roleId, input.name, input.description],
    );
  }

  public async replaceRolePermissions(
    roleId: string,
    permissions: readonly AuthorizationAction[],
    executor?: SqlQueryExecutor,
  ): Promise<void> {
    const tx = executor ?? this.executor();
    await tx.query(
      `DELETE FROM ${EE_RBAC_TABLES.rolePermissions} WHERE role_id = $1`,
      [roleId],
    );
    for (const action of permissions) {
      await tx.query(
        `INSERT INTO ${EE_RBAC_TABLES.rolePermissions} (role_id, action) VALUES ($1, $2)`,
        [roleId, action],
      );
    }
  }

  public async deleteRole(roleId: string, executor?: SqlQueryExecutor): Promise<void> {
    await (executor ?? this.executor()).query(
      `DELETE FROM ${EE_RBAC_TABLES.roles} WHERE id = $1 AND is_builtin = false`,
      [roleId],
    );
  }

  /**
   * Every user with their single assigned role, including users created after
   * activation who have none yet: without them the dashboard cannot give a new
   * user a first role.
   */
  public async listAssignments(executor?: SqlQueryExecutor): Promise<EeAssignmentRecord[]> {
    const rows = await (executor ?? this.executor()).query<AssignmentRow[]>(
      `SELECT u.id AS user_id, u.username, u.disabled, ur.role_id, r.slug AS role_slug,
              r.name AS role_name, r.is_builtin AS role_is_builtin, ur.assigned_by,
              ur.assigned_at, ur.updated_at
       FROM users u
       LEFT JOIN ${EE_RBAC_TABLES.userRoles} ur ON ur.user_id = u.id
       LEFT JOIN ${EE_RBAC_TABLES.roles} r ON r.id = ur.role_id
       ORDER BY u.username ASC`,
    );
    return rows.map((row) => ({
      userId: row.user_id,
      username: row.username,
      disabled: row.disabled,
      roleId: row.role_id,
      roleSlug: row.role_slug,
      roleName: row.role_name,
      roleIsBuiltin: row.role_is_builtin ?? false,
      assignedBy: row.assigned_by,
      assignedAt: toIso(row.assigned_at),
      updatedAt: toIso(row.updated_at),
    }));
  }

  public async listUnassignedUsers(
    executor?: SqlQueryExecutor,
  ): Promise<Array<{ id: string; username: string; isAdmin: boolean }>> {
    return (executor ?? this.executor()).query(
      `SELECT u.id, u.username, u."isAdmin" AS "isAdmin"
       FROM users u
       LEFT JOIN ${EE_RBAC_TABLES.userRoles} ur ON ur.user_id = u.id
       WHERE ur.user_id IS NULL
       ORDER BY u.username ASC`,
    );
  }

  public async getAssignmentForUser(
    userId: string,
    executor?: SqlQueryExecutor,
  ): Promise<{ userId: string; roleId: string; roleSlug: string } | null> {
    const rows = await (executor ?? this.executor()).query<
      Array<{ user_id: string; role_id: string; role_slug: string }>
    >(
      `SELECT ur.user_id, ur.role_id, r.slug AS role_slug
       FROM ${EE_RBAC_TABLES.userRoles} ur
       JOIN ${EE_RBAC_TABLES.roles} r ON r.id = ur.role_id
       WHERE ur.user_id = $1`,
      [userId],
    );
    const row = rows[0];
    return row ? { userId: row.user_id, roleId: row.role_id, roleSlug: row.role_slug } : null;
  }

  public async upsertAssignment(
    input: { userId: string; roleId: string; assignedBy: string | null },
    executor?: SqlQueryExecutor,
  ): Promise<void> {
    await (executor ?? this.executor()).query(
      `INSERT INTO ${EE_RBAC_TABLES.userRoles} (user_id, role_id, assigned_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET
         role_id = EXCLUDED.role_id,
         assigned_by = EXCLUDED.assigned_by,
         updated_at = now()`,
      [input.userId, input.roleId, input.assignedBy],
    );
  }

  public async setUserAdminFlag(
    userId: string,
    isAdmin: boolean,
    executor?: SqlQueryExecutor,
  ): Promise<void> {
    await (executor ?? this.executor()).query(
      `UPDATE users SET "isAdmin" = $2 WHERE id = $1`,
      [userId, isAdmin],
    );
  }

  /**
   * Enabled real users currently holding the protected Administrator role.
   * System bearer keys and SSO-only identities are never counted because they
   * carry no `users` row.
   */
  public async countEnabledAdministrators(
    options: { excludeUserId?: string } = {},
    executor?: SqlQueryExecutor,
  ): Promise<number> {
    const rows = await (executor ?? this.executor()).query<Array<{ total: string | number }>>(
      `SELECT COUNT(*)::int AS total
       FROM ${EE_RBAC_TABLES.userRoles} ur
       JOIN users u ON u.id = ur.user_id
       JOIN ${EE_RBAC_TABLES.roles} r ON r.id = ur.role_id
       WHERE r.is_builtin = true AND r.slug = $1
         AND u.disabled = false
         ${options.excludeUserId ? 'AND ur.user_id <> $2' : ''}`,
      options.excludeUserId
        ? [ADMINISTRATOR_ROLE_SLUG, options.excludeUserId]
        : [ADMINISTRATOR_ROLE_SLUG],
    );
    return Number(rows[0]?.total ?? 0);
  }

  public async bumpPolicyRevision(executor?: SqlQueryExecutor): Promise<string> {
    const rows = await (executor ?? this.executor()).query<Array<{ policy_revision: string }>>(
      `UPDATE ${EE_RBAC_TABLES.state}
       SET policy_revision = (COALESCE(NULLIF(policy_revision, '')::bigint, 0) + 1)::text,
           updated_at = now()
       WHERE id = 1
       RETURNING policy_revision`,
    );
    return rows[0]?.policy_revision ?? '0';
  }

  public async setActivated(
    input: { activated: boolean; activatedBy: string | null },
    executor?: SqlQueryExecutor,
  ): Promise<void> {
    await (executor ?? this.executor()).query(
      `UPDATE ${EE_RBAC_TABLES.state}
       SET activated = $1,
           activated_at = CASE WHEN $1 THEN now() ELSE activated_at END,
           activated_by = CASE WHEN $1 THEN $2 ELSE activated_by END,
           updated_at = now()
       WHERE id = 1`,
      [input.activated, input.activatedBy],
    );
  }

  public async findUserIdByUsername(
    username: string,
    executor?: SqlQueryExecutor,
  ): Promise<string | null> {
    const rows = await (executor ?? this.executor()).query<Array<{ id: string }>>(
      'SELECT id FROM users WHERE username = $1',
      [username],
    );
    return rows[0]?.id ?? null;
  }

  public async getUserById(
    userId: string,
    executor?: SqlQueryExecutor,
  ): Promise<{ id: string; username: string; disabled: boolean } | null> {
    const rows = await (executor ?? this.executor()).query<
      Array<{ id: string; username: string; disabled: boolean }>
    >('SELECT id, username, disabled FROM users WHERE id = $1', [userId]);
    return rows[0] ?? null;
  }

  /**
   * Single round trip used on every authenticated management request: the
   * activation flag plus the caller's role and permissions. Deliberately
   * uncached so a revocation takes effect on the very next request.
   */
  public async resolvePrincipalRole(
    identity: { userId?: string; username?: string },
    executor?: SqlQueryExecutor,
  ): Promise<EePrincipalRole | null> {
    const tx = executor ?? this.executor();
    let userId = identity.userId;
    if (!userId && identity.username) {
      userId = (await this.findUserIdByUsername(identity.username, tx)) ?? undefined;
    }
    if (!userId) {
      const state = await this.getState(tx);
      return state
        ? {
            activated: state.activated,
            roleId: null,
            roleSlug: null,
            roleName: null,
            isBuiltin: false,
            permissions: [],
          }
        : null;
    }

    const rows = await tx.query<
      Array<{
        activated: boolean;
        role_id: string | null;
        role_slug: string | null;
        role_name: string | null;
        is_builtin: boolean | null;
        actions: string[] | null;
      }>
    >(
      `SELECT st.activated,
              r.id AS role_id,
              r.slug AS role_slug,
              r.name AS role_name,
              r.is_builtin,
              COALESCE(
                ARRAY(SELECT p.action FROM ${EE_RBAC_TABLES.rolePermissions} p
                      WHERE p.role_id = r.id ORDER BY p.action),
                ARRAY[]::varchar[]
              ) AS actions
       FROM ${EE_RBAC_TABLES.state} st
       LEFT JOIN ${EE_RBAC_TABLES.userRoles} ur ON ur.user_id = $1
       LEFT JOIN ${EE_RBAC_TABLES.roles} r ON r.id = ur.role_id
       WHERE st.id = 1`,
      [userId],
    );

    const row = rows[0];
    if (!row) {
      return null;
    }
    return {
      activated: row.activated,
      roleId: row.role_id,
      roleSlug: row.role_slug,
      roleName: row.role_name,
      isBuiltin: Boolean(row.is_builtin),
      permissions: (row.actions ?? []) as AuthorizationAction[],
    };
  }
}
