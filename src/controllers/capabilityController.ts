import type { Request, Response } from 'express';
import {
  authorizationEngine,
  resolveAuthorizationSubject,
} from '../services/authorization/index.js';
import {
  MANAGEMENT_ACTIONS,
  RESOURCE_SCOPED_ACTIONS,
  type CapabilityState,
} from '../services/authorization/catalog.js';
import { logger } from '../utils/logger.js';

/**
 * Reports which management actions the caller may perform, so the dashboard can
 * hide menus and controls it could never use. This is presentation only: every
 * management route still enforces its own gate.
 */
export const getCapabilities = async (req: Request, res: Response): Promise<void> => {
  const subject = resolveAuthorizationSubject({ principal: (req as any).user ?? null });
  const actions: Record<string, CapabilityState> = {};

  for (const action of MANAGEMENT_ACTIONS) {
    let allowed: boolean;
    try {
      allowed = (
        await authorizationEngine.evaluate({
          subject,
          action,
          resource: { type: 'system' },
          context: { routeKind: 'dashboard_api' },
        })
      ).allowed;
    } catch (error) {
      logger.error(`Capability evaluation failed for ${action}:`, error);
      allowed = false;
    }

    actions[action] = allowed
      ? 'allow'
      : RESOURCE_SCOPED_ACTIONS.has(action) && subject.principal
        ? 'scoped'
        : 'deny';
  }

  res.json({ success: true, data: { actions } });
};
