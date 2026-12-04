import { getSystemConfigDao } from '../../dao/index.js';
import type { IUser } from '../../types/index.js';
import type { ToolPolicyRule } from '../../types/toolPolicy.js';
import { evaluateToolPolicy, validateToolPolicies } from '../../utils/toolPolicy.js';
import { DataService } from '../dataService.js';
import type {
  AuthorizationAction,
  AuthorizationDecision,
  AuthorizationEvaluator,
  AuthorizationRequest,
} from './types.js';

export const LEGACY_EVALUATOR_ID = 'legacy';
export const TOOL_POLICY_RULES_MEMO_KEY = 'authorization:toolPolicyRules';

const ADMIN_ONLY_ACTIONS = new Set<AuthorizationAction>([
  'policy.manage',
  'role.manage',
  'binding.manage',
  'user.manage',
  'audit.manage',
  'system.config.manage',
  'cloud.tool.invoke',
]);

const effectiveOwner = (owner?: string): string => owner?.trim() || 'admin';

const toLegacyUser = (request: AuthorizationRequest): IUser | null => {
  const principal = request.subject.principal;
  if (!principal?.username) {
    return null;
  }
  return {
    ...(principal.userId ? { id: principal.userId } : {}),
    username: principal.username,
    password: '',
    isAdmin: principal.isAdmin,
    ...(principal.allowStdioInstall ? { allowStdioInstall: true } : {}),
    userGroups: [...principal.userGroups],
  };
};

const evaluateToolPolicyDecision = (
  rules: ToolPolicyRule[],
  request: AuthorizationRequest,
): AuthorizationDecision => {
  const decision = evaluateToolPolicy(
    rules,
    {
      username: request.subject.principal?.username,
      keyId: request.subject.credential?.keyId,
    },
    {
      groupId: request.resource.groupId ?? request.context.routeGroupId,
      serverId: request.resource.serverId ?? request.resource.id,
      tool: request.resource.type === 'tool' ? request.resource.name : undefined,
    },
    Boolean(request.context.potential),
  );
  return {
    allowed: decision.decision === 'allow',
    effect: decision.decision,
    reason: decision.reason,
    ...(decision.policyId ? { matchedRuleIds: [decision.policyId] } : {}),
    mode: 'legacy',
    evaluatorId: LEGACY_EVALUATOR_ID,
  };
};

const loadToolPolicyRules = async (
  memo?: Map<string, unknown>,
): Promise<ToolPolicyRule[]> => {
  if (memo?.has(TOOL_POLICY_RULES_MEMO_KEY)) {
    return memo.get(TOOL_POLICY_RULES_MEMO_KEY) as ToolPolicyRule[];
  }
  const configured = (await getSystemConfigDao().get({ failClosed: true }))?.toolPolicies;
  const rules = configured === undefined ? [] : configured;
  validateToolPolicies(rules);
  memo?.set(TOOL_POLICY_RULES_MEMO_KEY, rules);
  return rules;
};

const evaluateServerAction = (request: AuthorizationRequest): AuthorizationDecision => {
  const user = toLegacyUser(request);
  if (!user) {
    return {
      allowed: false,
      effect: 'deny',
      reason: 'principal-missing',
      mode: 'legacy',
      evaluatorId: LEGACY_EVALUATOR_ID,
    };
  }

  const legacyMeta = request.resource.legacy ?? {};
  switch (request.action) {
    case 'server.config.read':
    case 'server.secret.read':
    case 'server.manage': {
      const allowed = Boolean(user.isAdmin) || user.username === effectiveOwner(legacyMeta.owner);
      return {
        allowed,
        effect: allowed ? 'allow' : 'deny',
        reason: allowed ? 'legacy-owner-or-admin' : 'legacy-owner-or-admin-required',
        mode: 'legacy',
        evaluatorId: LEGACY_EVALUATOR_ID,
      };
    }
    case 'server.discover':
    case 'server.invoke': {
      const candidate = {
        owner: legacyMeta.owner,
        visibility: legacyMeta.visibility,
        sharedWithUsers: legacyMeta.sharedWithUsers ? [...legacyMeta.sharedWithUsers] : undefined,
        sharedWithUserGroups: legacyMeta.sharedWithUserGroups
          ? [...legacyMeta.sharedWithUserGroups]
          : undefined,
      };
      const allowed = new DataService().filterData([candidate], user).length > 0;
      return {
        allowed,
        effect: allowed ? 'allow' : 'deny',
        reason: allowed ? 'legacy-visibility-allow' : 'legacy-visibility-deny',
        mode: 'legacy',
        evaluatorId: LEGACY_EVALUATOR_ID,
      };
    }
    default:
      return {
        allowed: false,
        effect: 'deny',
        reason: 'unsupported-action',
        mode: 'legacy',
        evaluatorId: LEGACY_EVALUATOR_ID,
      };
  }
};

