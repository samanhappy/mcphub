import { randomUUID } from 'node:crypto';
import { getAppDataSource, isDatabaseInitialized } from '../../db/connection.js';
import {
  flushAfterCommitHooks,
  isInDatabaseTransaction,
  runInDatabaseTransaction,
} from '../../db/transactionContext.js';
import { logger } from '../../utils/logger.js';
import type { AuthorizationAction } from '../../services/authorization/index.js';
import type { EeRbacRepository } from './repository.js';
import type { SqlQueryExecutor } from './schema.js';
import {
  ADMINISTRATOR_ROLE_SLUG,
  EE_RBAC_SCHEMA_VERSION,
  EE_RBAC_TABLES,
  isAdministratorRole,
  validateDelegatablePermissions,
  validateRoleDescription,
  validateRoleName,
  validateRoleSlug,
  type EeAssignmentRecord,
  type EeRbacState,
  type EeRoleRecord,
} from './types.js';

export class EeRbacError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'EeRbacError';
  }
}

export interface RbacAuditContext {
  actorUserId?: string | null;
  recordAudit?: (event: {
    action: string;
    targetId: string;
    changedFields: string[];
    detail?: Record<string, unknown>;
  }) => Promise<void>;
}

export interface RbacPreflightIssue {
  code: string;
  message: string;
}

export interface RbacPreflightResult {
  ok: boolean;
  issues: RbacPreflightIssue[];
  usersToInitialize: Array<{ id: string; username: string; targetRoleSlug: string }>;
}

export interface RbacStatus {
  available: boolean;
  state: EeRbacState | null;
  administratorCount: number;
  unassignedUserCount: number;
}

/**
 * Runs `work` in a database transaction and locks the single state row. Every
 * role, permission and assignment mutation takes the same lock in the same
 * order, so the last-Administrator invariant is checked against a serialized
 * view instead of a racy read.
 */
export const withRbacTransaction = async <T>(
  work: (executor: SqlQueryExecutor) => Promise<T>,
): Promise<T> => {
  if (isInDatabaseTransaction()) {
    return work(getAppDataSource());
  }
  if (!isDatabaseInitialized()) {
    throw new EeRbacError(
      503,
      'database-unavailable',
      'Enterprise RBAC requires PostgreSQL storage',
    );
  }
  const runner = getAppDataSource().createQueryRunner();
  try {
    await runner.connect();
    await runner.startTransaction();
    const { result, lifecycle } = runInDatabaseTransaction(runner, () => work(runner.manager));
    const value = await result;
    if (lifecycle.aborted) {
      throw new Error('Database transaction was marked aborted before commit');
    }
    await runner.commitTransaction();
    await flushAfterCommitHooks(lifecycle);
    return value;
  } catch (error) {
    if (runner.isTransactionActive) {
      await runner.rollbackTransaction().catch(() => undefined);
    }
    throw error;
  } finally {
    await runner.release().catch(() => undefined);
  }
};

const lockStateRow = async (executor: SqlQueryExecutor): Promise<void> => {
  await executor.query(
    `SELECT id FROM ${EE_RBAC_TABLES.state} WHERE id = 1 FOR UPDATE`,
  );
};

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

const requireUuid = (value: unknown, field: string): string => {
  if (!isUuid(value)) {
    throw new EeRbacError(400, 'invalid-id', `${field} must be a canonical UUID`);
  }
  return value;
};

export interface RbacServiceDependencies {
  repository: EeRbacRepository;
  runInTransaction?: <T>(work: (executor: SqlQueryExecutor) => Promise<T>) => Promise<T>;
}

export class EeRbacService {
  private readonly repository: EeRbacRepository;
  private readonly runTx: <T>(work: (executor: SqlQueryExecutor) => Promise<T>) => Promise<T>;

  constructor(deps: RbacServiceDependencies) {
    this.repository = deps.repository;
    this.runTx = deps.runInTransaction ?? withRbacTransaction;
  }

  public async getStatus(): Promise<RbacStatus> {
    const state = await this.repository.getState();
    const [administratorCount, unassigned] = await Promise.all([
      this.repository.countEnabledAdministrators(),
      this.repository.listUnassignedUsers(),
    ]);
    return {
      available: true,
      state,
      administratorCount,
      unassignedUserCount: unassigned.length,
    };
  }

