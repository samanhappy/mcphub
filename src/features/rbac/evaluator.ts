import {
  legacyAuthorizationEvaluator,
  type AuthorizationAction,
  type AuthorizationDecision,
  type AuthorizationEvaluator,
  type AuthorizationRequest,
} from '../../services/authorization/index.js';
import { RequestContextService } from '../../services/requestContextService.js';
import { logger } from '../../utils/logger.js';
import type { EeRbacRepository } from './repository.js';
import {
  ALL_TIER_ACTIONS,
  DELEGATED_ACTIONS,
  DELEGATABLE_ACTION_SET,
  EE_RBAC_EVALUATOR_ID,
  EE_RBAC_MEMO_KEY,
  OWNER_SCOPED_ACTIONS,
  effectiveOwnerOf,
  isAdministratorRole,
  type EePrincipalRole,
} from './types.js';

const allowDecision = (reason: string): AuthorizationDecision => ({
  allowed: true,
  effect: 'allow',
  reason,
  mode: 'managed',
  evaluatorId: EE_RBAC_EVALUATOR_ID,
});

const denyDecision = (reason: string, scoped = false): AuthorizationDecision => ({
  allowed: false,
  effect: 'deny',
  reason,
  mode: 'managed',
  evaluatorId: EE_RBAC_EVALUATOR_ID,
  ...(scoped ? { scoped: true } : {}),
});

const readMemo = (request: AuthorizationRequest): EePrincipalRole | undefined => {
  const memo = request.context.memo;
  if (!memo?.has(EE_RBAC_MEMO_KEY)) {
    return undefined;
  }
  const value = memo.get(EE_RBAC_MEMO_KEY) as EePrincipalRole | undefined;
  return value && typeof value === 'object' ? value : undefined;
};

/**
 * Pure decision for a management action against a resolved principal role.
 * Exported so tests can exercise the policy without a database.
 */
export const evaluateRbacRequest = (
  request: AuthorizationRequest,
  role: EePrincipalRole | null,
): AuthorizationDecision => {
  const action = request.action;
  const username = request.subject.principal?.username;

  if (!role) {
    return denyDecision('rbac-role-unavailable');
  }
  if (!username) {
    return denyDecision('principal-missing');
  }
  if (isAdministratorRole({ slug: role.roleSlug ?? '', isBuiltin: role.isBuiltin })) {
    return allowDecision('rbac-administrator');
  }
  if (!DELEGATABLE_ACTION_SET.has(action)) {
    return denyDecision('rbac-protected-action');
  }

  const granted = new Set<AuthorizationAction>(role.permissions);
  if (!granted.has(action)) {
    return denyDecision('rbac-permission-missing');
  }

  if (ALL_TIER_ACTIONS.has(action)) {
    return allowDecision('rbac-all-tier');
  }

  if (OWNER_SCOPED_ACTIONS.has(action)) {
    const owner = effectiveOwnerOf(action, request.resource.legacy?.owner);
    return owner !== null && owner === username
      ? allowDecision('rbac-owner-allow')
      : // Ownership-shaped denial: capability reporting may present it as
        // "you may act on resources you own" instead of a hard deny.
        denyDecision('rbac-owner-required', true);
  }

  return allowDecision('rbac-permission-granted');
};

export interface RbacEvaluatorOptions {
  resolveRole?: (identity: {
    userId?: string;
    username?: string;
  }) => Promise<EePrincipalRole | null>;
}

/**
 * Enterprise Enterprise RBAC Policy Decision Point.
 *
 * It never claims data-plane or self-service requests: those keep the exact
 * Community semantics of the built-in legacy evaluator, because a role is not
 * a licence to call MCP tools or to read another user's credentials. Every
 * other action is decided from the caller's single role, and anything outside
 * the delegatable catalog stays a protected Administrator operation.
 *
 * Registration happens only after startup activation succeeds and nothing can
 * turn the model off again, so the evaluator never gates on an activation flag:
 * a state row that disagrees with the runtime must not hand a management action
 * back to the Community evaluator.
 */