const evaluateAdminAction = (request: AuthorizationRequest): AuthorizationDecision => {
  const allowed = Boolean(request.subject.principal?.isAdmin);
  return {
    allowed,
    effect: allowed ? 'allow' : 'deny',
    reason: allowed ? 'legacy-admin-allow' : 'legacy-admin-required',
    mode: 'legacy',
    evaluatorId: LEGACY_EVALUATOR_ID,
  };
};

/**
 * Built-in Community evaluator that preserves 100% of existing MCPHub
 * visibility, ownership, admin, and toolPolicies semantics.
 */
export class LegacyAuthorizationEvaluator implements AuthorizationEvaluator {
  public readonly id = LEGACY_EVALUATOR_ID;

  public applies(): boolean {
    return true;
  }

  public appliesSync(): boolean {
    return true;
  }

  public evaluateSync(request: AuthorizationRequest): AuthorizationDecision {
    if (
      request.action === 'server.discover' ||
      request.action === 'server.invoke' ||
      request.action === 'server.config.read' ||
      request.action === 'server.secret.read' ||
      request.action === 'server.manage'
    ) {
      return evaluateServerAction(request);
    }

    if (request.action === 'tool.discover' || request.action === 'tool.invoke') {
      const cachedRules = request.context.memo?.get(TOOL_POLICY_RULES_MEMO_KEY) as
        | ToolPolicyRule[]
        | undefined;
      if (!cachedRules) {
        return {
          allowed: false,
          effect: 'deny',
          reason: 'policy-snapshot-unavailable',
          mode: 'legacy',
          evaluatorId: LEGACY_EVALUATOR_ID,
        };
      }
      return evaluateToolPolicyDecision(cachedRules, request);
    }

    if (
      request.action === 'prompt.discover' ||
      request.action === 'prompt.get' ||
      request.action === 'resource.discover' ||
      request.action === 'resource.read'
    ) {
      // Content handlers still enforce legacy visibility, publication and capability bounds.
      return {
        allowed: true,
        effect: 'allow',
        reason: 'legacy-content-boundaries',
        mode: 'legacy',
        evaluatorId: LEGACY_EVALUATOR_ID,
      };
    }

    if (ADMIN_ONLY_ACTIONS.has(request.action)) {
      return evaluateAdminAction(request);
    }

    return {
      allowed: false,
      effect: 'deny',
      reason: 'unsupported-action',
      mode: 'legacy',
      evaluatorId: LEGACY_EVALUATOR_ID,
    };
  }

  public async evaluate(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    if (request.action === 'tool.discover' || request.action === 'tool.invoke') {
      const rules = await loadToolPolicyRules(request.context.memo);
      return evaluateToolPolicyDecision(rules, request);
    }
    return this.evaluateSync(request);
  }

  public async evaluateBatch(
    requests: readonly AuthorizationRequest[],
  ): Promise<AuthorizationDecision[]> {
    if (requests.length === 0) {
      return [];
    }
    const needsToolPolicy = requests.some(
      (req) => req.action === 'tool.discover' || req.action === 'tool.invoke',
    );
    let sharedRules: ToolPolicyRule[] | undefined;
    if (needsToolPolicy) {
      const sharedMemo = requests.find((req) => req.context.memo)?.context.memo;
      sharedRules = await loadToolPolicyRules(sharedMemo);
    }

    return requests.map((request) => {
      if (request.action === 'tool.discover' || request.action === 'tool.invoke') {
        const rules =
          (request.context.memo?.get(TOOL_POLICY_RULES_MEMO_KEY) as ToolPolicyRule[] | undefined) ??
          sharedRules!;
        return evaluateToolPolicyDecision(rules, request);
      }
      return this.evaluateSync(request);
    });
  }
}

export const legacyAuthorizationEvaluator = new LegacyAuthorizationEvaluator();
