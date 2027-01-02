import type { NextFunction, Request, Response } from 'express';
import { getAppDataSource } from '../../db/connection.js';
import { isInDatabaseTransaction } from '../../db/transactionContext.js';
import { recordAuditEvent } from '../../services/auditService.js';
import { UserContextService } from '../../services/userContextService.js';
import type { BearerKey, IUser } from '../../types/index.js';
import { logger } from '../../utils/logger.js';
import { seedRbacMemo } from './evaluator.js';
import type { EeRbacRuntime } from './index.js';
import { EeRbacError } from './service.js';
import {
  ADMINISTRATOR_ROLE_SLUG,
  EE_RBAC_TABLES,
  isAdministratorRole,
  type EePrincipalRole,
} from './types.js';

const USER_COLLECTION_PATH = /^\/users\/?$/;
const USER_ITEM_PATH = /^\/users\/[^/]+\/?$/;

/**
 * Enterprise-only field the dashboard user forms contribute through the shared
 * role-provider SPI. The shared controller ignores unknown body fields, so the
 * role can ride along with the profile write instead of costing a second
 * request.
 */
export const EE_ROLE_ID_FIELD = 'eeRoleId';

const isSkipAuthRequest = (req: Request): boolean =>
  (req as any).authVia === 'skip-auth';

const isSystemBearerKeyRequest = (req: Request): boolean => {
  if ((req as any).authVia !== 'bearer') {
    return false;
  }
  const key = (req as any).bearerKey as BearerKey | undefined;
  // A bearer request whose key record is missing cannot be classified, so it is
  // never promoted to an operator.
  return key !== undefined && key.kind !== 'user';
};

const readBody = (req: Request): Record<string, unknown> | null => {
  const body = (req as any).body;
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
};

const decodePathSegment = (value: string): string | null => {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
};

const respondError = (res: Response, status: number, code: string, message: string): void => {
  res.status(status).json({ success: false, code, message });
};

interface RoleAssignmentFailure {
  status: number;
  code: string;
  message: string;
}

interface RoleAssignmentOutcome {
  failure: RoleAssignmentFailure | null;
  /** `isAdmin` the assigned role derives, or null when nothing was assigned. */
  isAdmin: boolean | null;
}

const buildAuditContext = (req: Request) => {
  const actorUserId = (req as any).user?.id as string | undefined;
  return {
    ...(actorUserId ? { actorUserId } : {}),
    recordAudit: async (event: {
      action: string;
      targetId: string;
      changedFields: string[];
      detail?: Record<string, unknown>;
    }): Promise<void> => {
      await recordAuditEvent(req, {
        action: event.action,
        targetType: 'system_config',
        targetId: event.targetId,
        outcome: 'success',
        changedFields: event.changedFields,
        ...(event.detail ? { detail: event.detail } : {}),
      });
    },
  };
};

const applyRoleAssignment = async (
  req: Request,
  res: Response,
  runtime: EeRbacRuntime,
  target: { username: string; roleId: unknown },
): Promise<RoleAssignmentOutcome> => {
  // A handler that already refused wrote nothing, so there is nothing to assign.
  if (res.statusCode >= 400) {
    return { failure: null, isAdmin: null };
  }

  const executor = getAppDataSource();
  const userId = await runtime.repository.findUserIdByUsername(target.username, executor.manager);
  if (!userId) {
    logger.error('[ee-rbac] Role assignment could not resolve the target user; failing closed', {
      username: target.username,
    });
    return {
      failure: { status: 500, code: 'assignment-failed', message: 'Role assignment failed' },
      isAdmin: null,
    };
  }

  try {
    const assignment = await runtime.service.assignRole(
      userId,
      target.roleId,
      buildAuditContext(req),
    );
    return {
      failure: null,
      isAdmin: isAdministratorRole({
        slug: assignment.roleSlug ?? '',
        isBuiltin: assignment.roleIsBuiltin,
      }),
    };
  } catch (error) {
    if (error instanceof EeRbacError) {
      return {
        failure: { status: error.status, code: error.code, message: error.message },
        isAdmin: null,
      };
    }
    logger.error('[ee-rbac] Role assignment through the user route failed; failing closed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return {
      failure: { status: 500, code: 'assignment-failed', message: 'Role assignment failed' },
      isAdmin: null,
    };
  }
};

