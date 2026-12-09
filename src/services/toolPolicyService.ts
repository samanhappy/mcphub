import { isOverleafPrincipal } from './overleafBoundary.js';
import { validateToolPolicies } from '../utils/toolPolicy.js';
import type { IGroup, Tool } from '../types/index.js';
import type { PolicyDecision, ToolPolicyRule } from '../types/toolPolicy.js';
import { getGroupDao, getServerDao, getSystemConfigDao, type ServerConfigWithName } from '../dao/index.js';
import { getNameSeparator } from '../config/index.js';
import { getServerIdRemapGeneration } from '../utils/serverIdReferences.js';
import { RequestContextService } from './requestContextService.js';
import { UserContextService } from './userContextService.js';
import {
  authorizationEngine,
  hasRegisteredAuthorizationEvaluators,
  resolveAuthorizationRouteKind,
  resolveAuthorizationSubject,
  TOOL_POLICY_RULES_MEMO_KEY,
  type AuthorizationAction,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type AuthorizationRouteKind,
} from './authorization/index.js';

const TOOL_POLICY_SERVERS_MEMO_KEY = 'authorization:toolPolicyServers';
const TOOL_POLICY_GENERATION_MEMO_KEY = 'authorization:toolPolicyGeneration';
const TOOL_POLICY_GROUP_MEMO_PREFIX = 'authorization:toolPolicyGroup:';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ToolPolicyOptions {
  routeKind?: AuthorizationRouteKind;
}

const toPolicyDecision = (decision: AuthorizationDecision): PolicyDecision => ({
  decision: decision.allowed ? 'allow' : 'deny',
  reason: decision.reason,
  ...(decision.matchedRuleIds?.[0] ? { policyId: decision.matchedRuleIds[0] } : {}),
});

const loadRules = async (memo: Map<string, unknown>): Promise<ToolPolicyRule[]> => {
  if (memo.has(TOOL_POLICY_RULES_MEMO_KEY)) {
    return memo.get(TOOL_POLICY_RULES_MEMO_KEY) as ToolPolicyRule[];
  }
  const configured = (await getSystemConfigDao().get({ failClosed: true }))?.toolPolicies;
  const rules = configured === undefined ? [] : configured;
  validateToolPolicies(rules);
  memo.set(TOOL_POLICY_RULES_MEMO_KEY, rules);
  return rules;
};

const loadServersByName = async (
  memo: Map<string, unknown>,
): Promise<Map<string, ServerConfigWithName>> => {
  if (memo.has(TOOL_POLICY_SERVERS_MEMO_KEY)) {
    return memo.get(TOOL_POLICY_SERVERS_MEMO_KEY) as Map<string, ServerConfigWithName>;
  }
  const servers = await getServerDao().findAll();
  const byName = new Map<string, ServerConfigWithName>();
  for (const server of servers) {
    byName.set(server.name, server);
  }
  memo.set(TOOL_POLICY_SERVERS_MEMO_KEY, byName);
  return byName;
};

const loadGroupByReference = async (
  groupName: string,
  memo: Map<string, unknown>,
): Promise<IGroup | null | undefined> => {
  const key = `${TOOL_POLICY_GROUP_MEMO_PREFIX}${groupName}`;
  if (memo.has(key)) {
    return memo.get(key) as IGroup | null | undefined;
  }
  const group =
    (await getGroupDao().findByName(groupName)) ??
    (UUID_PATTERN.test(groupName) ? await getGroupDao().findById(groupName) : undefined);
  memo.set(key, group ?? null);
  return group;
};

const stripServerPrefix = (serverName: string, toolName: string): string => {
  const prefix = `${serverName}${getNameSeparator()}`;
  return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
};

