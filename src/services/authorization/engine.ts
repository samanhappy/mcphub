import { overleafDenied } from '../overleafBoundary.js';
import { logger } from '../../utils/logger.js';
import { RequestContextService } from '../requestContextService.js';
import { UserContextService } from '../userContextService.js';
import { LEGACY_EVALUATOR_ID, legacyAuthorizationEvaluator } from './legacyEvaluator.js';
import type {
  AuthorizationAuditEvent,
  AuthorizationAuditListener,
  AuthorizationDecision,
  AuthorizationEvaluator,
  AuthorizationRequest,
} from './types.js';

const evaluators = new Map<string, AuthorizationEvaluator>();
const auditListeners = new Set<AuthorizationAuditListener>();

/**
 * Register a custom Policy Decision Point evaluator.
 *
 * Follows the multi-strategy SPI contract:
 * - Each strategy must have a unique, non-empty ID (cannot shadow `'legacy'`).
 * - Returns an idempotent unregister function.
 * - When more than one registered evaluator applies to the same request, or an
 *   evaluator throws, the engine fails closed (deny).
 */
export const registerAuthorizationEvaluator = (
  evaluator: AuthorizationEvaluator,
): (() => void) => {
  const rawId = evaluator.id;
  if (typeof rawId !== 'string' || !rawId.trim() || rawId !== rawId.trim()) {
    throw new Error(
      'Authorization evaluator requires a non-empty id without leading or trailing whitespace',
    );
  }
  const id = rawId;
  if (id === LEGACY_EVALUATOR_ID) {
    throw new Error(`Authorization evaluator id '${LEGACY_EVALUATOR_ID}' is reserved`);
  }
  if (evaluators.has(id)) {
    throw new Error(`Authorization evaluator '${id}' is already registered`);
  }
  evaluators.set(id, evaluator);
  return () => {
    if (evaluators.get(id) === evaluator) {
      evaluators.delete(id);
    }
  };
};

export const hasRegisteredAuthorizationEvaluators = (): boolean => evaluators.size > 0;

export const listAuthorizationEvaluatorIds = (): string[] => [...evaluators.keys()];

/**
 * Register a listener for redacted authorization decision events.
 * Listener errors are isolated and never alter the authorization decision.
 */
export const registerAuthorizationAuditListener = (
  listener: AuthorizationAuditListener,
): (() => void) => {
  auditListeners.add(listener);
  return () => {
    auditListeners.delete(listener);
  };
};

const failClosedDecision = (
  reason: string,
  mode: 'legacy' | 'managed' = 'managed',
  evaluatorId = 'engine',
): AuthorizationDecision => ({
  allowed: false,
  effect: 'deny',
  reason,
  mode,
  evaluatorId,
});

const isStringArrayOrUndefined = (value: unknown): value is string[] | undefined =>
  value === undefined ||
  (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));

const normalizeDecision = (
  decision: AuthorizationDecision | undefined,
  evaluatorId: string,
  fallbackMode: 'legacy' | 'managed',
): AuthorizationDecision => {
  if (
    !decision ||
    typeof decision !== 'object' ||
    typeof decision.allowed !== 'boolean' ||
    (decision.effect !== 'allow' && decision.effect !== 'deny') ||
    (decision.allowed && decision.effect !== 'allow') ||
    (!decision.allowed && decision.effect !== 'deny') ||
    typeof decision.reason !== 'string' ||
    !decision.reason.trim() ||
    (decision.mode !== 'legacy' && decision.mode !== 'managed') ||
    !isStringArrayOrUndefined(decision.matchedRuleIds) ||
    !isStringArrayOrUndefined(decision.matchedBindingIds) ||
    (decision.policyRevision !== undefined && typeof decision.policyRevision !== 'string') ||
    (decision.scoped !== undefined && typeof decision.scoped !== 'boolean')
  ) {
    logger.warn('Authorization evaluator returned malformed decision; failing closed', {
      evaluatorId,
    });
    return failClosedDecision('invalid-evaluator-decision', fallbackMode, evaluatorId);
  }
  return {
    allowed: decision.allowed,
    effect: decision.effect,
    reason: decision.reason,
    mode: decision.mode,
    evaluatorId,
    ...(decision.matchedRuleIds?.length ? { matchedRuleIds: [...decision.matchedRuleIds] } : {}),
    ...(decision.matchedBindingIds?.length
      ? { matchedBindingIds: [...decision.matchedBindingIds] }
      : {}),
    ...(decision.policyRevision !== undefined ? { policyRevision: decision.policyRevision } : {}),
    // Only an ownership-scoped deny may be reported as scoped; a malformed or
    // contradictory pair must not present a hard deny as conditionally allowed.
    ...(decision.scoped === true && !decision.allowed ? { scoped: true } : {}),
  };
};