  public async listRoles(): Promise<EeRoleRecord[]> {
    return this.repository.listRoles();
  }

  public async listAssignments(): Promise<EeAssignmentRecord[]> {
    return this.repository.listAssignments();
  }

  private async listUsersToInitialize(
    executor?: SqlQueryExecutor,
  ): Promise<RbacPreflightResult['usersToInitialize']> {
    const unassigned = await this.repository.listUnassignedUsers(executor);
    return unassigned.map((user) => ({
      id: user.id,
      username: user.username,
      targetRoleSlug: user.isAdmin ? ADMINISTRATOR_ROLE_SLUG : 'user',
    }));
  }

  /**
   * Verifies every precondition for turning the model on. Activation is refused
   * when any check fails; nothing is written by a failed preflight.
   */
  public async runPreflight(): Promise<RbacPreflightResult> {
    const issues: RbacPreflightIssue[] = [];
    const state = await this.repository.getState();
    if (!state) {
      issues.push({
        code: 'state-missing',
        message: `Table ${EE_RBAC_TABLES.state} has no version marker row; apply docs/migrations/0025-rbac.sql`,
      });
      return { ok: false, issues, usersToInitialize: [] };
    }
    if (state.schemaVersion !== EE_RBAC_SCHEMA_VERSION) {
      issues.push({
        code: 'schema-version-mismatch',
        message: `Expected schema version ${EE_RBAC_SCHEMA_VERSION} but found ${state.schemaVersion}`,
      });
    }

    const usersToInitialize = await this.listUsersToInitialize();

    if (usersToInitialize.length > 0) {
      const administratorCount = await this.repository.countEnabledAdministrators();
      const willCreateAdministrator = usersToInitialize.some(
        (user) => user.targetRoleSlug === ADMINISTRATOR_ROLE_SLUG,
      );
      if (administratorCount === 0 && !willCreateAdministrator) {
        issues.push({
          code: 'no-administrator',
          message:
            'No enabled user would hold the protected Administrator role after initialization.',
        });
      }
    } else {
      const administratorCount = await this.repository.countEnabledAdministrators();
      if (administratorCount === 0) {
        issues.push({
          code: 'no-administrator',
          message: 'No enabled user holds the protected Administrator role.',
        });
      }
    }

    return { ok: issues.length === 0, issues, usersToInitialize };
  }

  /**
   * Turns the model on. Called once from startup, never from HTTP: a deployment
   * that cannot activate refuses to start rather than serving un-enforced.
   * There is deliberately no counterpart that turns it off again.
   *
   * There is no operator to attribute activation to, so `activated_by` stays
   * NULL and no activity-log row is written: `recordAuditEvent` needs a request
   * and inventing one at boot would attribute the change to a synthetic actor.
   */
  public async activate(audit: RbacAuditContext = {}): Promise<RbacStatus> {
    const preflight = await this.runPreflight();
    if (!preflight.ok) {
      throw new EeRbacError(
        409,
        'preflight-failed',
        `Activation refused: ${preflight.issues.map((issue) => issue.message).join('; ')}`,
      );
    }

    let initializedUsers = 0;

    await this.runTx(async (executor) => {
      await lockStateRow(executor);
      const roles = await this.repository.listRoles(executor);
      const bySlug = new Map(roles.map((role) => [role.slug, role]));
      const administrator = bySlug.get(ADMINISTRATOR_ROLE_SLUG);
      const userRole = bySlug.get('user');
      if (!administrator || !userRole) {
        throw new EeRbacError(
          409,
          'builtin-roles-missing',
          'Protected built-in roles are missing; restart the service to reseed them.',
        );
      }

      // Re-read after taking the state lock instead of replaying the preflight
      // snapshot: activation now runs on every boot, so a sibling replica can
      // activate while this one is still computing preflight, and upserting the
      // stale list would overwrite a role an operator assigned in that window.
      const usersToInitialize = await this.listUsersToInitialize(executor);
      initializedUsers = usersToInitialize.length;

      // One-time initialization only. The legacy isAdmin column is never read
      // again after activation, so a role can never be silently re-granted.
      for (const candidate of usersToInitialize) {
        const role = candidate.targetRoleSlug === ADMINISTRATOR_ROLE_SLUG ? administrator : userRole;
        await this.repository.upsertAssignment(
          { userId: candidate.id, roleId: role.id, assignedBy: audit.actorUserId ?? null },
          executor,
        );
        await this.repository.setUserAdminFlag(
          candidate.id,
          isAdministratorRole(role),
          executor,
        );
      }

      const administratorCount = await this.repository.countEnabledAdministrators({}, executor);
      if (administratorCount === 0) {
        throw new EeRbacError(
          409,
          'no-administrator',
          'Activation refused: no enabled user would hold the protected Administrator role.',
        );
      }

      await this.repository.setActivated(
        { activated: true, activatedBy: audit.actorUserId ?? null },
        executor,
      );
      await this.repository.bumpPolicyRevision(executor);

      await audit.recordAudit?.({
        action: 'ee.rbac.activate',
        targetId: 'rbac',
        changedFields: ['activated'],
        detail: { initializedUsers },
      });
    });

    logger.info('[ee-rbac] Activated', { initializedUsers });
    return this.getStatus();
  }