/**
 * The shared handler builds its response before the role is applied, so its
 * `isAdmin` still reports the pre-assignment value while the column the
 * assignment just wrote says otherwise. Rewriting the field keeps the answer
 * consistent with the committed state.
 */
const applyDerivedIsAdmin = (payload: unknown, isAdmin: boolean): void => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return;
  }
  const data = (payload as Record<string, unknown>).data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return;
  }
  const record = data as Record<string, unknown>;
  if (!('isAdmin' in record)) {
    return;
  }
  record.isAdmin = isAdmin;
};

/**
 * Applies the submitted role inside the request transaction, after the shared
 * handler has written the user and before the response commits. A failure
 * answers instead of the handler's response, so the 4xx status rolls the whole
 * request back and a user can never be created without its role. `res.end` is
 * guarded as well as `res.json`/`res.send`, because a handler that ends the
 * response directly would otherwise commit with the role silently dropped.
 */
const installRoleAssignment = (
  req: Request,
  res: Response,
  runtime: EeRbacRuntime,
  target: { username: string; roleId: unknown },
): void => {
  let settled = false;

  const guard =
    <T extends (...args: never[]) => unknown>(original: T): T =>
    ((...args: Parameters<T>) => {
      if (settled) {
        return original(...args);
      }
      settled = true;
      void applyRoleAssignment(req, res, runtime, target)
        .then(
          (outcome) => {
            if (outcome.failure) {
              respondError(res, outcome.failure.status, outcome.failure.code, outcome.failure.message);
              return;
            }
            if (outcome.isAdmin !== null) {
              applyDerivedIsAdmin(args[0], outcome.isAdmin);
            }
            original(...args);
          },
          (error: unknown) => {
            logger.error('[ee-rbac] Role assignment interceptor failed; failing closed', {
              errorName: error instanceof Error ? error.name : 'UnknownError',
            });
            respondError(res, 500, 'assignment-failed', 'Role assignment failed');
          },
        )
        .catch((error: unknown) => {
          // A deferred response that throws must not become an unhandled
          // rejection: the process-level handler counts those towards exit.
          logger.error('[ee-rbac] Deferred role-assignment response failed', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
        });
      return res;
    }) as T;

  res.json = guard(res.json.bind(res)) as Response['json'];
  res.send = guard(res.send.bind(res)) as Response['send'];
  res.end = guard(res.end.bind(res)) as Response['end'];
};

/**
 * Takes the state-row lock every Enterprise RBAC mutation serializes on.
 *
 * Management requests must acquire it before the shared handler writes the user:
 * the shared user service takes `pg_advisory_xact_lock(1527, 0)` inside the same
 * request transaction, so a request that reached the state row only after that
 * lock would invert the order the disable/delete guard already establishes and
 * could deadlock against a concurrent administrator reduction.
 */
const lockRbacStateRow = async (executor: ReturnType<typeof getAppDataSource>): Promise<void> => {
  await executor.query(`SELECT id FROM ${EE_RBAC_TABLES.state} WHERE id = 1 FOR UPDATE`);
};

/**
 * Re-reads the caller's authority inside the state-row lock.
 *
 * The shared update re-reads the actor inside its own advisory lock and refuses
 * with 409 when the role changed, but only for a credential-eligible actor, and a
 * role-only update never reaches it at all. The state row serializes every role
 * mutation and every administrator reduction, so a read taken after locking it
 * cannot miss a change that already committed. Synthetic operators keep the
 * authority the middleware promoted them to.
 */
const revalidateCaller = async (
  req: Request,
  res: Response,
  runtime: EeRbacRuntime,
  executor: ReturnType<typeof getAppDataSource>,
): Promise<boolean> => {
  if (isSkipAuthRequest(req) || isSystemBearerKeyRequest(req)) {
    return true;
  }

  const actor = (req as any).user as IUser | undefined;
  let actorId: string | null;
  let role: EePrincipalRole | null = null;
  let account: { id: string; username: string; disabled: boolean } | null = null;
  try {
    actorId =
      actor?.id ??
      (await runtime.repository.findUserIdByUsername(actor?.username ?? '', executor.manager));
    if (actorId) {
      role = await runtime.repository.resolvePrincipalRole({ userId: actorId }, executor.manager);
      account = await runtime.repository.getUserById(actorId, executor.manager);
    }
  } catch (error) {
    logger.error('[ee-rbac] Role write could not re-validate the caller; failing closed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    respondError(res, 403, 'authorization-unavailable', 'Forbidden');
    return false;
  }

  // An actor whose row is gone is refused with what the shared update answers.
  if (
    !actorId ||
    !role ||
    !isAdministratorRole({ slug: role.roleSlug ?? '', isBuiltin: role.isBuiltin }) ||
    !account ||
    account.disabled
  ) {
    respondError(res, 409, 'administrator-access-changed', 'Administrator access changed');
    return false;
  }

  return true;
};

/**
 * Applies an update whose only field was the enterprise role.
 *
 * The shared controller refuses a payload with nothing left to update, so the
 * enterprise layer applies the assignment itself and answers with the derived
 * `isAdmin`. The state-row lock is already held by the caller, so this keeps
 * the same order as the deferred assignment.
 */
const applyRoleOnlyUpdate = async (
  req: Request,
  res: Response,
  runtime: EeRbacRuntime,
  executor: ReturnType<typeof getAppDataSource>,
  target: { username: string; roleId: unknown },
): Promise<void> => {
  let userId: string | null;
  try {
    userId = await runtime.repository.findUserIdByUsername(target.username, executor.manager);
  } catch (error) {
    logger.error('[ee-rbac] Role-only update could not resolve the target user; failing closed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    respondError(res, 403, 'authorization-unavailable', 'Forbidden');
    return;
  }

  if (!userId) {
    respondError(res, 404, 'user-not-found', 'User not found');
    return;
  }

  try {
    const assignment = await runtime.service.assignRole(
      userId,
      target.roleId,
      buildAuditContext(req),
    );
    res.json({
      success: true,
      data: {
        username: target.username,
        isAdmin: isAdministratorRole({
          slug: assignment.roleSlug ?? '',
          isBuiltin: assignment.roleIsBuiltin,
        }),
      },
      message: 'User updated successfully',
    });
  } catch (error) {
    if (error instanceof EeRbacError) {
      respondError(res, error.status, error.code, error.message);
      return;
    }
    logger.error('[ee-rbac] Role-only update failed; failing closed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    respondError(res, 500, 'assignment-failed', 'Role assignment failed');
  }
};

export interface RbacPrincipalMiddlewareOptions {
  getRuntime: () => EeRbacRuntime | null;
}

/**
 * Single per-request entry point for the Enterprise RBAC model.
 *
 * It resolves the caller's role from the database on every request (no
 * cross-request snapshot, so a revocation takes effect immediately), derives
 * `isAdmin` from that role instead of trusting the stored column, seeds the
 * per-request authorization memo for synchronous PEPs, and enforces the two
 * management-plane invariants the shared routes cannot express on their own:
 * `isAdmin` is read-only, and the last enabled Administrator can never be
 * disabled or deleted.
 *
 * Synthetic identities keep their stored `isAdmin`. A system bearer key is an
 * operator authority rather than an account, so it is resolved through the
 * protected built-in Administrator role; a `skip-auth` guest has no
 * authentication at all, so it is seeded as an Administrator principal without
 * consulting the role tables.
 *
 * The model activates at startup and cannot be turned off, so a state row that
 * still says `activated = false` is an invalid state rather than a mode to
 * serve in: falling through here would hand every management action back to the
 * Community evaluator, so the request is refused instead.
 */
export const createRbacPrincipalMiddleware = (
  options: RbacPrincipalMiddlewareOptions,
) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const runtime = options.getRuntime();
    if (!runtime) {
      next();
      return;
    }

    const user = (req as any).user as IUser | undefined;
    if (!user?.username) {
      next();
      return;
    }

    let role: EePrincipalRole | null;
    try {
      role = await runtime.repository.resolvePrincipalRole({
        ...(user.id ? { userId: user.id } : {}),
        username: user.username,
      });
    } catch (error) {
      // Fail closed: an unreadable authorization state must never fall back to
      // the stored isAdmin column.
      logger.error('[ee-rbac] Failed to resolve principal role; failing closed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      respondError(res, 403, 'authorization-unavailable', 'Forbidden');
      return;
    }

    if (!role) {
      respondError(res, 403, 'authorization-unavailable', 'Forbidden');
      return;
    }

    const skipAuth = isSkipAuthRequest(req);
    const systemKey = isSystemBearerKeyRequest(req);
    const syntheticOperator = skipAuth || systemKey;

    let principalRole: EePrincipalRole;
    if (skipAuth) {
      // Preserved historical behaviour: the synthetic `guest` identity has no
      // authentication at all, so it keeps full management capability and is
      // not resolved against the role tables.
      principalRole = {
        ...role,
        roleId: null,
        roleSlug: ADMINISTRATOR_ROLE_SLUG,
        roleName: null,
        isBuiltin: true,
        permissions: [],
      };
    } else if (systemKey) {
      // A system key is an operator authority rather than an account, so it is
      // resolved through the protected built-in Administrator role instead of
      // through its owner's stored role. That keeps the authority it holds a
      // real, auditable row rather than a synthesized claim with no role id.
      try {
        const administrator = await runtime.repository.getRoleBySlug(ADMINISTRATOR_ROLE_SLUG);
        if (!administrator || !isAdministratorRole(administrator)) {
          logger.error(
            '[ee-rbac] System key could not resolve the protected Administrator role; failing closed',
          );
          respondError(res, 403, 'authorization-unavailable', 'Forbidden');
          return;
        }
        principalRole = {
          activated: role.activated,
          roleId: administrator.id,
          roleSlug: administrator.slug,
          roleName: administrator.name,
          isBuiltin: administrator.isBuiltin,
          permissions: administrator.permissions,
        };
      } catch (error) {
        logger.error('[ee-rbac] System key role resolution failed; failing closed', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        respondError(res, 403, 'authorization-unavailable', 'Forbidden');
        return;
      }
    } else {
      principalRole = role;
    }

    seedRbacMemo(principalRole);

    if (!role.activated) {
      // Startup activates the model and nothing can turn it off, so this is an
      // invalid state. Continuing would let the Community evaluator decide
      // management actions the role never granted.
      logger.error(
        '[ee-rbac] State row reports an unactivated model while the runtime is wired; failing closed',
      );
      respondError(res, 403, 'authorization-unavailable', 'Forbidden');
      return;
    }

    if (!syntheticOperator) {
      const derivedIsAdmin = isAdministratorRole({
        slug: role.roleSlug ?? '',
        isBuiltin: role.isBuiltin,
      });
      if (Boolean(user.isAdmin) !== derivedIsAdmin) {
        const updated: IUser = { ...user, isAdmin: derivedIsAdmin };
        (req as any).user = updated;
        UserContextService.getInstance().setCurrentUser(updated);
      }
    }

    if (await enforceManagementInvariants(req, res, runtime, principalRole)) {
      next();
    }
  };
};

const enforceManagementInvariants = async (
  req: Request,
  res: Response,
  runtime: EeRbacRuntime,
  callerRole: EePrincipalRole,
): Promise<boolean> => {
  const path = req.path;
  const method = req.method.toUpperCase();
  const body = readBody(req);

  const isUserCollection = USER_COLLECTION_PATH.test(path);
  const isUserItem = USER_ITEM_PATH.test(path);
  const writesRoleField = body !== null && EE_ROLE_ID_FIELD in body;
  const isRoleWriteRoute =
    (method === 'POST' && isUserCollection) || (method === 'PUT' && isUserItem);

  if (writesRoleField && !isRoleWriteRoute) {
    // Silently dropping the field would leave the caller believing a role was
    // assigned, so a route that cannot honour it refuses instead.
    respondError(res, 400, 'unknown-field', `Unsupported field '${EE_ROLE_ID_FIELD}'`);
    return false;
  }

  if (!isUserCollection && !isUserItem) {
    return true;
  }

  const writesRole = writesRoleField && isRoleWriteRoute;
  const reducesAdministrators =
    (method === 'DELETE' && isUserItem) ||
    (method === 'PUT' && isUserItem && body?.disabled === true);
  // A non-boolean `isAdmin` is left to the shared controller's own validation.
  const submittedIsAdmin = typeof body?.isAdmin === 'boolean' ? body.isAdmin : null;
  const writesIsAdmin =
    ((method === 'POST' && isUserCollection) || (method === 'PUT' && isUserItem)) &&
    submittedIsAdmin !== null;

  if (writesIsAdmin || writesRole || reducesAdministrators) {
    if (!isAdministratorRole({ slug: callerRole.roleSlug ?? '', isBuiltin: callerRole.isBuiltin })) {
      // The route gate already requires the protected `user.manage` action, so a
      // non-Administrator never reaches this point. Answer defensively.
      respondError(res, 403, 'forbidden', 'Forbidden');
      return false;
    }
  }

  const username = decodePathSegment(path.split('/')[2] ?? '');
  if (username === null) {
    // Express 4 does not await a middleware's promise, so a `URIError` thrown
    // here never reaches its error handler: the request is never answered and
    // the rejection is counted by the process-level handler, which exits after
    // five within a minute. Any authenticated caller could reach this, because
    // the middleware is registered ahead of the `user.manage` route gate.
    respondError(res, 400, 'invalid-username', 'Malformed username encoding');
    return false;
  }

  if (writesRole) {
    if (submittedIsAdmin !== null) {
      // The two fields describe the same fact from different directions; honouring
      // both would let a payload disagree with the role it assigns.
      respondError(
        res,
        400,
        'is-admin-read-only',
        `isAdmin is derived from the assigned role; submit '${EE_ROLE_ID_FIELD}' alone`,
      );
      return false;
    }

    const roleTargetUsername =
      method === 'POST'
        ? typeof body?.username === 'string' && body.username.length > 0
          ? body.username
          : null
        : username;
    if (roleTargetUsername === null) {
      respondError(res, 400, 'invalid-body', 'A username is required to assign a role');
      return false;
    }

    // The assignment has to join the request transaction opened by the
    // replica-configuration middleware, so a failure rolls the handler's user
    // write back with it. Without one, `assignRole` would commit on a dedicated
    // connection and a refused role would leave a created user without a role.
    if (!isInDatabaseTransaction()) {
      logger.error(
        '[ee-rbac] Role assignment requires the request transaction; failing closed',
      );
      respondError(res, 403, 'authorization-unavailable', 'Forbidden');
      return false;
    }

    // The state row has to be locked before the shared handler writes the user,
    // not inside the deferred assignment: the shared user service takes its own
    // advisory lock first, so a role write that waited for the state row would
    // invert the order the disable/delete guard establishes and could deadlock
    // against a concurrent administrator reduction. Resolving the executor can
    // throw on an aborted transaction, so it stays inside the guarded block.
    let executor: ReturnType<typeof getAppDataSource>;
    try {
      executor = getAppDataSource();
      await lockRbacStateRow(executor);
    } catch (error) {
      logger.error('[ee-rbac] Role assignment could not lock the state row; failing closed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      respondError(res, 403, 'authorization-unavailable', 'Forbidden');
      return false;
    }

    // Every role-write shape re-reads the caller here: a role-only update never
    // reaches the shared update, a deferred update carrying a profile field has
    // not reached it yet, and creating a user has no shared actor re-read at all.
    if (!(await revalidateCaller(req, res, runtime, executor))) {
      return false;
    }

    const roleId = body?.[EE_ROLE_ID_FIELD];
    delete (req as any).body[EE_ROLE_ID_FIELD];

    // The role is the whole request here: the shared controller refuses a
    // payload with nothing left to update, and the deferred assignment would
    // then skip a refused response. The enterprise layer answers instead.
    if (method === 'PUT' && isUserItem && body !== null && Object.keys(body).length === 0) {
      await applyRoleOnlyUpdate(req, res, runtime, executor, {
        username: roleTargetUsername,
        roleId,
      });
      return false;
    }

    installRoleAssignment(req, res, runtime, { username: roleTargetUsername, roleId });
  }

  if (writesIsAdmin) {
    // `users.isAdmin` is derived from the assigned role, so a payload that
    // matches the derived value is a no-op and must not be refused: the shared
    // dashboard forms always submit the field, even for an email-only edit.
    // Only a payload that would move the column away from the derived value is
    // refused. A user being created has no role yet, so it derives to false.
    let derivedIsAdmin: boolean;
    try {
      const targetRole =
        method === 'POST'
          ? null
          : await runtime.repository.resolvePrincipalRole({ username }, getAppDataSource());
      derivedIsAdmin = isAdministratorRole({
        slug: targetRole?.roleSlug ?? '',
        isBuiltin: targetRole?.isBuiltin ?? false,
      });
    } catch (error) {
      logger.error('[ee-rbac] isAdmin derivation failed; failing closed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      respondError(res, 403, 'authorization-unavailable', 'Forbidden');
      return false;
    }

    if (submittedIsAdmin !== derivedIsAdmin) {
      respondError(
        res,
        400,
        'is-admin-read-only',
        'isAdmin is derived from the assigned role; assign the Administrator role instead',
      );
      return false;
    }

    // The payload already matches, so the field is a no-op. Drop it so the
    // shared handler never writes the column: a role change committed between
    // the read above and the handler's write could otherwise leave the column
    // disagreeing with the role.
    delete (req as any).body.isAdmin;
  }

  if (!reducesAdministrators) {
    return true;
  }

  // The shared user routes run inside the request transaction opened by the
  // replica-configuration middleware. Joining it keeps the state-row lock held
  // until the handler's own writes commit, so the count and the mutation are
  // atomic. A dedicated connection would release the lock before the delete
  // lands, letting two concurrent reductions both observe a surviving
  // Administrator.
  if (!isInDatabaseTransaction()) {
    logger.error(
      '[ee-rbac] Last-administrator guard requires the request transaction; failing closed',
    );
    respondError(res, 403, 'authorization-unavailable', 'Forbidden');
    return false;
  }

  try {
    const executor = getAppDataSource();
    await lockRbacStateRow(executor);

    const userId = await runtime.repository.findUserIdByUsername(username, executor.manager);
    if (!userId) {
      // Let the shared handler answer its own not-found response.
      return true;
    }

    await runtime.service.assertNotLastAdministrator(userId, executor.manager);
    return true;
  } catch (error) {
    if (error instanceof EeRbacError) {
      respondError(res, error.status, error.code, error.message);
      return false;
    }
    logger.error('[ee-rbac] Last-administrator guard failed; failing closed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    respondError(res, 403, 'authorization-unavailable', 'Forbidden');
    return false;
  }
};
