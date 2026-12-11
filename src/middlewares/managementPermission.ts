import type { NextFunction, Request, Response } from 'express';
import {
  authorizationEngine,
  resolveAuthorizationSubject,
} from '../services/authorization/index.js';
import { MANAGEMENT_ACTIONS, RESOURCE_SCOPED_ACTIONS } from '../services/authorization/catalog.js';
import type {
  AuthMethod,
  AuthorizationAction,
  AuthorizationDecision,
  AuthorizationResource,
  AuthorizationRouteKind,
  VerifiedActor,
} from '../services/authorization/types.js';
import { logger } from '../utils/logger.js';

/**
 * Origin of a management request built server-side by another management
 * surface (the admin MCP endpoint, ADR 0007). Kept off the request object so
 * nothing a client sends can claim it.
 */
export interface ManagementRequestOrigin {
  routeKind: Extract<AuthorizationRouteKind, 'mcp_admin'>;
  authMethod: AuthMethod;
  actor?: VerifiedActor;
}

const managementRequestOrigins = new WeakMap<object, ManagementRequestOrigin>();

export const setManagementRequestOrigin = (req: Request, origin: ManagementRequestOrigin): void => {
  managementRequestOrigins.set(req, origin);
};

export const getManagementRequestOrigin = (req: Request): ManagementRequestOrigin | undefined =>
  managementRequestOrigins.get(req);

/**
 * The single decision path for management actions: the REST gate below and
 * the admin MCP tool listing both call it.
 */
export const evaluateManagementDecision = async (
  req: Request,
  action: AuthorizationAction,
  resource?: Partial<AuthorizationResource>,
): Promise<AuthorizationDecision> => {
  const origin = getManagementRequestOrigin(req);
  if (origin && !MANAGEMENT_ACTIONS.includes(action)) {
    // A data-plane action is never evaluated on a management surface.
    return {
      allowed: false,
      effect: 'deny',
      reason: 'data-plane-action-on-management-route',
      mode: 'legacy',
    };
  }
  return authorizationEngine.evaluate({
    // Pass the request principal explicitly so an ambient user context can
    // never stand in for an unauthenticated request.
    subject: resolveAuthorizationSubject({
      principal: (req as any).user ?? null,
      ...(origin ? { authMethod: origin.authMethod } : {}),
      ...(origin?.actor ? { actor: origin.actor } : {}),
    }),
    action,
    resource: { type: 'system', ...(resource ?? {}) },
    context: { routeKind: origin?.routeKind ?? 'dashboard_api' },
  });
};

export const evaluateManagementPermission = async (
  req: Request,
  action: AuthorizationAction,
  resource?: Partial<AuthorizationResource>,
): Promise<boolean> => (await evaluateManagementDecision(req, action, resource)).allowed;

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
      if (!(await evaluateManagementPermission(req, action, resource))) {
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