  public async createRole(
    input: { slug: unknown; name: unknown; description?: unknown; permissions: unknown },
    audit: RbacAuditContext = {},
  ): Promise<EeRoleRecord> {
    let slug: string;
    let name: string;
    let description: string | null;
    let permissions: AuthorizationAction[];
    try {
      slug = validateRoleSlug(input.slug);
      name = validateRoleName(input.name);
      description = validateRoleDescription(input.description);
      permissions = validateDelegatablePermissions(input.permissions);
    } catch (error) {
      throw new EeRbacError(
        400,
        'invalid-role',
        error instanceof Error ? error.message : 'Invalid role',
      );
    }

    const roleId = randomUUID();
    await this.runTx(async (executor) => {
      await lockStateRow(executor);
      const existing = await this.repository.getRoleBySlug(slug, executor);
      if (existing) {
        throw new EeRbacError(409, 'role-slug-taken', `Role slug '${slug}' already exists`);
      }
      await this.repository.insertRole(
        { id: roleId, slug, name, description, createdBy: audit.actorUserId ?? null },
        permissions,
        executor,
      );
      await this.repository.bumpPolicyRevision(executor);
      await audit.recordAudit?.({
        action: 'ee.rbac.role.create',
        targetId: roleId,
        changedFields: ['slug', 'name', 'description', 'permissions'],
        detail: { slug, permissions },
      });
    });

    const created = await this.repository.getRoleById(roleId);
    if (!created) {
      throw new EeRbacError(500, 'role-not-found', 'Created role could not be read back');
    }
    return created;
  }

  public async updateRole(
    roleIdInput: unknown,
    input: { name?: unknown; description?: unknown; permissions?: unknown },
    audit: RbacAuditContext = {},
  ): Promise<EeRoleRecord> {
    const roleId = requireUuid(roleIdInput, 'roleId');
    let name: string | undefined;
    let description: string | null | undefined;
    let permissions: AuthorizationAction[] | undefined;
    try {
      if (input.name !== undefined) {
        name = validateRoleName(input.name);
      }
      if (input.description !== undefined) {
        description = validateRoleDescription(input.description);
      }
      if (input.permissions !== undefined) {
        permissions = validateDelegatablePermissions(input.permissions);
      }
    } catch (error) {
      throw new EeRbacError(
        400,
        'invalid-role',
        error instanceof Error ? error.message : 'Invalid role',
      );
    }

    await this.runTx(async (executor) => {
      await lockStateRow(executor);
      const existing = await this.repository.getRoleById(roleId, executor);
      if (!existing) {
        throw new EeRbacError(404, 'role-not-found', 'Role not found');
      }
      if (existing.isBuiltin) {
        throw new EeRbacError(
          409,
          'builtin-role-protected',
          'Protected built-in roles cannot be modified',
        );
      }
      await this.repository.updateRole(
        roleId,
        { name: name ?? existing.name, description: description ?? existing.description },
        executor,
      );
      if (permissions) {
        await this.repository.replaceRolePermissions(roleId, permissions, executor);
      }
      await this.repository.bumpPolicyRevision(executor);
      await audit.recordAudit?.({
        action: 'ee.rbac.role.update',
        targetId: roleId,
        changedFields: [
          ...(name !== undefined ? ['name'] : []),
          ...(description !== undefined ? ['description'] : []),
          ...(permissions ? ['permissions'] : []),
        ],
        ...(permissions ? { detail: { permissions } } : {}),
      });
    });

    const updated = await this.repository.getRoleById(roleId);
    if (!updated) {
      throw new EeRbacError(404, 'role-not-found', 'Role not found');
    }
    return updated;
  }

