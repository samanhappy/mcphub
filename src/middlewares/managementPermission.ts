import type { NextFunction, Request, Response } from 'express';
import {
  authorizationEngine,
  resolveAuthorizationSubject,
} from '../services/authorization/index.js';
import { RESOURCE_SCOPED_ACTIONS } from '../services/authorization/catalog.js';
import type {
  AuthorizationAction,
  AuthorizationResource,
} from '../services/authorization/types.js';
import { logger } from '../utils/logger.js';

export interface ManagementPermissionOptions {
  /**
   * Resolves the resource the operation acts on. Required for every
   * resource-scoped action: without it the gate cannot tell an owner from a
   * stranger, and some legacy ownership rules would read a missing owner as the
   * built-in `admin` account.
   */
  resolveResource?: (
    req: Request,
  ) => Partial<AuthorizationResource> | undefined | Promise<Partial<AuthorizationResource> | undefined>;
}

/**
 * Explicit management-plane gate. Every management route declares the fixed
 * action it performs; the shared authorization engine decides. Menu visibility
 * is presentation only and never substitutes for this check.
 */
export const requireManagementPermission = (
  action: AuthorizationAction,
  options?: ManagementPermissionOptions,
) => {
  if (RESOURCE_SCOPED_ACTIONS.has(action) && !options?.resolveResource) {
    // Fail at assembly time: a route that forgets the resolver would otherwise
    // depend on the evaluator's treatment of a missing owner.
    throw new Error(`Management action '${action}' requires a resource resolver`);
  }

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const resource = options?.resolveResource ? await options.resolveResource(req) : undefined;
      if (options?.resolveResource && !resource) {
        // A configured resolver that finds nothing means the target does not
        // exist. Answering 404 keeps the gate indistinguishable from the
        // handlers' own not-found responses.
        res.status(404).json({ success: false, message: 'Not found' });
        return;
      }
      const decision = await authorizationEngine.evaluate({
        // Pass the request principal explicitly so an ambient user context can
        // never stand in for an unauthenticated request.
        subject: resolveAuthorizationSubject({ principal: (req as any).user ?? null }),
        action,
        resource: { type: 'system', ...(resource ?? {}) },
        context: { routeKind: 'dashboard_api' },
      });

      if (!decision.allowed) {
        res.status(403).json({ success: false, message: 'Forbidden' });
        return;
      }

      next();
    } catch (error) {
      // Fail closed: an unavailable or invalid authorization state must never
      // fall back to allowing the operation.
      logger.error(`Management permission check failed for ${action}:`, error);
      res.status(403).json({ success: false, message: 'Forbidden' });
    }
  };
};