const buildAuditEvent = (
  request: AuthorizationRequest,
  decision: AuthorizationDecision,
): AuthorizationAuditEvent => ({
  timestamp: new Date().toISOString(),
  action: request.action,
  decision: decision.allowed ? 'allow' : 'deny',
  reason: decision.reason,
  mode: decision.mode,
  evaluatorId: decision.evaluatorId ?? 'engine',
  subject: {
    authMethod: request.subject.authMethod,
    ...(request.subject.principal?.userId ? { userId: request.subject.principal.userId } : {}),
    ...(request.subject.principal?.username
      ? { username: request.subject.principal.username }
      : {}),
    ...(request.subject.credential?.keyId ? { keyId: request.subject.credential.keyId } : {}),
    ...(request.subject.credential?.keyKind
      ? { keyKind: request.subject.credential.keyKind }
      : {}),
    ...(request.subject.actor
      ? {
          actorType: request.subject.actor.type,
          actorId: request.subject.actor.id,
          ...(request.subject.actor.issuer ? { actorIssuer: request.subject.actor.issuer } : {}),
        }
      : {}),
  },
  resource: {
    type: request.resource.type,
    ...(request.resource.id ? { id: request.resource.id } : {}),
    ...(request.resource.name ? { name: request.resource.name } : {}),
    ...(request.resource.serverId ? { serverId: request.resource.serverId } : {}),
    ...(request.resource.serverName ? { serverName: request.resource.serverName } : {}),
    ...(request.resource.groupId ? { groupId: request.resource.groupId } : {}),
    ...(request.resource.workspaceId ? { workspaceId: request.resource.workspaceId } : {}),
  },
  context: {
    routeKind: request.context.routeKind,
    ...(request.context.routeGroupId ? { routeGroupId: request.context.routeGroupId } : {}),
    ...(request.context.potential !== undefined ? { potential: request.context.potential } : {}),
    ...(request.context.correlationId ? { correlationId: request.context.correlationId } : {}),
  },
  ...(Array.isArray(decision.matchedRuleIds) && decision.matchedRuleIds.length
    ? { matchedRuleIds: [...decision.matchedRuleIds] }
    : {}),
  ...(Array.isArray(decision.matchedBindingIds) && decision.matchedBindingIds.length
    ? { matchedBindingIds: [...decision.matchedBindingIds] }
    : {}),
  ...(decision.policyRevision ? { policyRevision: decision.policyRevision } : {}),
});