  public async deleteRole(
    roleIdInput: unknown,
    audit: RbacAuditContext = {},
  ): Promise<{ deleted: true; roleId: string }> {
    const roleId = requireUuid(roleIdInput, 'roleId');
    await this.runTx(async (executor) => {
      await lockStateRow(executor);
      const existing = await this.repository.getRoleById(roleId, executor);
      if (!existing) {
        throw new EeRbacError(404, 'role-not-found', 'Role not found');
      }
      if (existing.isBuiltin) {
        throw new EeRbacError(
          409,
          'builtin-role-protected',
          'Protected built-in roles cannot be deleted',
        );
      }
      const assignments = await this.repository.listAssignments(executor);
      const holders = assignments.filter((assignment) => assignment.roleId === roleId);
      if (holders.length > 0) {
        throw new EeRbacError(
          409,
          'role-in-use',
          `Role is still assigned to ${holders.length} user(s); reassign them first`,
        );
      }
      await this.repository.deleteRole(roleId, executor);
      await this.repository.bumpPolicyRevision(executor);
      await audit.recordAudit?.({
        action: 'ee.rbac.role.delete',
        targetId: roleId,
        changedFields: [],
        detail: { slug: existing.slug },
      });
    });
    return { deleted: true, roleId };
  }

  /**
   * Assigns exactly one role to exactly one user. The last enabled Administrator
   * can never be demoted: the check and the write share one transaction and the
   * same state-row lock.
   */
  public async assignRole(
    userIdInput: unknown,
    roleIdInput: unknown,
    audit: RbacAuditContext = {},
  ): Promise<EeAssignmentRecord> {
    const userId = requireUuid(userIdInput, 'userId');
    const roleId = requireUuid(roleIdInput, 'roleId');

    await this.runTx(async (executor) => {
      await lockStateRow(executor);
      const user = await this.repository.getUserById(userId, executor);
      if (!user) {
        throw new EeRbacError(404, 'user-not-found', 'User not found');
      }
      const role = await this.repository.getRoleById(roleId, executor);
      if (!role) {
        throw new EeRbacError(404, 'role-not-found', 'Role not found');
      }

      const current = await this.repository.getAssignmentForUser(userId, executor);
      if (current?.roleSlug === ADMINISTRATOR_ROLE_SLUG && !isAdministratorRole(role)) {
        const remaining = await this.repository.countEnabledAdministrators(
          { excludeUserId: userId },
          executor,
        );
        if (remaining === 0) {
          throw new EeRbacError(
            409,
            'last-administrator',
            'Refusing to demote the last enabled Administrator',
          );
        }
      }

      await this.repository.upsertAssignment(
        { userId, roleId, assignedBy: audit.actorUserId ?? null },
        executor,
      );
      await this.repository.setUserAdminFlag(userId, isAdministratorRole(role), executor);
      await this.repository.bumpPolicyRevision(executor);

      await audit.recordAudit?.({
        action: 'ee.rbac.assignment.set',
        targetId: userId,
        changedFields: ['roleId'],
        detail: { roleId, roleSlug: role.slug, username: user.username },
      });
    });

    const assignments = await this.repository.listAssignments();
    const assignment = assignments.find((entry) => entry.userId === userId);
    if (!assignment) {
      throw new EeRbacError(500, 'assignment-not-found', 'Assignment could not be read back');
    }
    return assignment;
  }

  /**
   * Verifies that disabling or deleting `userId` would not remove the last
   * enabled Administrator. Callers must hold the state-row lock for the whole
   * mutation so two concurrent reductions serialize.
   */
  public async assertNotLastAdministrator(
    userId: string,
    executor: SqlQueryExecutor,
  ): Promise<void> {
    const current = await this.repository.getAssignmentForUser(userId, executor);
    if (current?.roleSlug !== ADMINISTRATOR_ROLE_SLUG) {
      return;
    }
    const remaining = await this.repository.countEnabledAdministrators(
      { excludeUserId: userId },
      executor,
    );
    if (remaining === 0) {
      throw new EeRbacError(
        409,
        'last-administrator',
        'Refusing to disable or delete the last enabled Administrator',
      );
    }
  }
}
