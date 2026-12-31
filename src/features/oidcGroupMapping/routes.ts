import express, { type Request, type Response, type Router } from 'express';
import { requireManagementPermission } from '../../middlewares/managementPermission.js';
import { recordAuditEvent } from '../../services/auditService.js';
import { logger } from '../../utils/logger.js';
import type { EeOidcGroupMappingRuntime } from './index.js';
import { EeOidcGroupMappingError } from './service.js';

const ALLOWED_CONFIG_FIELDS = new Set([
  'enabled',
  'providerId',
  'trustedIssuer',
  'expectedTenantId',
  'groupClaimName',
]);

const ALLOWED_MAPPING_CREATE_FIELDS = new Set([
  'providerId',
  'trustedIssuer',
  'expectedTenantId',
  'externalGroupId',
  'externalGroupLabel',
  'localUserGroupId',
  'enabled',
]);

const ALLOWED_MAPPING_UPDATE_FIELDS = new Set([
  'externalGroupLabel',
  'localUserGroupId',
  'enabled',
]);

export interface OidcGroupMappingRouterOptions {
  getRuntime: () => EeOidcGroupMappingRuntime | null;
  recordAudit?: typeof recordAuditEvent;
}

const rejectUnknownFields = (body: unknown, allowed: ReadonlySet<string>): Record<string, unknown> => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new EeOidcGroupMappingError(400, 'invalid-body', 'Request body must be a JSON object');
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new EeOidcGroupMappingError(400, 'unknown-field', `Unsupported field '${key}'`);
    }
  }
  return record;
};

export const createOidcGroupMappingRouter = (options: OidcGroupMappingRouterOptions): Router => {
  const router = express.Router();
  const audit = options.recordAudit ?? recordAuditEvent;

  const requireRuntime = (): EeOidcGroupMappingRuntime => {
    const runtime = options.getRuntime();
    if (!runtime) {
      throw new EeOidcGroupMappingError(
        503,
        'unavailable',
        'Enterprise OIDC Group Mapping requires PostgreSQL database mode',
      );
    }
    return runtime;
  };

  const auditContext = (req: Request) => {
    const actorUserId = (req as Request & { user?: { id?: string } }).user?.id;
    return {
      ...(actorUserId ? { actorUserId } : {}),
      recordAudit: async (event: {
        action: string;
        targetId: string;
        changedFields?: string[];
        detail?: Record<string, unknown>;
      }) => {
        await audit(req, {
          action: event.action,
          targetType: 'user_group',
          targetId: event.targetId,
          outcome: 'success',
          ...(event.changedFields ? { changedFields: event.changedFields } : {}),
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
        if (error instanceof EeOidcGroupMappingError) {
          res.status(error.status).json({
            success: false,
            code: error.code,
            message: error.message,
          });
          return;
        }
        logger.error('[ee-oidc-group-mapping] Request failed', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        res.status(500).json({
          success: false,
          code: 'internal-error',
          message: 'Internal error',
        });
      }
    };

  router.get(
    '/config',
    requireManagementPermission('user.read'),
    handle(async (_req, res) => {
      const config = await requireRuntime().service.getConfig();
      res.json({ success: true, data: config });
    }),
  );

  router.put(
    '/config',
    requireManagementPermission('user.manage'),
    handle(async (req, res) => {
      const body = rejectUnknownFields(req.body, ALLOWED_CONFIG_FIELDS);
      const updated = await requireRuntime().service.updateConfig(body, auditContext(req));
      res.json({ success: true, data: updated });
    }),
  );

  router.get(
    '/mappings',
    requireManagementPermission('user.read'),
    handle(async (_req, res) => {
      const mappings = await requireRuntime().service.listMappings();
      res.json({ success: true, data: mappings });
    }),
  );

  router.post(
    '/mappings',
    requireManagementPermission('user.manage'),
    handle(async (req, res) => {
      const body = rejectUnknownFields(req.body, ALLOWED_MAPPING_CREATE_FIELDS);
      const created = await requireRuntime().service.createMapping(
        body as unknown as Parameters<EeOidcGroupMappingRuntime['service']['createMapping']>[0],
        auditContext(req),
      );
      res.status(201).json({ success: true, data: created });
    }),
  );

  router.put(
    '/mappings/:id',
    requireManagementPermission('user.manage'),
    handle(async (req, res) => {
      const body = rejectUnknownFields(req.body, ALLOWED_MAPPING_UPDATE_FIELDS);
      const updated = await requireRuntime().service.updateMapping(
        req.params.id,
        body as unknown as Parameters<EeOidcGroupMappingRuntime['service']['updateMapping']>[1],
        auditContext(req),
      );
      res.json({ success: true, data: updated });
    }),
  );

  router.delete(
    '/mappings/:id',
    requireManagementPermission('user.manage'),
    handle(async (req, res) => {
      await requireRuntime().service.deleteMapping(req.params.id, auditContext(req));
      res.json({ success: true });
    }),
  );

  router.post(
    '/grants/clear',
    requireManagementPermission('user.manage'),
    handle(async (req, res) => {
      const result = await requireRuntime().service.clearManagedMemberships(auditContext(req));
      res.json({ success: true, data: result });
    }),
  );

  router.get(
    '/diagnostics',
    requireManagementPermission('user.read'),
    handle(async (req, res) => {
      const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      const diagnostics = await requireRuntime().service.listDiagnostics(
        Number.isFinite(limit) ? limit : undefined,
      );
      res.json({ success: true, data: diagnostics });
    }),
  );

  return router;
};