const emitAuditEvent = (
  request: AuthorizationRequest,
  decision: AuthorizationDecision,
): void => {
  if (auditListeners.size === 0) {
    return;
  }
  let event: AuthorizationAuditEvent;
  try {
    event = buildAuditEvent(request, decision);
  } catch (error) {
    logger.warn('Failed to construct authorization audit event', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return;
  }
  for (const listener of auditListeners) {
    try {
      const result: unknown = listener(event);
      if (
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        void Promise.resolve(result).catch((error) => {
          logger.warn('Authorization audit listener rejected', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
        });
      }
    } catch (error) {
      logger.warn('Authorization audit listener failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }
};

const subjectMatchesAmbientRequest = (
  request: AuthorizationRequest,
  requestContext: ReturnType<RequestContextService['getRequestContext']>,
): boolean => {
  const ambientUser = UserContextService.getInstance?.()?.getCurrentUser?.() ?? null;
  const ambientUsername = ambientUser?.username ?? requestContext?.username;
  const ambientKeyId = requestContext?.keyId;
  const subjectUsername = request.subject.principal?.username;
  const subjectKeyId = request.subject.credential?.keyId;

  if (subjectUsername !== ambientUsername) {
    return false;
  }
  if (subjectKeyId !== ambientKeyId) {
    return false;
  }
  if (
    request.subject.authMethod === 'anonymous' &&
    Boolean(
      ambientUsername ||
        ambientKeyId ||
        requestContext?.verifiedActor ||
        requestContext?.hostedAuth,
    )
  ) {
    return false;
  }
  return true;
};

const attachRequestMemo = (request: AuthorizationRequest): AuthorizationRequest => {
  if (request.context.memo) {
    return request;
  }
  const requestContextService = RequestContextService.getInstance?.();
  const requestContext = requestContextService?.getRequestContext?.() ?? null;
  if (!requestContext || !subjectMatchesAmbientRequest(request, requestContext)) {
    return request;
  }
  const ambientMemo = requestContextService?.getAuthorizationMemo?.();
  if (!ambientMemo) {
    return request;
  }
  return {
    ...request,
    context: {
      ...request.context,
      memo: ambientMemo,
    },
  };
};

type SelectedEvaluator =
  | { status: 'selected'; evaluator: AuthorizationEvaluator; mode: 'legacy' | 'managed' }
  | { status: 'denied'; decision: AuthorizationDecision };

const selectEvaluatorAsync = async (
  request: AuthorizationRequest,
): Promise<SelectedEvaluator> => {
  if (evaluators.size === 0) {
    return { status: 'selected', evaluator: legacyAuthorizationEvaluator, mode: 'legacy' };
  }

  const matches: AuthorizationEvaluator[] = [];
  for (const evaluator of evaluators.values()) {
    try {
      const applies = await evaluator.applies(request);
      if (applies) {
        matches.push(evaluator);
      }
    } catch (error) {
      logger.warn('Authorization evaluator applies() threw; failing closed', {
        evaluatorId: evaluator.id,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return {
        status: 'denied',
        decision: failClosedDecision('evaluator-error', 'managed', evaluator.id),
      };
    }
  }

  if (matches.length > 1) {
    logger.warn('Multiple authorization evaluators matched request; failing closed', {
      action: request.action,
      evaluatorIds: matches.map((item) => item.id),
    });
    return {
      status: 'denied',
      decision: failClosedDecision('ambiguous-evaluators', 'managed'),
    };
  }

  if (matches.length === 1) {
    return { status: 'selected', evaluator: matches[0], mode: 'managed' };
  }

  return { status: 'selected', evaluator: legacyAuthorizationEvaluator, mode: 'legacy' };
};

const selectEvaluatorSync = (request: AuthorizationRequest): SelectedEvaluator => {
  if (evaluators.size === 0) {
    return { status: 'selected', evaluator: legacyAuthorizationEvaluator, mode: 'legacy' };
  }

  const matches: AuthorizationEvaluator[] = [];
  for (const evaluator of evaluators.values()) {
    if (
      typeof evaluator.appliesSync !== 'function' ||
      typeof evaluator.evaluateSync !== 'function'
    ) {
      logger.warn('Registered authorization evaluator lacks synchronous support; failing closed', {
        evaluatorId: evaluator.id,
        action: request.action,
      });
      return {
        status: 'denied',
        decision: failClosedDecision('evaluator-sync-unsupported', 'managed', evaluator.id),
      };
    }
    try {
      if (evaluator.appliesSync(request)) {
        matches.push(evaluator);
      }
    } catch (error) {
      logger.warn('Authorization evaluator appliesSync() threw; failing closed', {
        evaluatorId: evaluator.id,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return {
        status: 'denied',
        decision: failClosedDecision('evaluator-error', 'managed', evaluator.id),
      };
    }
  }

  if (matches.length > 1) {
    logger.warn('Multiple authorization evaluators matched sync request; failing closed', {
      action: request.action,
      evaluatorIds: matches.map((item) => item.id),
    });
    return {
      status: 'denied',
      decision: failClosedDecision('ambiguous-evaluators', 'managed'),
    };
  }

  if (matches.length === 1) {
    return { status: 'selected', evaluator: matches[0], mode: 'managed' };
  }

  return { status: 'selected', evaluator: legacyAuthorizationEvaluator, mode: 'legacy' };
};

export class AuthorizationEngine {
  public async evaluate(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    const resolved = attachRequestMemo(request);
    if (overleafDenied(resolved)) {
      const denied = failClosedDecision('overleaf-resource-boundary', 'managed', 'engine');
      emitAuditEvent(resolved, denied);
      return denied;
    }
    const selection = await selectEvaluatorAsync(resolved);
    if (selection.status === 'denied') {
      emitAuditEvent(resolved, selection.decision);
      return selection.decision;
    }

    let decision: AuthorizationDecision;
    try {
      const raw = await selection.evaluator.evaluate(resolved);
      decision = normalizeDecision(raw, selection.evaluator.id, selection.mode);
    } catch (error) {
      if (selection.evaluator === legacyAuthorizationEvaluator) {
        throw error;
      }
      logger.warn('Authorization evaluator evaluate() threw; failing closed', {
        evaluatorId: selection.evaluator.id,
        action: resolved.action,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      decision = failClosedDecision('evaluator-error', selection.mode, selection.evaluator.id);
    }

    emitAuditEvent(resolved, decision);
    return decision;
  }

  public async evaluateBatch(
    requests: readonly AuthorizationRequest[],
  ): Promise<AuthorizationDecision[]> {
    if (requests.length === 0) {
      return [];
    }

    const resolvedRequests = requests.map(attachRequestMemo);
    const results = new Array<AuthorizationDecision>(resolvedRequests.length);
    const grouped = new Map<
      AuthorizationEvaluator,
      { mode: 'legacy' | 'managed'; indices: number[]; items: AuthorizationRequest[] }
    >();

    for (let i = 0; i < resolvedRequests.length; i += 1) {
      const req = resolvedRequests[i];
      if (overleafDenied(req)) {
        results[i] = failClosedDecision('overleaf-resource-boundary', 'managed', 'engine');
        emitAuditEvent(req, results[i]);
        continue;
      }
      const selection = await selectEvaluatorAsync(req);
      if (selection.status === 'denied') {
        results[i] = selection.decision;
        emitAuditEvent(req, selection.decision);
        continue;
      }
      let bucket = grouped.get(selection.evaluator);
      if (!bucket) {
        bucket = { mode: selection.mode, indices: [], items: [] };
        grouped.set(selection.evaluator, bucket);
      }
      bucket.indices.push(i);
      bucket.items.push(req);
    }

    for (const [evaluator, bucket] of grouped.entries()) {
      let batchDecisions: AuthorizationDecision[];
      try {
        if (typeof evaluator.evaluateBatch === 'function') {
          const rawBatch = await evaluator.evaluateBatch(bucket.items);
          if (!Array.isArray(rawBatch) || rawBatch.length !== bucket.items.length) {
            logger.warn(
              'Authorization evaluator evaluateBatch() returned mismatched length; failing closed',
              {
                evaluatorId: evaluator.id,
                expected: bucket.items.length,
                actual: Array.isArray(rawBatch) ? rawBatch.length : -1,
              },
            );
            batchDecisions = bucket.items.map(() =>
              failClosedDecision('invalid-evaluator-decision', bucket.mode, evaluator.id),
            );
          } else {
            batchDecisions = new Array<AuthorizationDecision>(bucket.items.length);
            for (let k = 0; k < bucket.items.length; k += 1) {
              batchDecisions[k] = normalizeDecision(rawBatch[k], evaluator.id, bucket.mode);
            }
          }
        } else {
          batchDecisions = await Promise.all(
            bucket.items.map(async (item) => {
              const raw = await evaluator.evaluate(item);
              return normalizeDecision(raw, evaluator.id, bucket.mode);
            }),
          );
        }
      } catch (error) {
        if (evaluator === legacyAuthorizationEvaluator) {
          throw error;
        }
        logger.warn('Authorization evaluator evaluateBatch() threw; failing closed', {
          evaluatorId: evaluator.id,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        batchDecisions = bucket.items.map(() =>
          failClosedDecision('evaluator-error', bucket.mode, evaluator.id),
        );
      }

      for (let j = 0; j < bucket.indices.length; j += 1) {
        const index = bucket.indices[j];
        const decision = batchDecisions[j];
        results[index] = decision;
        emitAuditEvent(resolvedRequests[index], decision);
      }
    }

    return results;
  }

  public evaluateSync(request: AuthorizationRequest): AuthorizationDecision {
    const resolved = attachRequestMemo(request);
    if (overleafDenied(resolved)) {
      const denied = failClosedDecision('overleaf-resource-boundary', 'managed', 'engine');
      emitAuditEvent(resolved, denied);
      return denied;
    }
    const selection = selectEvaluatorSync(resolved);
    if (selection.status === 'denied') {
      emitAuditEvent(resolved, selection.decision);
      return selection.decision;
    }

    let decision: AuthorizationDecision;
    try {
      const raw = selection.evaluator.evaluateSync!(resolved);
      decision = normalizeDecision(raw, selection.evaluator.id, selection.mode);
    } catch (error) {
      logger.warn('Authorization evaluator evaluateSync() threw; failing closed', {
        evaluatorId: selection.evaluator.id,
        action: resolved.action,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      decision = failClosedDecision('evaluator-error', selection.mode, selection.evaluator.id);
    }

    emitAuditEvent(resolved, decision);
    return decision;
  }
}

export const authorizationEngine = new AuthorizationEngine();
