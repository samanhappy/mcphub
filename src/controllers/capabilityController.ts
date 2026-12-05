import type { Request, Response } from 'express';
import {
  authorizationEngine,
  resolveAuthorizationSubject,
} from '../services/authorization/index.js';
import { MANAGEMENT_ACTIONS, type CapabilityState } from '../services/authorization/catalog.js';
import type { AuthorizationDecision } from '../services/authorization/types.js';
import { logger } from '../utils/logger.js';

const toCapabilityState = (
  decision: AuthorizationDecision | undefined,
  hasPrincipal: boolean,
): CapabilityState => {
  if (!decision) {
    return 'deny';
  }
  if (decision.allowed) {
    return 'allow';
  }
  // Only an ownership-scoped deny may be presented as "you may act on resources
  // you own"; every other deny, including a fail-closed one, stays denied.
  return decision.scoped === true && hasPrincipal ? 'scoped' : 'deny';
};

/**
 * Reports which management actions the caller may perform, so the dashboard can
 * hide menus and controls it could never use. This is presentation only: every
 * management route still enforces its own gate.
 */
export const getCapabilities = async (req: Request, res: Response): Promise<void> => {
  try {
    const subject = resolveAuthorizationSubject({ principal: (req as any).user ?? null });
    const hasPrincipal = Boolean(subject.principal);
    const requests = MANAGEMENT_ACTIONS.map((action) => ({
      subject,
      action,
      resource: { type: 'system' as const },
      context: { routeKind: 'dashboard_api' as const },
    }));

    let decisions: AuthorizationDecision[];
    try {
      decisions = await authorizationEngine.evaluateBatch(requests);
    } catch (error) {
      logger.error('Capability evaluation failed:', error);
      decisions = [];
    }

    const actions: Record<string, CapabilityState> = {};
    MANAGEMENT_ACTIONS.forEach((action, index) => {
      actions[action] = toCapabilityState(decisions[index], hasPrincipal);
    });

    res.json({ success: true, data: { actions } });
  } catch (error) {
    // Express does not catch a rejected async handler, so answer explicitly
    // rather than leaving the request hanging.
    logger.error('Capability report failed:', error);
    res.status(403).json({ success: false, message: 'Forbidden' });
  }
};
