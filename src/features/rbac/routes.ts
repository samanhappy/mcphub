import express, { type Request, type Response, type Router } from 'express';
import { requireManagementPermission } from '../../middlewares/managementPermission.js';
import { recordAuditEvent } from '../../services/auditService.js';
import { logger } from '../../utils/logger.js';
import type { EeRbacRuntime } from './index.js';
import { EeRbacError } from './service.js';
import {
  DELEGATABLE_ACTIONS,
  PERMISSION_DEPENDENCIES,
  PERMISSION_MODULES,
} from './types.js';

const ALLOWED_ROLE_CREATE_FIELDS = new Set(['slug', 'name', 'description', 'permissions']);
const ALLOWED_ROLE_UPDATE_FIELDS = new Set(['name', 'description', 'permissions']);
const ALLOWED_ASSIGNMENT_FIELDS = new Set(['roleId']);

export interface RbacRouterOptions {
  getRuntime: () => EeRbacRuntime | null;
  recordAudit?: typeof recordAuditEvent;
}

const rejectUnknownFields = (body: unknown, allowed: ReadonlySet<string>): void => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new EeRbacError(400, 'invalid-body', 'Request body must be a JSON object');
  }
  for (const key of Object.keys(body as Record<string, unknown>)) {
    if (!allowed.has(key)) {
      throw new EeRbacError(400, 'unknown-field', `Unsupported field '${key}'`);
    }
  }
};

export const createRbacRouter = (options: RbacRouterOptions): Router => {
  const router = express.Router();
  const audit = options.recordAudit ?? recordAuditEvent;

  const requireRuntime = (): EeRbacRuntime => {
    const runtime = options.getRuntime();
    if (!runtime) {
      throw new EeRbacError(
        503,
        'unavailable',
        'Enterprise RBAC storage is not available on this deployment',
      );
    }
    return runtime;
  };

  const auditContext = (req: Request) => {
    const actorUserId = (req as any).user?.id as string | undefined;
    return {
      ...(actorUserId ? { actorUserId } : {}),
      recordAudit: async (event: {
        action: string;
        targetId: string;
        changedFields: string[];
        detail?: Record<string, unknown>;
      }) => {
        await audit(req, {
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

  const handle =
    (work: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        await work(req, res);
      } catch (error) {
        if (error instanceof EeRbacError) {
          res.status(error.status).json({ success: false, code: error.code, message: error.message });
          return;
        }
        logger.error('[ee-rbac] Request failed', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        res.status(500).json({ success: false, code: 'internal-error', message: 'Internal error' });
      }
    };

  router.get('/catalog', requireManagementPermission('role.read'), (_req, res) => {
    res.json({
      success: true,
      data: {
        actions: DELEGATABLE_ACTIONS,
        modules: PERMISSION_MODULES,
        dependencies: Object.fromEntries(
          [...PERMISSION_DEPENDENCIES.entries()].map(([action, deps]) => [action, [...deps]]),
        ),
      },
    });
  });

  router.get(
    '/status',
    requireManagementPermission('role.read'),
    handle(async (_req, res) => {
      res.json({ success: true, data: await requireRuntime().service.getStatus() });
    }),
  );

  router.get(
    '/preflight',
    requireManagementPermission('role.read'),
    handle(async (_req, res) => {
      res.json({ success: true, data: await requireRuntime().service.runPreflight() });
    }),
  );

  router.get(
    '/roles',
    requireManagementPermission('role.read'),
    handle(async (_req, res) => {
      res.json({ success: true, data: await requireRuntime().service.listRoles() });
    }),
  );

  router.post(
    '/roles',
    requireManagementPermission('role.manage'),
    handle(async (req, res) => {
      rejectUnknownFields(req.body, ALLOWED_ROLE_CREATE_FIELDS);
      const role = await requireRuntime().service.createRole(req.body, auditContext(req));
      res.status(201).json({ success: true, data: role });
    }),
  );

  router.put(
    '/roles/:roleId',
    requireManagementPermission('role.manage'),
    handle(async (req, res) => {
      rejectUnknownFields(req.body, ALLOWED_ROLE_UPDATE_FIELDS);
      const role = await requireRuntime().service.updateRole(
        req.params.roleId,
        req.body,
        auditContext(req),
      );
      res.json({ success: true, data: role });
    }),
  );

  router.delete(
    '/roles/:roleId',
    requireManagementPermission('role.manage'),
    handle(async (req, res) => {
      const result = await requireRuntime().service.deleteRole(req.params.roleId, auditContext(req));
      res.json({ success: true, data: result });
    }),
  );

  router.get(
    '/assignments',
    requireManagementPermission('role.read'),
    handle(async (_req, res) => {
      res.json({ success: true, data: await requireRuntime().service.listAssignments() });
    }),
  );

  router.get(
    '/user-roles',
    requireManagementPermission('role.read'),
    handle(async (_req, res) => {
      // The dashboard role control needs both lists to fill a picker, and the
      // users table needs the assignments; one response keeps either surface to
      // a single request.
      const runtime = requireRuntime();
      const [roles, assignments] = await Promise.all([
        runtime.service.listRoles(),
        runtime.service.listAssignments(),
      ]);
      res.json({ success: true, data: { roles, assignments } });
    }),
  );

  router.put(
    '/assignments/:userId',
    requireManagementPermission('role.manage'),
    handle(async (req, res) => {
      rejectUnknownFields(req.body, ALLOWED_ASSIGNMENT_FIELDS);
      const assignment = await requireRuntime().service.assignRole(
        req.params.userId,
        (req.body as { roleId?: unknown }).roleId,
        auditContext(req),
      );
      res.json({ success: true, data: assignment });
    }),
  );

  return router;
};