export class RbacEvaluator implements AuthorizationEvaluator {
  public readonly id = EE_RBAC_EVALUATOR_ID;
  private readonly resolveRole: (identity: {
    userId?: string;
    username?: string;
  }) => Promise<EePrincipalRole | null>;

  constructor(repository: EeRbacRepository, options: RbacEvaluatorOptions = {}) {
    this.resolveRole =
      options.resolveRole ??
      ((identity) =>
        repository.resolvePrincipalRole({
          ...(identity.userId ? { userId: identity.userId } : {}),
          ...(identity.username ? { username: identity.username } : {}),
        }));
  }

  public applies(request: AuthorizationRequest): boolean {
    return !DELEGATED_ACTIONS.has(request.action);
  }

  public appliesSync(request: AuthorizationRequest): boolean {
    return this.applies(request);
  }

  public evaluateSync(request: AuthorizationRequest): AuthorizationDecision {
    if (DELEGATED_ACTIONS.has(request.action)) {
      return legacyAuthorizationEvaluator.evaluateSync(request);
    }
    const memo = readMemo(request);
    if (!memo) {
      // A synchronous PEP cannot reach the database. Denying keeps the decision
      // fail-closed instead of silently falling back to the legacy evaluator,
      // which would re-open management actions the role does not grant.
      return denyDecision('rbac-role-unavailable');
    }
    if (!memo.activated) {
      return denyDecision('rbac-not-activated');
    }
    return evaluateRbacRequest(request, memo);
  }

  public async evaluate(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    if (DELEGATED_ACTIONS.has(request.action)) {
      return legacyAuthorizationEvaluator.evaluate(request);
    }
    const memo = readMemo(request);
    if (memo && !memo.activated) {
      return denyDecision('rbac-not-activated');
    }
    const role = memo ?? (await this.loadRole(request));
    if (role && !role.activated) {
      return denyDecision('rbac-not-activated');
    }
    return evaluateRbacRequest(request, role);
  }

  public async evaluateBatch(
    requests: readonly AuthorizationRequest[],
  ): Promise<AuthorizationDecision[]> {
    if (requests.length === 0) {
      return [];
    }
    const decisions = new Array<AuthorizationDecision>(requests.length);
    let cachedRole: EePrincipalRole | null | undefined;

    for (let index = 0; index < requests.length; index += 1) {
      const request = requests[index];
      if (DELEGATED_ACTIONS.has(request.action)) {
        decisions[index] = await legacyAuthorizationEvaluator.evaluate(request);
        continue;
      }
      const memo = readMemo(request);
      if (memo) {
        decisions[index] = memo.activated
          ? evaluateRbacRequest(request, memo)
          : denyDecision('rbac-not-activated');
        continue;
      }
      if (cachedRole === undefined) {
        cachedRole = await this.loadRole(request);
      }
      decisions[index] =
        cachedRole && !cachedRole.activated
          ? denyDecision('rbac-not-activated')
          : evaluateRbacRequest(request, cachedRole);
    }

    return decisions;
  }

  private async loadRole(request: AuthorizationRequest): Promise<EePrincipalRole | null> {
    const principal = request.subject.principal;
    if (!principal?.username) {
      return null;
    }
    try {
      return await this.resolveRole({
        ...(principal.userId ? { userId: principal.userId } : {}),
        username: principal.username,
      });
    } catch (error) {
      logger.warn('[ee-rbac] Failed to resolve principal role; failing closed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return null;
    }
  }
}

/**
 * Seeds the ambient per-request authorization memo with the resolved role so
 * synchronous PEPs can decide without a database round trip.
 */
export const seedRbacMemo = (role: EePrincipalRole): void => {
  const requestContextService = RequestContextService.getInstance?.();
  const memo = requestContextService?.getAuthorizationMemo?.();
  memo?.set(EE_RBAC_MEMO_KEY, role);
};