// Existing visibility, key scope and capability gates still intersect with these rules.
export const getToolPolicy = async (
  route?: string,
  resolvedGroupId?: string,
  options?: ToolPolicyOptions,
) => {
  const requestContext = RequestContextService.getInstance();
  const memo = requestContext?.getAuthorizationMemo?.() ?? new Map<string, unknown>();
  const serverIdGeneration = getServerIdRemapGeneration();
  const memoGeneration = memo.get(TOOL_POLICY_GENERATION_MEMO_KEY);
  if (memoGeneration !== undefined && memoGeneration !== serverIdGeneration) {
    throw new Error('Tool policy configuration changed during authorization');
  }
  const rules = await loadRules(memo);
  const subject = {
    username: UserContextService.getInstance()?.getCurrentUser?.()?.username,
    keyId: requestContext?.getBearerKeyContext?.().keyId,
  };
  const hasCustomEvaluators = hasRegisteredAuthorizationEvaluators();
  const active =
    hasCustomEvaluators || isOverleafPrincipal(subject) ||
    rules.some(
      (rule) =>
        (!rule.username || rule.username === subject.username) &&
        (!rule.keyId || rule.keyId === subject.keyId),
    );
  const hasServerRules = active && rules.some((rule) => rule.serverId !== undefined);
  if (hasServerRules) memo.set(TOOL_POLICY_GENERATION_MEMO_KEY, serverIdGeneration);
  const groupName = route === '$smart' ? undefined : route?.replace(/^\$smart\//, '');
  const group =
    resolvedGroupId === undefined && active && groupName
      ? await loadGroupByReference(groupName, memo)
      : undefined;
  const groupId = resolvedGroupId ?? group?.id;
  const serversByName = active
    ? await loadServersByName(memo)
    : new Map<string, ServerConfigWithName>();
  // A JSON write can change server IDs and their rules together between these DAO reads.
  if (hasServerRules && serverIdGeneration !== getServerIdRemapGeneration()) {
    throw new Error('Tool policy configuration changed during authorization');
  }
  const serverId = (name: string) => serversByName.get(name)?.id;
  const routeKind = resolveAuthorizationRouteKind(route, groupId, options?.routeKind);

  const buildRequest = (
    name: string,
    tool?: string,
    potential = false,
    action?: AuthorizationAction,
  ): AuthorizationRequest => {
    const server = serversByName.get(name);
    const resolvedAction: AuthorizationAction =
      action ?? (potential ? 'tool.discover' : tool !== undefined ? 'tool.invoke' : 'tool.discover');
    return {
      subject: resolveAuthorizationSubject(),
      action: resolvedAction,
      resource: {
        type: tool !== undefined ? 'tool' : 'server',
        ...(tool === undefined && server?.id ? { id: server.id } : {}),
        ...(server?.id ? { serverId: server.id } : {}),
        name: tool ?? name,
        serverName: name,
        ...(groupId ? { groupId } : {}),
        ...(server
          ? {
              legacy: {
                owner: server.owner,
                visibility: server.visibility,
                sharedWithUsers: server.sharedWithUsers,
                sharedWithUserGroups: server.sharedWithUserGroups,
              },
            }
          : {}),
      },
      context: {
        routeKind,
        ...(groupId ? { routeGroupId: groupId } : {}),
        potential,
        memo,
      },
    };
  };

  const authorize = (
    name: string,
    tool?: string,
    potential = false,
    action?: AuthorizationAction,
  ): PolicyDecision =>
    toPolicyDecision(authorizationEngine.evaluateSync(buildRequest(name, tool, potential, action)));

  const authorizeAsync = async (
    name: string,
    tool?: string,
    potential = false,
    action?: AuthorizationAction,
  ): Promise<PolicyDecision> =>
    toPolicyDecision(
      await authorizationEngine.evaluate(buildRequest(name, tool, potential, action)),
    );

  const filterTools = (name: string, tools: Tool[]): Tool[] =>
    tools.filter(
      (tool) =>
        authorize(name, stripServerPrefix(name, tool.name), false, 'tool.discover').decision ===
        'allow',
    );

  const filterToolsAsync = async (name: string, tools: Tool[]): Promise<Tool[]> => {
    if (tools.length === 0) {
      return [];
    }
    const requests = tools.map((tool) =>
      buildRequest(name, stripServerPrefix(name, tool.name), false, 'tool.discover'),
    );
    const decisions = await authorizationEngine.evaluateBatch(requests);
    return tools.filter((_, index) => decisions[index]?.allowed === true);
  };

  return {
    active,
    groupId,
    serverId,
    authorize,
    authorizeAsync,
    filterTools,
    filterToolsAsync,
  };
};
