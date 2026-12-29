import type { ElicitationTarget } from './elicitationService.js';
import type { StatelessForm } from './statelessElicitationService.js';
import type { Server, ServerContext, RequestOptions } from '@modelcontextprotocol/server';
import type { Client } from '../clients/mcpSdkClient.js';
import type {
  IGroup,
  IGroupServerConfig,
  ServerInfo,
  Tool,
  ToolPolicyAudit,
} from '../types/index.js';
import type {
  FilteredGroupServersResult,
  IsolatedClientContext,
  McpAppsRouteContext,
  ProjectedRouteTool,
  StagedToolAnnotator,
} from '../types/mcpRouting.js';
import { getServerDao } from '../dao/index.js';
import { getNameSeparator } from '../config/index.js';
import { getMcpRequestGroup } from '../utils/mcpRequestGroup.js';
import {
  getExposedServerName,
  getGroupLookupName,
  normalizeToolNameForServer,
  resolveNameFromGroup,
} from '../utils/mcpRouteNames.js';
import { projectGroupToolName, assertValidGroupToolNames } from '../utils/groupToolNames.js';
import { isSafePassthroughHeader, parsePassthroughHeader } from '../utils/passthroughHeaders.js';
import {
  formatOpenApiToolResult,
  summarizeOpenApiResultForAudit,
} from '../utils/openApiResponse.js';
import { canServeToolRequests } from '../utils/serverAvailability.js';
import { hasPersonalAuthentication } from '../utils/credentialTemplate.js';
import { isRequestScopedTarget, requiresRequestCredentials } from './requestScopedRuntime.js';
import { applyHiddenParams, findToolConfig } from '../utils/toolConfig.js';
import { isAppOnlyTool, stripMcpAppsMetadata } from '../utils/mcpApps.js';
import {
  summarizeArgumentsForLogging,
  summarizeToolResultForLogging,
} from '../utils/mcpRequestLogging.js';
import { ToolUnavailableError } from '../utils/toolUnavailableError.js';
import { formatErrorForLogging, summarizeErrorForLogging } from '../utils/serialization.js';
import { logger } from '../utils/logger.js';
import { attributeToolCallLogs, withToolCallLogContext } from '../utils/serverLogContext.js';
import {
  assertToolCallArgumentsSafe,
  isToolCallGuardEnabled,
  ToolCallBlockedError,
} from '../middlewares/toolCallGuard.js';
import { getToolPolicy } from './toolPolicyService.js';
import { setMetricsServer } from './metricsService.js';
import { getActivityLoggingService } from './activityLoggingService.js';
import { RequestContextService } from './requestContextService.js';
import { UserContextService } from './userContextService.js';
import { maybeCompressToolResult } from './toolResultCompressionService.js';
import {
  assertHostedToolAllowed,
  type HostedCreditReservation,
  reserveHostedToolCall,
  settleHostedToolCall,
} from './hostedAuthService.js';
import {
  getSmartRoutingTools,
  handleSearchToolsRequest,
  handleDescribeToolRequest,
  isSmartRoutingGroup,
} from './smartRoutingService.js';
import { normalizeTagList } from '../utils/serverConfigPersistence.js';
import { containsStagingRef } from './fileStaging/dispatch.js';
import { isReservedStagingName } from './fileStaging/tools.js';
import { isStdioServer } from './mcpConnectionLifecycle.js';
import {
  CODE_MODE_TOOL_NAMES,
  handleExecuteCodeRequest,
  isToolReadOnly,
} from './codeMode/codeModeService.js';
import { CodeSandboxError } from './codeMode/types.js';
import {
  describeUnavailableRoute,
  extractRouteHeaderValue,
  isRouteServerInfo,
  resolveRouteCallTarget,
  ROUTE_HEADER_NAME,
} from './routeServerService.js';

interface ToolRoutingDependencies {
  getVisibleServerInfos(): ServerInfo[];
  getVisibleServerByName(name: string): ServerInfo | undefined;
  getServerByName(name: string): ServerInfo | undefined;
  getDownstreamServer(sessionId: string): Server | undefined;
  getMcpAppsRouteContext(
    sessionId: string,
    group: string | undefined,
  ): Promise<McpAppsRouteContext>;
  getFilteredServerInfosForGroup(group: string | undefined): Promise<FilteredGroupServersResult>;
  findRouteGroup(group: string): Promise<IGroup | null>;
  filterToolsByConfig(serverName: string, tools: Tool[]): Promise<Tool[]>;
  filterToolsByGroup(
    group: string | undefined,
    serverName: string,
    tools: Tool[],
    config?: IGroupServerConfig,
  ): Promise<Tool[]>;
  resolveDescriptionOverride(
    description: string | undefined,
    config?: { description?: string },
  ): string;
  classifyUnavailableReason(name: string): string;
  beginOnDemandToolCall(info: ServerInfo): (() => void) | undefined;
  ensureServerReady(info: ServerInfo): Promise<void>;
  acquireClientState(
    info: ServerInfo,
    openAiSession?: unknown,
    restId?: string,
    form?: boolean,
  ): { id: string; release(): void };
  getOrCreateIsolatedClient(
    sessionId: string,
    info: ServerInfo,
    downstream?: ElicitationTarget,
  ): Promise<Pick<IsolatedClientContext, 'client' | 'transport'>>;
  callToolWithReconnect(
    info: ServerInfo,
    params: Parameters<Client['callTool']>[0],
    options?: RequestOptions,
    retries?: number,
    isolated?: IsolatedClientContext,
    extra?: Pick<ServerContext, 'mcpReq'>,
    downstream?: ElicitationTarget,
  ): ReturnType<Client['callTool']>;
  withoutHiddenArguments<T>(info: ServerInfo, toolName: string, args: T): T;
  withStagingTools(
    group: string | undefined,
    tools: ProjectedRouteTool[],
    extra: unknown,
  ): Promise<{ tools: Tool[]; annotateTool?: StagedToolAnnotator }>;
  dispatchCodeModeToolCall(request: any, extra: any): Promise<any>;
  refreshRouteServer?: (routeInfo: ServerInfo) => Promise<unknown> | unknown;
  canRouteOwnerUse?: (routeInfo: ServerInfo, member: ServerInfo) => Promise<boolean>;
}

const summarizeToolRequestForLogging = (params: any): Record<string, unknown> => ({
  name: typeof params?.name === 'string' ? params.name : 'unknown',
  arguments: summarizeArgumentsForLogging(params?.arguments),
});

const getActivityInputFromToolRequest = (request: any): unknown => {
  if (request?.params?.name === 'call_tool') {
    return request?.params?.arguments?.arguments;
  }

  return request?.params?.arguments;
};

const getActivityToolNameFromRequest = (request: any): string => {
  if (request?.params?.name === 'call_tool') {
    const nestedToolName = request?.params?.arguments?.toolName;
    return typeof nestedToolName === 'string' ? nestedToolName : 'call_tool';
  }

  return typeof request?.params?.name === 'string' ? request.params.name : 'unknown';
};

const stripToolServerPrefix = (toolName: string, serverName?: string): string => {
  if (!serverName) {
    return toolName;
  }

  const separator = getNameSeparator();
  const prefix = `${serverName}${separator}`;
  return toolName.startsWith(prefix) ? toolName.substring(prefix.length) : toolName;
};

const needsOnDemandDiscovery = (serverInfo: ServerInfo): boolean =>
  serverInfo.enabled !== false &&
  serverInfo.config?.startOnDemand === true &&
  isStdioServer(serverInfo.config) &&
  !hasPersonalAuthentication(serverInfo.config) &&
  ((Boolean(serverInfo.spawningPromise) && serverInfo.tools.length === 0) ||
    (serverInfo.status !== 'connected' &&
      (Boolean(serverInfo.spawningPromise) ||
        (serverInfo.tools.length === 0 && serverInfo.capabilityCache?.state !== 'fresh'))));

const getServerToolConfig = (server: ServerInfo, tool: Tool) =>
  findToolConfig(
    server.config?.tools,
    server.name,
    tool.name,
    server.tools.map((candidate) => candidate.name),
  );

export const findToolOnServer = (
  serverInfo: ServerInfo,
  toolName: string,
  allowRawName: boolean,
  preferRawName = false,
): Tool | undefined => {
  // A listed upstream name takes precedence over a colliding legacy cache alias.
  const rawTool =
    preferRawName && allowRawName
      ? serverInfo.tools.find(
          (tool) => normalizeToolNameForServer(serverInfo.name, tool.name) === toolName,
        )
      : undefined;
  const tool =
    rawTool ||
    serverInfo.tools.find(
      (tool) =>
        tool.name === toolName ||
        (allowRawName && normalizeToolNameForServer(serverInfo.name, tool.name) === toolName),
    );
  if (!tool) {
    return undefined;
  }
  // A tool disabled via POST /api/servers/:server/tools/:tool/toggle must be
  // unresolvable for execution, not just hidden from tools/list — otherwise a
  // caller who already knows the tool name can invoke it regardless of the
  // disabled flag.
  //
  // The runtime tool cache (serverInfo.tools, built by normalizeToolForCache)
  // never carries an `enabled` field — that field only exists on the
  // *projection* built for the dashboard/API (buildToolWithDescriptionMetadata),
  // which is a different object. So the persisted per-tool config must be
  // consulted directly here.
  //
  // A disable may be stored under the runtime (prefixed) name, as the
  // dashboard writes it, or under the bare upstream name, as a settings file
  // or a direct API call may. findToolConfig checks both, and never reads
  // another tool's runtime key as this tool's bare name.
  const toolConfig = getServerToolConfig(serverInfo, tool);
  if (toolConfig && toolConfig.enabled === false) {
    return undefined;
  }
  return tool;
};

export const createToolHandlers = (dependencies: ToolRoutingDependencies) => {
  const {
    getVisibleServerInfos,
    getVisibleServerByName,
    getServerByName,
    getDownstreamServer,
    getMcpAppsRouteContext,
    getFilteredServerInfosForGroup,
    findRouteGroup,
    filterToolsByConfig,
    filterToolsByGroup,
    resolveDescriptionOverride,
    classifyUnavailableReason,
    beginOnDemandToolCall,
    ensureServerReady,
    acquireClientState,
    getOrCreateIsolatedClient,
    callToolWithReconnect,
    withoutHiddenArguments,
    withStagingTools,
    dispatchCodeModeToolCall,
    refreshRouteServer,
    canRouteOwnerUse,
  } = dependencies;

  // Get server by tool name
  const getServerByTool = (toolName: string): ServerInfo | undefined => {
    return getVisibleServerInfos().find(
      (serverInfo) =>
        serverInfo.enabled !== false && serverInfo.tools.some((tool) => tool.name === toolName),
    );
  };

  const assertToolAvailableForRoute = (tool: Tool, appsRouteContext: McpAppsRouteContext): void => {
    if (isAppOnlyTool(tool) && !appsRouteContext.enabled) {
      throw new Error(`Tool '${tool.name}' is only available to MCP Apps`);
    }
  };

  const findOnDemandDiscoveryCandidate = async (params: {
    toolName: string;
    group: string | undefined;
    appsRouteContext: McpAppsRouteContext;
    explicitServerName?: string;
  }): Promise<ServerInfo | undefined> => {
    const { toolName, group, appsRouteContext, explicitServerName } = params;
    const lookupGroup = getGroupLookupName(group);
    const singleServerAppsRoute = !lookupGroup && !!appsRouteContext.serverInfo;

    if (singleServerAppsRoute) {
      const target = appsRouteContext.serverInfo;
      return target && needsOnDemandDiscovery(target) ? target : undefined;
    }

    if (explicitServerName) {
      const target = getVisibleServerByName(explicitServerName);
      return target && needsOnDemandDiscovery(target) ? target : undefined;
    }

    const separator = getNameSeparator();
    const hasQualifiedPrefix = (prefix: string): boolean =>
      toolName.startsWith(`${prefix}${separator}`) &&
      toolName.length > prefix.length + separator.length;

    if (lookupGroup) {
      const { filteredServerInfos, serverConfigsByName } =
        await getFilteredServerInfosForGroup(lookupGroup);

      if (filteredServerInfos.length === 1 && serverConfigsByName.size <= 1) {
        const [onlyServer] = filteredServerInfos;
        return needsOnDemandDiscovery(onlyServer) ? onlyServer : undefined;
      }

      const qualifiedMatches = filteredServerInfos.filter((serverInfo) => {
        const serverConfig = serverConfigsByName.get(serverInfo.name);
        if (serverConfig?.preserveToolNames) {
          return false;
        }
        return hasQualifiedPrefix(getExposedServerName(serverInfo.name, serverConfig));
      });
      if (qualifiedMatches.length === 1 && needsOnDemandDiscovery(qualifiedMatches[0])) {
        return qualifiedMatches[0];
      }
      return undefined;
    }

    const qualifiedMatches = getVisibleServerInfos().filter(
      (serverInfo) => serverInfo.enabled !== false && hasQualifiedPrefix(serverInfo.name),
    );
    if (qualifiedMatches.length === 1 && needsOnDemandDiscovery(qualifiedMatches[0])) {
      return qualifiedMatches[0];
    }
    return undefined;
  };

  const wakeOnDemandServer = async (serverInfo: ServerInfo): Promise<void> => {
    if (serverInfo.spawningPromise) {
      await serverInfo.spawningPromise;
    }
    if (serverInfo.status !== 'connected') {
      await ensureServerReady(serverInfo);
    }
    if (serverInfo.status !== 'connected') {
      throw new Error(
        `Failed to start on-demand server '${serverInfo.name}' — check server logs`,
      );
    }
  };

  const resolveToolInGroup = async (
    group: string | undefined,
    toolName: string,
    appsRouteContext: McpAppsRouteContext,
  ): Promise<{ serverInfo: ServerInfo; toolName: string; tool: Tool } | undefined> => {
    const lookupGroup = getGroupLookupName(group);
    if (!lookupGroup) {
      return undefined;
    }

    const { filteredServerInfos, serverConfigsByName } =
      await getFilteredServerInfosForGroup(lookupGroup);

    // Accept raw names only on single-upstream routes, even without client
    // capabilities after session rebuild. Count configured servers as well so
    // a disabled or disconnected peer cannot make a group appear unambiguous.
    const allowRawName =
      !isSmartRoutingGroup(group) &&
      serverConfigsByName.size <= 1 &&
      filteredServerInfos.length === 1;

    // Validate the full visible catalog before routing, even if the client skips tools/list.
    const hasOriginalToolNames = [...serverConfigsByName.values()].some(
      (config) => config.preserveToolNames,
    );
    if (hasOriginalToolNames) {
      await listGroupTools(
        lookupGroup,
        filteredServerInfos,
        serverConfigsByName,
        appsRouteContext,
        true,
      );
    }

    for (const serverInfo of filteredServerInfos) {
      // An idle on-demand server is selected here and woken by the caller (#1029)
      if (!canServeToolRequests(serverInfo)) {
        continue;
      }

      const serverConfig = serverConfigsByName.get(serverInfo.name);
      const internalToolName = serverConfig?.preserveToolNames
        ? `${serverInfo.name}${getNameSeparator()}${toolName}`
        : resolveNameFromGroup(toolName, serverInfo.name, serverConfig);
      const tool = findToolOnServer(
        serverInfo,
        internalToolName,
        allowRawName,
        serverConfigsByName.size === 0,
      );
      if (!tool || (hasOriginalToolNames && !appsRouteContext.enabled && isAppOnlyTool(tool))) {
        continue;
      }

      const filteredTools = await filterToolsByGroup(
        lookupGroup,
        serverInfo.name,
        [tool],
        serverConfig,
      );
      if (filteredTools.length === 0) {
        continue;
      }

      // Retain the resolved identity when callers revalidate discovery after waking.
      return { serverInfo, toolName: tool.name, tool };
    }

    return undefined;
  };

  const projectToolForDownstream = (
    serverName: string,
    tool: Tool,
    appsRouteContext: McpAppsRouteContext,
    serverConfig?: IGroupServerConfig,
    useRawName = false,
  ): Tool | undefined => {
    if (!appsRouteContext.enabled && isAppOnlyTool(tool)) {
      return undefined;
    }

    const projectedTool = appsRouteContext.enabled ? tool : stripMcpAppsMetadata(tool);

    // Naming follows the route, independently of Apps capabilities or connection state.
    if (useRawName) {
      return {
        ...projectedTool,
        name: normalizeToolNameForServer(serverName, projectedTool.name),
      };
    }

    // Group and aggregate routes keep qualified names, including single-member groups.
    return {
      ...projectedTool,
      name: projectGroupToolName(projectedTool.name, serverName, serverConfig, getNameSeparator()),
    };
  };

  const listGroupTools = async (
    group: string | undefined,
    filteredServerInfos: ServerInfo[],
    serverConfigsByName: Map<string, IGroupServerConfig>,
    appsRouteContext: McpAppsRouteContext,
    skipUnavailableRoutes = false,
  ): Promise<ProjectedRouteTool[]> => {
    // If the startup prime of an on-demand server is still in flight, wait for it
    // so this list reflects the freshly cached tools instead of returning empty.
    // No wake is triggered from list itself; the prime handles that. See #1029.
    await Promise.allSettled(
      filteredServerInfos
        .filter(
          (si) =>
            si.config?.startOnDemand === true &&
            si.tools.length === 0 &&
            si.capabilityCache?.state !== 'fresh' &&
            si.spawningPromise,
        )
        .map((si) => si.spawningPromise as Promise<void>),
    );

    const useRawName = !!group && !isSmartRoutingGroup(group) && !(await findRouteGroup(group));

    // An explicit route or group listing fails closed when any included route's primary
    // is unavailable or inaccessible (#1961). Callers that merely pass through a route
    // (global /mcp, call resolution, $smart pins) leave it out and keep the other servers.
    const unavailableRoutes = new Set<string>();
    for (const serverInfo of filteredServerInfos) {
      if (!isRouteServerInfo(serverInfo)) continue;
      await refreshRouteServer?.(serverInfo);
      const primaryName =
        serverInfo.routeStatus?.primary || serverInfo.config?.route?.primary || 'unknown';
      if (serverInfo.routeStatus?.status === 'ok' && getVisibleServerByName(primaryName)) continue;
      const message = describeUnavailableRoute(serverInfo, getVisibleServerByName);
      if (!skipUnavailableRoutes) throw new Error(message);
      logger.warn('Leaving unavailable route out of tool listing', {
        routeServer: serverInfo.name,
        reason: message,
      });
      unavailableRoutes.add(serverInfo.name);
    }

    const allTools: ProjectedRouteTool[] = [];
    for (const serverInfo of filteredServerInfos) {
      if (unavailableRoutes.has(serverInfo.name)) continue;
      if (serverInfo.tools && serverInfo.tools.length > 0) {
        const groupServerConfig = serverConfigsByName.get(serverInfo.name);

        // Filter tools based on server configuration
        let tools = await filterToolsByConfig(serverInfo.name, serverInfo.tools);

        // If this is a group request, apply group-level tool filtering
        tools = await filterToolsByGroup(group, serverInfo.name, tools, groupServerConfig);

        // Apply custom descriptions and hidden parameters from server configuration
        const serverConfig = (await getServerDao().findById(serverInfo.name)) ?? serverInfo.config;
        const runtimeNames = serverInfo.tools.map((tool) => tool.name);
        const toolsWithCustomDescriptions = tools.map((tool) => {
          const toolConfig = findToolConfig(
            serverConfig?.tools,
            serverInfo.name,
            tool.name,
            runtimeNames,
          );
          return {
            ...applyHiddenParams(tool, toolConfig),
            description: resolveDescriptionOverride(tool.description, toolConfig),
          };
        });

        allTools.push(
          ...toolsWithCustomDescriptions.flatMap((tool) => {
            const projectedTool = projectToolForDownstream(
              serverInfo.name,
              tool,
              appsRouteContext,
              groupServerConfig,
              useRawName,
            );
            return projectedTool ? [{ tool: projectedTool, serverName: serverInfo.name }] : [];
          }),
        );
      }
    }

    if ([...serverConfigsByName.values()].some((config) => config.preserveToolNames)) {
      assertValidGroupToolNames(allTools.map(({ tool }) => tool));
    }
    return allTools;
  };

  // Names the call handler always routes to a meta-tool on a Smart Routing session,
  // whichever of them the current mode lists (see handleCallToolRequestImpl)
  const SMART_ROUTING_META_TOOL_NAMES = new Set([
    'search_tools',
    'describe_tool',
    'call_tool',
    'execute_code',
    'execute_code_read',
  ]);

  // Each member's pinnedTools, narrowed to its tools selection. Empty when the
  // route is not a $smart/<group> or the group pins nothing.
  const resolvePinnedSmartRoutingServers = async (group: string | undefined) => {
    const lookupGroup = getGroupLookupName(group);
    if (!lookupGroup) {
      return undefined;
    }

    const { filteredServerInfos, serverConfigsByName } =
      await getFilteredServerInfosForGroup(lookupGroup);
    const pinnedConfigsByName = new Map<string, IGroupServerConfig>();
    for (const [serverName, serverConfig] of serverConfigsByName) {
      const selection = serverConfig.tools;
      const pinnedTools = (serverConfig.pinnedTools ?? []).filter(
        (toolName) => !Array.isArray(selection) || selection.includes(toolName),
      );
      if (pinnedTools.length > 0) {
        pinnedConfigsByName.set(serverName, { ...serverConfig, tools: pinnedTools });
      }
    }
    if (pinnedConfigsByName.size === 0) {
      return undefined;
    }

    return {
      lookupGroup,
      pinnedServerInfos: filteredServerInfos.filter((serverInfo) =>
        pinnedConfigsByName.has(serverInfo.name),
      ),
      pinnedConfigsByName,
    };
  };

  // Tools a $smart/<group> lists next to its meta-tools: each member's pinnedTools,
  // narrowed to its tools selection and then run through the same filtering and
  // projection as a direct group listing.
  const getPinnedSmartRoutingTools = async (
    group: string | undefined,
    appsRouteContext: McpAppsRouteContext = { enabled: false },
  ): Promise<ProjectedRouteTool[]> => {
    const pinned = await resolvePinnedSmartRoutingServers(group);
    if (!pinned) {
      return [];
    }

    return listGroupTools(
      pinned.lookupGroup,
      pinned.pinnedServerInfos,
      pinned.pinnedConfigsByName,
      appsRouteContext,
      true,
    );
  };

  const handleListToolsRequestImpl = async (_: any, extra: any) => {
    const sessionId = extra.sessionId || '';
    const group = getMcpRequestGroup(extra);
    logger.log(`Handling ListToolsRequest for group: ${group}`);

    // Special handling for $smart group to return smart routing tools
    // Support both $smart and $smart/{group} patterns
    if (isSmartRoutingGroup(group)) {
      const smartRoutingTools = await getSmartRoutingTools(group);
      let pinnedTools: ProjectedRouteTool[] = [];
      try {
        const appsRouteContext = await getMcpAppsRouteContext(sessionId, group);
        // A pin named like a meta-tool (e.g. alias "describe" + separator "_" +
        // tool "tool") would be intercepted by it on call, even in a mode that
        // does not list that meta-tool, so it is not listed at all
        pinnedTools = (await getPinnedSmartRoutingTools(group, appsRouteContext)).filter(
          ({ tool }) => !SMART_ROUTING_META_TOOL_NAMES.has(tool.name),
        );
      } catch (error) {
        // Pins are an optimisation: failing to resolve them must not cost the meta-tools
        logger.warn(`Failed to list pinned tools for ${group}; returning meta-tools only`, error);
      }
      // A $smart route still needs the hub's virtual tools: the model
      // calls them directly, and the meta-tools cannot reach a hub built-in.
      // Pins go through the same filter, so a pinned upstream tool that shadows
      // `mcphub_file_*` is dropped instead of listed beside the hub definition.
      const { tools: routeTools } = await withStagingTools(group, pinnedTools, extra);
      // Nothing to add: return the generator's own object, so callers that
      // compare the response by identity keep working.
      if (routeTools.length === 0) return smartRoutingTools;
      const tools = [...smartRoutingTools.tools, ...routeTools];
      return routeTools.some((tool) => isReservedStagingName(tool.name))
        ? { tools, stagingTools: true }
        : { tools };
    }

    const { filteredServerInfos, serverConfigsByName } =
      await getFilteredServerInfosForGroup(group);
    const appsRouteContext = await getMcpAppsRouteContext(sessionId, group);

    const listed = await listGroupTools(
      group,
      filteredServerInfos,
      serverConfigsByName,
      appsRouteContext,
      !group,
    );
    const { tools } = await withStagingTools(group, listed, extra);
    // Hub tools are generated per route, not part of the upstream snapshot, so
    // the list must not be cached across calls.
    return tools.some((tool) => isReservedStagingName(tool.name))
      ? { tools, stagingTools: true }
      : { tools };
  };

  /**
   * Add the hub built-ins to a `search_tools` answer. The model must be able to
   * find them by name through discovery, not only see them in `tools/list`.
   */
  type SearchToolsResult = {
    content: Array<{ type: string; text: string }>;
    [key: string]: unknown;
  };

  const appendStagingToolsToSearchResult = <T extends SearchToolsResult>(
    result: T,
    stagingTools: Tool[],
  ): T => {
    const [block] = result?.content ?? [];
    if (!block || block.type !== 'text') return result;
    let parsed: {
      tools?: Array<{ name?: string }>;
      metadata?: Record<string, unknown>;
      [key: string]: unknown;
    };
    try {
      parsed = JSON.parse(block.text);
    } catch {
      return result;
    }
    const listed = Array.isArray(parsed.tools) ? parsed.tools : [];
    const names = new Set(listed.map((tool) => tool.name));
    const added = stagingTools.filter((tool) => !names.has(tool.name));
    if (added.length === 0) return result;
    const tools = [...listed, ...added];
    return {
      ...result,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ...parsed,
            tools,
            metadata: {
              ...(parsed.metadata ?? {}),
              totalResults: tools.length,
              stagingTools: true,
            },
          }),
        },
      ],
    };
  };

  const handleCallToolRequestImpl = async (request: any, extra: any) => {
    logger.log('Handling CallToolRequest for tool', summarizeToolRequestForLogging(request.params));
    const startTime = Date.now();
    const activityLogger = getActivityLoggingService();

    // Extract group early so toolCallGuard only exempts actual $smart Code Mode
    // invocations (never direct-server or non-$smart routes that may expose an
    // upstream tool named `execute_code` or `execute_code_read`).
    const group = getMcpRequestGroup(extra);
    const isCodeModeInvocation =
      CODE_MODE_TOOL_NAMES.has(request?.params?.name) && isSmartRoutingGroup(group);

    // Opt-in fail-closed guard for high-confidence command-injection / SSRF /
    // cloud-credential-theft payloads in tool call arguments. Disabled by
    // default (TOOL_CALL_GUARD_ENABLED=true to enable); see
    // src/middlewares/toolCallGuard.ts.
    // For Code Mode (`execute_code` / `execute_code_read`) on $smart routes, the
    // `code` field holds sandboxed JS (e.g. template literals) that has no
    // shell/network access; each inner `tools.call(...)` re-enters this handler
    // and is checked strictly.
    if (isToolCallGuardEnabled() && !isCodeModeInvocation) {
      try {
        assertToolCallArgumentsSafe(request?.params?.arguments);
      } catch (guardError) {
        if (guardError instanceof ToolCallBlockedError) {
          logger.warn(
            `Tool call blocked by guard: server/tool=${
              request?.params?.name ?? 'unknown'
            }, rule=${guardError.ruleId}`,
          );
          return {
            content: [
              {
                type: 'text',
                text: `Error: ${guardError.message}`,
              },
            ],
            isError: true,
            errorCode: -32001,
          };
        }
        throw guardError;
      }
    }

    // Get request context for activity logging
    const requestContextService = RequestContextService.getInstance();
    const bearerKeyContext = requestContextService.getBearerKeyContext();
    const sessionId = extra.sessionId || '';

    // Only transport-assigned or controller-scoped IDs may select a cookie jar.
    const cookieSessionId = [requestContextService.getSessionId(), sessionId].find(
      (id): id is string =>
        typeof id === 'string' && id.length > 0 && id !== 'api-session' && id !== 'openapi-session',
    );

    // Extract user and key info from request context (set by SSE/HTTP handlers)
    // Fallback to extra for backward compatibility (e.g., direct API calls)
    const username =
      requestContextService.getUsernameContext() ||
      extra?.username ||
      UserContextService.getInstance().getCurrentUser()?.username ||
      (requestContextService.getKeyKindContext() === 'system' ? 'system' : undefined) ||
      undefined;
    let appsRouteContext: McpAppsRouteContext;
    const keyId = bearerKeyContext.keyId || extra?.keyId || undefined;
    const keyName = bearerKeyContext.keyName || extra?.keyName || undefined;
    const sourceIp = requestContextService.getRequestContext()?.remoteAddress || undefined;
    let policyAudit: ToolPolicyAudit | undefined;
    let hostedReservation: HostedCreditReservation | null = null;
    let releaseOnDemandToolCall: (() => void) | undefined;
    let clientStateLease: ReturnType<typeof acquireClientState> | undefined;
    const form: StatelessForm | undefined = extra?.codeModeSkipCompression
      ? undefined
      : extra?.form;
    const getLiveDownstream = (): Server | undefined =>
      extra?.mcpReq && !requestContextService.getRequestContext()?.stateless
        ? getDownstreamServer(sessionId)
        : undefined;
    // Code Mode answers no questions, so its calls do not advertise elicitation.
    const getElicitationTarget = () =>
      extra?.codeModeSkipCompression ? undefined : (form ?? getLiveDownstream());
    const getToolStateId = (info: ServerInfo, legacyId: string | undefined): string | undefined => {
      if (!requestContextService.getRequestContext()?.stateless) {
        if (!legacyId?.startsWith('rest-')) return legacyId;
        clientStateLease ??= acquireClientState(info, undefined, legacyId);
        return clientStateLease.id;
      }
      clientStateLease ??= acquireClientState(
        info,
        request.params?._meta?.['openai/session'],
        undefined,
        !!form && !info.openApiClient,
      );
      return clientStateLease.id;
    };

    // Routes in scope for a call whose tool was not found, re-evaluated against live members.
    const refreshRoutesInScope = async (): Promise<ServerInfo[]> => {
      const lookup = getGroupLookupName(group);
      const infos = lookup
        ? (await getFilteredServerInfosForGroup(lookup)).filteredServerInfos
        : getVisibleServerInfos();
      const routes = infos.filter((info) => info.enabled !== false && isRouteServerInfo(info));
      for (const route of routes) await refreshRouteServer?.(route);
      return routes;
    };

    const describeFailedRoute = (routes: ServerInfo[], toolName: string): string | undefined => {
      const failed = routes.find(
        (route) =>
          route.routeStatus?.status !== 'ok' &&
          (getGroupLookupName(group) ||
            route.name === extra?.server ||
            toolName.startsWith(`${route.name}${getNameSeparator()}`)),
      );
      return failed && describeUnavailableRoute(failed, getVisibleServerByName);
    };

    const getRequestedRouteKey = (routeInfo: ServerInfo): string | undefined =>
      extractRouteHeaderValue(
        extra?.headers?.[ROUTE_HEADER_NAME] ??
          extra?.headers?.['X-MCP-Route'] ??
          requestContextService.getHeader(ROUTE_HEADER_NAME),
      ) ?? routeInfo.config?.route?.defaultRoute;

    // The route this call went through; its member is not in a group or direct scope by itself.
    let calledRoute: { name: string; tool: Tool } | undefined;

    // Whether a pending call may still reach `memberName` through the route. This checks access
    // only: a personal member is connected in the original request, not in the reply's.
    const canStillUseRoute = async (
      routeInfo: ServerInfo,
      routeTool: Tool,
      memberName: string,
      groupConfig?: IGroupServerConfig,
    ): Promise<boolean> => {
      const route = routeInfo.config?.route;
      const key = getRequestedRouteKey(routeInfo);
      if (!route || !key || route.members[key] !== memberName) return false;
      for (const name of new Set([route.primary, memberName])) {
        const info = getVisibleServerByName(name);
        if (!info || info.enabled === false) return false;
        if (!(await canRouteOwnerUse?.(routeInfo, info))) return false;
      }
      const visible = await filterToolsByGroup(
        getGroupLookupName(group),
        routeInfo.name,
        await filterToolsByConfig(routeInfo.name, [routeTool]),
        groupConfig,
      );
      if (!visible.length) return false;
      const rawToolName = normalizeToolNameForServer(routeInfo.name, routeTool.name);
      const policy = await getToolPolicy(group, extra?.policyGroupId);
      const decision = policy.authorizeAsync
        ? await policy.authorizeAsync(routeInfo.name, rawToolName, false, 'tool.invoke')
        : policy.authorize(routeInfo.name, rawToolName);
      assertHostedToolAllowed(
        requestContextService.getHostedAuthContext(),
        routeInfo.name,
        rawToolName,
      );
      return decision.decision !== 'deny';
    };

    // Apply the route's own tool config and policy, then pick the member named by X-MCP-Route.
    const selectRouteMember = async (routeInfo: ServerInfo, routeTool: Tool) => {
      await refreshRouteServer?.(routeInfo);
      if ((await filterToolsByConfig(routeInfo.name, [routeTool])).length === 0) {
        throw new ToolUnavailableError(`Tool not available: ${routeTool.name}`, 'tool-disabled');
      }
      const rawToolName = normalizeToolNameForServer(routeInfo.name, routeTool.name);
      const policy = await getToolPolicy(group, extra?.policyGroupId);
      const decision =
        typeof policy.authorizeAsync === 'function'
          ? await policy.authorizeAsync(routeInfo.name, rawToolName, false, 'tool.invoke')
          : policy.authorize(routeInfo.name, rawToolName);
      policyAudit = {
        ...decision,
        serverId: policy.serverId(routeInfo.name),
        groupId: policy.groupId,
      };
      logger.log('Tool policy decision', {
        username,
        callerId: keyId,
        server: routeInfo.name,
        tool: rawToolName,
        ...policyAudit,
      });
      if (decision.decision === 'deny') {
        throw new ToolUnavailableError(`Tool not available: ${rawToolName}`, decision.reason);
      }
      assertHostedToolAllowed(
        requestContextService.getHostedAuthContext(),
        routeInfo.name,
        rawToolName,
      );

      const reject = (message: string) => {
        logger.warn('Route tool call rejected', {
          routeServer: routeInfo.name,
          toolName: routeTool.name,
          reason: message,
        });
        return { content: [{ type: 'text', text: message }], isError: true };
      };
      const resolve = () => {
        const target = resolveRouteCallTarget(
          routeInfo,
          getRequestedRouteKey(routeInfo),
          getVisibleServerByName,
        );
        if (!target.ok) return { rejected: reject(target.message) };
        const tool = findToolOnServer(target.serverInfo, rawToolName, true, true);
        if (!tool) {
          return {
            rejected: reject(
              `Tool '${rawToolName}' is not available on route member '${target.synonym}'`,
            ),
          };
        }
        return { serverInfo: target.serverInfo, synonym: target.synonym, tool };
      };

      const selected = resolve();
      if (selected.rejected) return selected;
      calledRoute = { name: routeInfo.name, tool: routeTool };
      logger.log('Routing tool call via X-MCP-Route', {
        routeServer: routeInfo.name,
        routeSynonym: selected.synonym,
        realServer: selected.serverInfo.name,
        toolName: rawToolName,
      });
      return {
        ...selected,
        // The member's own hidden parameters are removed later, at dispatch.
        visibleArguments: <T>(args: T): T => withoutHiddenArguments(routeInfo, rawToolName, args),
        // Waking a member may reveal a different version or tool list than the cached one.
        recheck: async () => {
          await refreshRouteServer?.(routeInfo);
          return resolve().rejected;
        },
      };
    };

    const reserveHostedIfNeeded = async (serverName: string, toolName: string, target?: Tool) => {
      const policy = await getToolPolicy(group, extra?.policyGroupId);
      const decision =
        typeof policy.authorizeAsync === 'function'
          ? await policy.authorizeAsync(serverName, toolName, false, 'tool.invoke')
          : policy.authorize(serverName, toolName);
      policyAudit = { ...decision, serverId: policy.serverId(serverName), groupId: policy.groupId };
      logger.log('Tool policy decision', {
        username,
        callerId: keyId,
        server: serverName,
        tool: toolName,
        ...policyAudit,
      });
      if (decision.decision === 'deny') {
        throw new ToolUnavailableError(`Tool not available: ${toolName}`, decision.reason);
      }
      const hostedAuth = requestContextService.getHostedAuthContext();
      assertHostedToolAllowed(hostedAuth, serverName, toolName);
      if (form && target) {
        // Check live access on every reply without reserving credits or invoking the tool again.
        const runtime = getServerByName(serverName);
        const generation = runtime?.runtimeGeneration;
        form.authorize = async () => {
          if (!runtime || getServerByName(serverName) !== runtime || runtime.runtimeGeneration !== generation) {
            return false;
          }
          const lookup = getGroupLookupName(group);
          const { filteredServerInfos, serverConfigsByName } =
            await getFilteredServerInfosForGroup(lookup);
          const scopedName = calledRoute?.name ?? serverName;
          const scopedInfo = filteredServerInfos.find((info) => info.name === scopedName);
          if (!scopedInfo) return false;
          const scopedConfig = serverConfigsByName.get(scopedName);
          if (
            calledRoute &&
            !(await canStillUseRoute(scopedInfo, calledRoute.tool, serverName, scopedConfig))
          ) {
            return false;
          }
          const enabled = await filterToolsByConfig(serverName, [target]);
          // A group lists the route, not its members, so its tool filter was applied above.
          const visible = calledRoute
            ? enabled
            : await filterToolsByGroup(lookup, serverName, enabled, scopedConfig);
          if (!visible.length) return false;
          const current = await getToolPolicy(group, extra?.policyGroupId);
          const check = current.authorizeAsync
            ? await current.authorizeAsync(serverName, toolName, false, 'tool.invoke')
            : current.authorize(serverName, toolName);
          assertHostedToolAllowed(
            requestContextService.getHostedAuthContext(),
            serverName,
            toolName,
          );
          return (
            check.decision !== 'deny' && current.serverId(serverName) === policyAudit?.serverId
          );
        };
      }
      hostedReservation = await reserveHostedToolCall(hostedAuth, serverName, toolName);
    };

    const settleHostedIfNeeded = async (input: {
      success: boolean;
      requestContent?: unknown;
      responseContent?: unknown;
    }) => {
      const reservation = hostedReservation;
      hostedReservation = null;
      await settleHostedToolCall(reservation, {
        success: input.success,
        latencyMs: Date.now() - startTime,
        requestContent: input.requestContent,
        responseContent: input.responseContent,
      });
    };

    try {
      appsRouteContext = await getMcpAppsRouteContext(sessionId, group);

      const lookupRoute = getGroupLookupName(group);
      // Direct routes own their listed raw names, even when a tool is disabled.
      const upstreamOwnsMetaName =
        SMART_ROUTING_META_TOOL_NAMES.has(request.params.name) &&
        !!lookupRoute &&
        !isSmartRoutingGroup(group) &&
        !(await findRouteGroup(lookupRoute)) &&
        getVisibleServerByName(lookupRoute)?.tools.some(
          (tool) => normalizeToolNameForServer(lookupRoute, tool.name) === request.params.name,
        );

      // Special handling for smart routing tools (only on $smart / $smart/<group> routes)
      if (
        !upstreamOwnsMetaName &&
        isSmartRoutingGroup(group) &&
        request.params.name === 'search_tools'
      ) {
        const { query, limit = 10, tags, servers } = request.params.arguments || {};
        // Hub built-ins are not in the vector index, so a $smart client would
        // never discover the staging tools from search alone (#1056 PR3).
        const { tools: stagingTools, annotateTool } = await withStagingTools(group, [], extra);
        const searchOptions =
          tags !== undefined || servers !== undefined
            ? {
                ...(tags !== undefined ? { tags } : {}),
                ...(servers !== undefined ? { servers } : {}),
              }
            : undefined;
        const result = searchOptions
          ? annotateTool
            ? await handleSearchToolsRequest(
                query,
                limit,
                sessionId,
                group,
                searchOptions,
                annotateTool,
              )
            : await handleSearchToolsRequest(query, limit, sessionId, group, searchOptions)
          : annotateTool
            ? await handleSearchToolsRequest(query, limit, sessionId, group, annotateTool)
            : await handleSearchToolsRequest(query, limit, sessionId, group);
        const hasExplicitFilter =
          normalizeTagList(tags).length > 0 ||
          (Array.isArray(servers) &&
            servers.some((s) => typeof s === 'string' && s.trim().length > 0));
        if (hasExplicitFilter || stagingTools.length === 0) return result;
        return appendStagingToolsToSearchResult(result, stagingTools);
      }

      // Special handling for describe_tool (progressive disclosure mode, $smart routes only)
      if (!upstreamOwnsMetaName && isSmartRoutingGroup(group) && request.params.name === 'describe_tool') {
        const { toolName } = request.params.arguments || {};
        if (!isReservedStagingName(toolName)) {
          const { annotateTool } = await withStagingTools(group, [], extra);
          if (annotateTool) {
            return await handleDescribeToolRequest(toolName, sessionId, group, annotateTool);
          }
        }
        return await handleDescribeToolRequest(toolName, sessionId, group);
      }

      // Special handling for Code Mode (execute_code / execute_code_read) on $smart routes
      if (!upstreamOwnsMetaName && CODE_MODE_TOOL_NAMES.has(request.params.name)) {
        if (!isSmartRoutingGroup(group)) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: {
                    kind: 'disabled',
                    message: 'Code Mode is only available on $smart and $smart/<group> routes.',
                  },
                }),
              },
            ],
          };
        }
        const readOnly = request.params.name === 'execute_code_read';
        const codeModeExtra = {
          ...extra,
          codeModeSkipCompression: true,
          codeModeReadOnly: readOnly,
          mcpReq: extra?.mcpReq
            ? {
                ...extra.mcpReq,
                send: () =>
                  Promise.reject(
                    new CodeSandboxError(
                      'elicitation_unsupported',
                      'Elicitation requests are not supported while running code mode',
                    ),
                  ),
              }
            : undefined,
        };
        const result = await handleExecuteCodeRequest(
          {
            code: request.params.arguments?.code,
            readOnly,
          },
          {
            group,
            searchTools: (query, limit, options) => {
              const runSearch = () =>
                options?.tags !== undefined || options?.servers !== undefined
                  ? handleSearchToolsRequest(query, limit, sessionId, group, options)
                  : handleSearchToolsRequest(query, limit, sessionId, group);
              return typeof requestContextService.runWithFreshAuthorizationMemo === 'function'
                ? requestContextService.runWithFreshAuthorizationMemo(runSearch)
                : runSearch();
            },
            callTool: (toolName, args) => {
              const runCall = () =>
                dispatchCodeModeToolCall(
                  {
                    ...request,
                    params: {
                      name: 'call_tool',
                      arguments: { toolName, arguments: args },
                    },
                  },
                  codeModeExtra,
                );
              return typeof requestContextService.runWithFreshAuthorizationMemo === 'function'
                ? requestContextService.runWithFreshAuthorizationMemo(runCall)
                : runCall();
            },
            // A nested `describe_tool` through the same dispatch as a client's own, so the
            // route scope, tool policies (tool.discover) and hidden parameters all apply.
            describeTool: (toolName) => {
              const runDescribe = () =>
                dispatchCodeModeToolCall(
                  {
                    ...request,
                    params: { name: 'describe_tool', arguments: { toolName } },
                  },
                  codeModeExtra,
                );
              return typeof requestContextService.runWithFreshAuthorizationMemo === 'function'
                ? requestContextService.runWithFreshAuthorizationMemo(runDescribe)
                : runDescribe();
            },
            resolveToolMetadata: (toolName) => {
              const runResolve = async () => {
                if (getGroupLookupName(group)) {
                  const resolved = await resolveToolInGroup(group, toolName, appsRouteContext);
                  return resolved?.tool;
                }
                const matchedServer = getVisibleServerInfos().find(
                  (serverInfo) =>
                    serverInfo.enabled !== false &&
                    (serverInfo.status === 'connected' || serverInfo.config?.startOnDemand === true) &&
                    serverInfo.tools.some((candidate) => candidate.name === toolName),
                );
                return matchedServer ? findToolOnServer(matchedServer, toolName, false) : undefined;
              };
              return typeof requestContextService.runWithFreshAuthorizationMemo === 'function'
                ? requestContextService.runWithFreshAuthorizationMemo(runResolve)
                : runResolve();
            },
          },
        );
        const duration = Date.now() - startTime;
        await activityLogger.logToolCall({
          server: 'mcphub',
          tool: request.params.name,
          duration,
          status: result?.isError ? 'error' : 'success',
          input: request.params.arguments,
          output: result,
          group,
          username,
          keyId,
          keyName,
          sourceIp,
          errorMessage: result?.isError ? 'Code mode execution returned error' : undefined,
        });
        return result;
      }

      // Special handling for call_tool
      if (!upstreamOwnsMetaName && request.params.name === 'call_tool') {
        const { toolName } = request.params.arguments || {};
        if (!toolName) {
          throw new Error('toolName parameter is required');
        }

        let { arguments: toolArgs } = request.params.arguments || {};
        // Preserve legacy raw aggregate calls; explicit routes use the shared
        // resolver so cached names still obey group filtering.
        const singleServerAppsRoute = !getGroupLookupName(group) && !!appsRouteContext.serverInfo;
        const resolveCallToolTarget = async (): Promise<{
          serverInfo: ServerInfo | undefined;
          toolName: string;
          tool: Tool | undefined;
        }> => {
          if (singleServerAppsRoute) {
            const info = appsRouteContext.serverInfo;
            return {
              serverInfo: info,
              toolName,
              tool: info ? findToolOnServer(info, toolName, true) : undefined,
            };
          }
          if (extra && extra.server) {
            const info = getVisibleServerByName(extra.server);
            return {
              serverInfo: info,
              toolName,
              tool: info ? findToolOnServer(info, toolName, false) : undefined,
            };
          }
          if (getGroupLookupName(group)) {
            const groupTool = await resolveToolInGroup(group, toolName, appsRouteContext);
            if (groupTool) {
              return {
                serverInfo: groupTool.serverInfo,
                toolName: groupTool.toolName,
                tool: groupTool.tool,
              };
            }
            return { serverInfo: undefined, toolName, tool: undefined };
          }
          // Find the first server that has this tool.
          // On-demand servers may be sleeping (disconnected) but still advertise
          // their cached tool list — include them as candidates.
          const matchedServer = getVisibleServerInfos().find(
            (serverInfo) =>
              serverInfo.enabled !== false &&
              (serverInfo.status === 'connected' || serverInfo.config?.startOnDemand === true) &&
              serverInfo.tools.some((tool) => tool.name === toolName),
          );
          return {
            serverInfo: matchedServer,
            toolName,
            tool: matchedServer ? findToolOnServer(matchedServer, toolName, false) : undefined,
          };
        };

        let {
          serverInfo: targetServerInfo,
          toolName: targetToolName,
          tool: targetTool,
        } = await resolveCallToolTarget();

        if (!targetServerInfo || !targetTool) {
          const candidate = await findOnDemandDiscoveryCandidate({
            toolName,
            group,
            appsRouteContext,
            explicitServerName: extra?.server,
          });
          if (candidate) {
            releaseOnDemandToolCall = beginOnDemandToolCall(candidate);
            await wakeOnDemandServer(candidate);
            ({
              serverInfo: targetServerInfo,
              toolName: targetToolName,
              tool: targetTool,
            } = await resolveCallToolTarget());
          }
        }

        let failedRoute: string | undefined;
        if (!targetServerInfo || !targetTool) {
          // A route projects its primary's tools, so a recovered primary needs a second lookup.
          const routes = await refreshRoutesInScope();
          if (routes.length > 0) {
            ({
              serverInfo: targetServerInfo,
              toolName: targetToolName,
              tool: targetTool,
            } = await resolveCallToolTarget());
            failedRoute = describeFailedRoute(routes, toolName);
          }
        }

        if (!targetServerInfo || !targetTool) {
          if (failedRoute) {
            return { content: [{ type: 'text', text: failedRoute }], isError: true };
          }
          throw new ToolUnavailableError(
            `Tool not available: ${toolName}`,
            classifyUnavailableReason(toolName),
          );
        }

        let recheckRoute: (() => Promise<unknown>) | undefined;
        if (isRouteServerInfo(targetServerInfo)) {
          const member = await selectRouteMember(targetServerInfo, targetTool);
          if (member.rejected) return member.rejected;
          toolArgs = member.visibleArguments(toolArgs);
          recheckRoute = member.recheck;
          targetServerInfo = member.serverInfo;
          targetTool = member.tool;
          targetToolName = member.tool.name;
        }

        setMetricsServer(targetServerInfo.name);
        attributeToolCallLogs(
          targetServerInfo.name,
          normalizeToolNameForServer(targetServerInfo.name, targetTool.name),
        );

        // If the target is an on-demand server that is not yet running, wake it up now.
        // Concurrent callers are serialised via ensureServerReady's singleton promise.
        releaseOnDemandToolCall ??= beginOnDemandToolCall(targetServerInfo);
        if (targetServerInfo.config?.startOnDemand && targetServerInfo.status !== 'connected') {
          await ensureServerReady(targetServerInfo);
          // Re-read status from the mutated serverInfo after async spawn
          // Routing may have captured a tool from the persisted directory before wake.
          targetTool = undefined;
          const freshStatus = (targetServerInfo as ServerInfo).status;
          if (freshStatus !== 'connected') {
            throw new Error(
              `Failed to start on-demand server '${targetServerInfo.name}' — check server logs`,
            );
          }
          const rejected = await recheckRoute?.();
          if (rejected) return rejected;
        }

        // Record activity timestamp for on-demand servers
        targetServerInfo.lastUsedAt = Date.now();

        // Check if the tool exists on the server
        const tool =
          targetTool ?? findToolOnServer(targetServerInfo, targetToolName, singleServerAppsRoute);
        if (!tool) {
          throw new ToolUnavailableError(`Tool not available: ${toolName}`, 'tool-not-found');
        }
        assertToolAvailableForRoute(tool, appsRouteContext);
        if (extra?.codeModeReadOnly === true && !isToolReadOnly(tool)) {
          throw new CodeSandboxError(
            'readonly_violation',
            `Tool '${toolName}' is not permitted in execute_code_read (requires readOnlyHint: true and destructiveHint !== true)`,
          );
        }

        // Handle OpenAPI servers differently
        if (targetServerInfo.openApiClient) {
          // For OpenAPI servers, use the OpenAPI client
          const openApiClient = targetServerInfo.openApiClient;

          // Use toolArgs if it has properties, otherwise fallback to request.params.arguments
          const finalArgs = toolArgs && typeof toolArgs === 'object' ? toolArgs : {};

          logger.log('Invoking OpenAPI tool', {
            toolName: targetToolName,
            serverName: targetServerInfo.name,
            arguments: summarizeArgumentsForLogging(finalArgs),
          });

          // Remove server prefix from tool name if present
          const cleanToolName = normalizeToolNameForServer(targetServerInfo.name, tool.name);

          // Extract passthrough headers from extra or request context
          let passthroughHeaders: Record<string, string> | undefined;
          let requestHeaders: Record<string, string | string[] | undefined> | null = null;

          // Try to get headers from extra parameter first (if available)
          if (extra?.headers) {
            requestHeaders = extra.headers;
          } else {
            // Fallback to request context service
            const requestContextService = RequestContextService.getInstance();
            requestHeaders = requestContextService.getHeaders();
          }

          if (requestHeaders && targetServerInfo.config?.openapi?.passthroughHeaders) {
            passthroughHeaders = {};
            for (const entry of targetServerInfo.config.openapi.passthroughHeaders) {
              if (!isSafePassthroughHeader(entry)) continue;
              const headerName = parsePassthroughHeader(entry).source;
              // Handle different header name cases (Express normalizes headers to lowercase)
              const headerValue =
                requestHeaders[headerName] || requestHeaders[headerName.toLowerCase()];
              if (headerValue) {
                passthroughHeaders[headerName] = Array.isArray(headerValue)
                  ? headerValue[0]
                  : String(headerValue);
              }
            }
          }

          const stateId = targetServerInfo.config?.openapi?.cookieSession
            ? getToolStateId(targetServerInfo, cookieSessionId)
            : cookieSessionId;
          if (targetServerInfo.config?.openapi?.cookieSession && !stateId) {
            throw new Error(
              `OpenAPI server '${targetServerInfo.name}' requires cookie-session state and is not yet available on stateless MCP requests`,
            );
          }

          await reserveHostedIfNeeded(targetServerInfo.name, cleanToolName);
          const result = await openApiClient.callTool(
            cleanToolName,
            withoutHiddenArguments(targetServerInfo, cleanToolName, finalArgs),
            passthroughHeaders,
            false,
            stateId,
          );
          const auditableResult = summarizeOpenApiResultForAudit(result);
          await settleHostedIfNeeded({
            success: true,
            requestContent: finalArgs,
            responseContent: auditableResult,
          });

          logger.log('OpenAPI tool invocation result', {
            serverName: targetServerInfo.name,
            toolName: cleanToolName,
            result: summarizeToolResultForLogging(auditableResult),
          });

          // Log successful activity
          const duration = Date.now() - startTime;
          await activityLogger.logToolCall({
            policy: policyAudit,
            server: targetServerInfo.name,
            tool: cleanToolName,
            duration,
            status: 'success',
            input: finalArgs,
            output: auditableResult,
            group,
            username,
            keyId,
            keyName,
            sourceIp,
            hasCredentialTemplate: hasPersonalAuthentication(targetServerInfo.config),
          });

          const wrappedOpenApiResult = formatOpenApiToolResult(result);
          if (extra?.codeModeSkipCompression === true) {
            return wrappedOpenApiResult;
          }
          return await maybeCompressToolResult(wrappedOpenApiResult, {
            serverName: targetServerInfo.name,
            toolName: cleanToolName,
            group,
            disableResultCompression: getServerToolConfig(targetServerInfo, tool)
              ?.disableResultCompression,
          });
        }

        // Handle GraphQL servers: the client returns the raw response body and
        // flags a GraphQL `errors` array, so a partial result is reported as an
        // error instead of being mistaken for success (#1657).
        if (targetServerInfo.graphqlClient) {
          const cleanToolName = normalizeToolNameForServer(targetServerInfo.name, tool.name);
          const finalArgs = toolArgs && typeof toolArgs === 'object' ? toolArgs : {};

          logger.log('Invoking GraphQL tool', {
            toolName: cleanToolName,
            serverName: targetServerInfo.name,
            arguments: summarizeArgumentsForLogging(finalArgs),
          });

          let passthroughHeaders: Record<string, string> | undefined;
          const requestHeaders = extra?.headers
            ? extra.headers
            : RequestContextService.getInstance().getHeaders();

          if (requestHeaders && targetServerInfo.config?.graphql?.passthroughHeaders) {
            passthroughHeaders = {};
            for (const entry of targetServerInfo.config.graphql.passthroughHeaders) {
              if (!isSafePassthroughHeader(entry)) continue;
              const headerName = parsePassthroughHeader(entry).source;
              const headerValue =
                requestHeaders[headerName] || requestHeaders[headerName.toLowerCase()];
              if (headerValue) {
                passthroughHeaders[headerName] = Array.isArray(headerValue)
                  ? headerValue[0]
                  : String(headerValue);
              }
            }
          }

          await reserveHostedIfNeeded(targetServerInfo.name, cleanToolName);
          const result = await targetServerInfo.graphqlClient.callTool(
            cleanToolName,
            withoutHiddenArguments(targetServerInfo, cleanToolName, finalArgs),
            passthroughHeaders,
          );
          await settleHostedIfNeeded({
            success: true,
            requestContent: finalArgs,
            responseContent: result.body,
          });

          logger.log('GraphQL tool invocation result', {
            serverName: targetServerInfo.name,
            toolName: cleanToolName,
            result: summarizeToolResultForLogging(result.body),
          });

          const duration = Date.now() - startTime;
          await activityLogger.logToolCall({
            policy: policyAudit,
            server: targetServerInfo.name,
            tool: cleanToolName,
            duration,
            status: result.hasErrors ? 'error' : 'success',
            input: finalArgs,
            output: result.body,
            group,
            username,
            keyId,
            keyName,
            sourceIp,
            hasCredentialTemplate: hasPersonalAuthentication(targetServerInfo.config),
          });

          const wrappedGraphQLResult = {
            content: [{ type: 'text', text: JSON.stringify(result.body) }],
            ...(result.hasErrors ? { isError: true } : {}),
          };
          if (extra?.codeModeSkipCompression === true) {
            return wrappedGraphQLResult;
          }
          return await maybeCompressToolResult(wrappedGraphQLResult, {
            serverName: targetServerInfo.name,
            toolName: cleanToolName,
            group,
            disableResultCompression: getServerToolConfig(targetServerInfo, tool)
              ?.disableResultCompression,
          });
        }

        // Call the tool on the target server (MCP servers)
        // For servers with perSessionClient: true, use a per-session dedicated client
        let isolatedCtx: IsolatedClientContext | undefined;
        if (
          targetServerInfo.config?.perSessionClient &&
          !requiresRequestCredentials(targetServerInfo.config) &&
          !targetServerInfo.requestScoped
        ) {
          const stateId = getToolStateId(targetServerInfo, sessionId);
          if (!stateId) {
            throw new Error(
              `Server '${targetServerInfo.name}' requires per-session client isolation and is not yet available on stateless MCP requests`,
            );
          }
          const isolated = await getOrCreateIsolatedClient(
            stateId,
            targetServerInfo,
            form ?? getLiveDownstream(),
          );
          isolatedCtx = {
            sessionId: stateId,
            client: isolated.client,
            transport: isolated.transport,
          };
        } else if (!targetServerInfo.client) {
          throw new Error(`Client not found for server: ${targetServerInfo.name}`);
        }

        // Use toolArgs if it has properties, otherwise fallback to request.params.arguments
        const finalArgs = toolArgs && typeof toolArgs === 'object' ? toolArgs : {};

        logger.log('Invoking tool', {
          toolName: targetToolName,
          serverName: targetServerInfo.name,
          arguments: summarizeArgumentsForLogging(finalArgs),
          perSessionClient: !!targetServerInfo.config?.perSessionClient,
        });

        const cleanToolName = normalizeToolNameForServer(targetServerInfo.name, tool.name);
        await reserveHostedIfNeeded(targetServerInfo.name, cleanToolName, tool);
        const result = await callToolWithReconnect(
          targetServerInfo,
          {
            name: cleanToolName,
            arguments: finalArgs,
          },
          targetServerInfo.options || {},
          1,
          isolatedCtx,
          extra,
          getElicitationTarget(),
        );
        await settleHostedIfNeeded({
          success: !result.isError,
          requestContent: finalArgs,
          responseContent: result,
        });

        logger.log('Tool invocation result', {
          serverName: targetServerInfo.name,
          toolName: cleanToolName,
          result: summarizeToolResultForLogging(result),
        });

        // Log successful activity
        const duration = Date.now() - startTime;
        await activityLogger.logToolCall({
          policy: policyAudit,
          server: targetServerInfo.name,
          tool: cleanToolName,
          duration,
          status: result.isError ? 'error' : 'success',
          input: finalArgs,
          output: result,
          group,
          username,
          keyId,
          keyName,
          sourceIp,
          hasCredentialTemplate: hasPersonalAuthentication(targetServerInfo.config),
          requestScoped: Boolean(
            targetServerInfo.requestScoped || isRequestScopedTarget(targetServerInfo.config),
          ),
          // A nested call forwards its inner arguments, which may carry a ref.
          suppressPayload: result.resultType === 'task' || containsStagingRef(finalArgs),
          errorMessage: result.isError ? 'Tool returned error response' : undefined,
        });

        if (extra?.codeModeSkipCompression === true) {
          return result;
        }
        return await maybeCompressToolResult(result, {
          serverName: targetServerInfo.name,
          toolName: cleanToolName,
          group,
          disableResultCompression: getServerToolConfig(targetServerInfo, tool)
            ?.disableResultCompression,
        });
      }

      // Regular tool handling
      const lookupGroup = getGroupLookupName(group);
      // Explicit routes share name resolution and group filtering regardless of
      // Apps support; keep legacy raw aggregate calls compatible.
      const singleServerAppsRoute = !getGroupLookupName(group) && !!appsRouteContext.serverInfo;
      const resolveRegularTool = async () => {
        const resolvedGroupTool =
          !singleServerAppsRoute && lookupGroup
            ? await resolveToolInGroup(group, request.params.name, appsRouteContext)
            : undefined;
        const resolvedServerInfo = singleServerAppsRoute
          ? appsRouteContext.serverInfo
          : (resolvedGroupTool?.serverInfo ??
            (lookupGroup ? undefined : getServerByTool(request.params.name)));
        const resolvedRouteToolName = resolvedGroupTool?.toolName ?? request.params.name;
        const resolvedTool =
          resolvedGroupTool?.tool ??
          (resolvedServerInfo
            ? findToolOnServer(resolvedServerInfo, resolvedRouteToolName, singleServerAppsRoute)
            : undefined);
        return {
          serverInfo: resolvedServerInfo,
          routeToolName: resolvedRouteToolName,
          tool: resolvedTool,
        };
      };

      let { serverInfo, routeToolName, tool } = await resolveRegularTool();
      if (!serverInfo || !tool) {
        const candidate = await findOnDemandDiscoveryCandidate({
          toolName: request.params.name,
          group,
          appsRouteContext,
        });
        if (candidate) {
          releaseOnDemandToolCall = beginOnDemandToolCall(candidate);
          await wakeOnDemandServer(candidate);
          ({ serverInfo, routeToolName, tool } = await resolveRegularTool());
        }
      }
      let failedRoute: string | undefined;
      if (!serverInfo || !tool) {
        // A route projects its primary's tools, so a recovered primary needs a second lookup.
        const routes = await refreshRoutesInScope();
        if (routes.length > 0) {
          ({ serverInfo, routeToolName, tool } = await resolveRegularTool());
          failedRoute = describeFailedRoute(routes, request.params.name);
        }
      }
      if (!serverInfo || !tool) {
        if (failedRoute) {
          return { content: [{ type: 'text', text: failedRoute }], isError: true };
        }
        throw new ToolUnavailableError(
          `Tool not available: ${request.params.name}`,
          classifyUnavailableReason(request.params.name),
        );
      }

      let recheckRoute: (() => Promise<unknown>) | undefined;
      if (isRouteServerInfo(serverInfo)) {
        const member = await selectRouteMember(serverInfo, tool);
        if (member.rejected) return member.rejected;
        request = {
          ...request,
          params: {
            ...request.params,
            arguments: member.visibleArguments(request.params.arguments),
          },
        };
        recheckRoute = member.recheck;
        serverInfo = member.serverInfo;
        tool = member.tool;
        routeToolName = member.tool.name;
      }

      assertToolAvailableForRoute(tool, appsRouteContext);
      setMetricsServer(serverInfo.name);
      attributeToolCallLogs(
        serverInfo.name,
        normalizeToolNameForServer(serverInfo.name, tool.name),
      );

      // Wake the on-demand server before invoking the tool. It may be asleep with
      // a cached tool list (visible above) but no live client. Mirrors the
      // $smart call_tool path. See #1029.
      releaseOnDemandToolCall ??= beginOnDemandToolCall(serverInfo);
      if (serverInfo.config?.startOnDemand && serverInfo.status !== 'connected') {
        await ensureServerReady(serverInfo);
        const rejected = await recheckRoute?.();
        if (rejected) return rejected;
        tool = findToolOnServer(serverInfo, routeToolName, singleServerAppsRoute);
        if (!tool)
          throw new ToolUnavailableError(
            `Tool not available: ${request.params.name}`,
            'tool-not-found',
          );
        assertToolAvailableForRoute(tool, appsRouteContext);
      }
      serverInfo.lastUsedAt = Date.now();

      // Handle OpenAPI servers differently
      if (serverInfo.openApiClient) {
        // For OpenAPI servers, use the OpenAPI client
        const openApiClient = serverInfo.openApiClient;

        // Remove server prefix from tool name if present
        const cleanToolName = normalizeToolNameForServer(serverInfo.name, tool.name);

        logger.log('Invoking OpenAPI tool', {
          toolName: cleanToolName,
          serverName: serverInfo.name,
          arguments: summarizeArgumentsForLogging(request.params.arguments),
        });

        // Extract passthrough headers from extra or request context
        let passthroughHeaders: Record<string, string> | undefined;
        let requestHeaders: Record<string, string | string[] | undefined> | null = null;

        // Try to get headers from extra parameter first (if available)
        if (extra?.headers) {
          requestHeaders = extra.headers;
        } else {
          // Fallback to request context service
          const requestContextService = RequestContextService.getInstance();
          requestHeaders = requestContextService.getHeaders();
        }

        if (requestHeaders && serverInfo.config?.openapi?.passthroughHeaders) {
          passthroughHeaders = {};
          for (const entry of serverInfo.config.openapi.passthroughHeaders) {
            if (!isSafePassthroughHeader(entry)) continue;
            const headerName = parsePassthroughHeader(entry).source;
            // Handle different header name cases (Express normalizes headers to lowercase)
            const headerValue =
              requestHeaders[headerName] || requestHeaders[headerName.toLowerCase()];
            if (headerValue) {
              passthroughHeaders[headerName] = Array.isArray(headerValue)
                ? headerValue[0]
                : String(headerValue);
            }
          }
        }

        const finalArgs = request.params.arguments || {};
        const stateId = serverInfo.config?.openapi?.cookieSession
          ? getToolStateId(serverInfo, cookieSessionId)
          : cookieSessionId;
        if (serverInfo.config?.openapi?.cookieSession && !stateId) {
          throw new Error(
            `OpenAPI server '${serverInfo.name}' requires cookie-session state and is not yet available on stateless MCP requests`,
          );
        }

        await reserveHostedIfNeeded(serverInfo.name, cleanToolName);
        const result = await openApiClient.callTool(
          cleanToolName,
          withoutHiddenArguments(serverInfo, cleanToolName, finalArgs),
          passthroughHeaders,
          false,
          stateId,
        );
        const auditableResult = summarizeOpenApiResultForAudit(result);
        await settleHostedIfNeeded({
          success: true,
          requestContent: finalArgs,
          responseContent: auditableResult,
        });

        logger.log('OpenAPI tool invocation result', {
          serverName: serverInfo.name,
          toolName: cleanToolName,
          result: summarizeToolResultForLogging(auditableResult),
        });

        // Log successful activity
        const duration = Date.now() - startTime;
        await activityLogger.logToolCall({
          policy: policyAudit,
          server: serverInfo.name,
          tool: cleanToolName,
          duration,
          status: 'success',
          input: request.params.arguments,
          output: auditableResult,
          group,
          username,
          keyId,
          keyName,
          sourceIp,
          hasCredentialTemplate: hasPersonalAuthentication(serverInfo.config),
        });

        return await maybeCompressToolResult(
          formatOpenApiToolResult(result),
          {
            serverName: serverInfo.name,
            toolName: cleanToolName,
            group,
            disableResultCompression: getServerToolConfig(serverInfo, tool)?.disableResultCompression,
          },
        );
      }

      // Handle GraphQL servers: the raw response body is returned and a GraphQL
      // `errors` array marks the result as an error (#1657).
      if (serverInfo.graphqlClient) {
        const cleanToolName = normalizeToolNameForServer(serverInfo.name, tool.name);
        const finalArgs = request.params.arguments || {};

        logger.log('Invoking GraphQL tool', {
          toolName: cleanToolName,
          serverName: serverInfo.name,
          arguments: summarizeArgumentsForLogging(finalArgs),
        });

        let passthroughHeaders: Record<string, string> | undefined;
        const requestHeaders = extra?.headers
          ? extra.headers
          : RequestContextService.getInstance().getHeaders();

        if (requestHeaders && serverInfo.config?.graphql?.passthroughHeaders) {
          passthroughHeaders = {};
          for (const entry of serverInfo.config.graphql.passthroughHeaders) {
            if (!isSafePassthroughHeader(entry)) continue;
            const headerName = parsePassthroughHeader(entry).source;
            const headerValue =
              requestHeaders[headerName] || requestHeaders[headerName.toLowerCase()];
            if (headerValue) {
              passthroughHeaders[headerName] = Array.isArray(headerValue)
                ? headerValue[0]
                : String(headerValue);
            }
          }
        }

        await reserveHostedIfNeeded(serverInfo.name, cleanToolName);
        const result = await serverInfo.graphqlClient.callTool(
          cleanToolName,
          withoutHiddenArguments(serverInfo, cleanToolName, finalArgs),
          passthroughHeaders,
        );
        await settleHostedIfNeeded({
          success: true,
          requestContent: finalArgs,
          responseContent: result.body,
        });

        logger.log('GraphQL tool invocation result', {
          serverName: serverInfo.name,
          toolName: cleanToolName,
          result: summarizeToolResultForLogging(result.body),
        });

        const duration = Date.now() - startTime;
        await activityLogger.logToolCall({
          policy: policyAudit,
          server: serverInfo.name,
          tool: cleanToolName,
          duration,
          status: result.hasErrors ? 'error' : 'success',
          input: request.params.arguments,
          output: result.body,
          group,
          username,
          keyId,
          keyName,
          sourceIp,
          hasCredentialTemplate: hasPersonalAuthentication(serverInfo.config),
        });

        return await maybeCompressToolResult(
          {
            content: [{ type: 'text', text: JSON.stringify(result.body) }],
            ...(result.hasErrors ? { isError: true } : {}),
          },
          {
            serverName: serverInfo.name,
            toolName: cleanToolName,
            group,
            disableResultCompression: getServerToolConfig(serverInfo, tool)?.disableResultCompression,
          },
        );
      }

      // Handle MCP servers
      // For servers with perSessionClient: true, use a per-session dedicated client
      let isolatedCtx: IsolatedClientContext | undefined;
      if (
        serverInfo.config?.perSessionClient &&
        !requiresRequestCredentials(serverInfo.config) &&
        !serverInfo.requestScoped
      ) {
        const stateId = getToolStateId(serverInfo, sessionId);
        if (!stateId) {
          throw new Error(
            `Server '${serverInfo.name}' requires per-session client isolation and is not yet available on stateless MCP requests`,
          );
        }
        const isolated = await getOrCreateIsolatedClient(
          stateId,
          serverInfo,
          form ?? getLiveDownstream(),
        );
        isolatedCtx = {
          sessionId: stateId,
          client: isolated.client,
          transport: isolated.transport,
        };
      } else if (!serverInfo.client) {
        throw new Error(`Client not found for server: ${serverInfo.name}`);
      }

      const cleanToolName = normalizeToolNameForServer(serverInfo.name, tool.name);
      await reserveHostedIfNeeded(serverInfo.name, cleanToolName, tool);
      const result = await callToolWithReconnect(
        serverInfo,
        { ...request.params, name: cleanToolName },
        serverInfo.options || {},
        1,
        isolatedCtx,
        extra,
        getElicitationTarget(),
      );
      await settleHostedIfNeeded({
        success: !result.isError,
        requestContent: request.params.arguments,
        responseContent: result,
      });
      logger.log('Tool call result', {
        serverName: serverInfo.name,
        toolName: cleanToolName,
        result: summarizeToolResultForLogging(result),
      });

      // Log successful activity. A staged call carries refs and staging paths;
      // the payload is suppressed (the ref is a download capability).
      const duration = Date.now() - startTime;
      await activityLogger.logToolCall({
        policy: policyAudit,
        server: serverInfo.name,
        tool: cleanToolName,
        duration,
        status: result.isError ? 'error' : 'success',
        input: request.params.arguments,
        output: result,
        group,
        username,
        keyId,
        keyName,
        sourceIp,
        hasCredentialTemplate: hasPersonalAuthentication(serverInfo.config),
        requestScoped: Boolean(
          serverInfo.requestScoped || isRequestScopedTarget(serverInfo.config),
        ),
        // A staged call carries refs and staging paths; the ref is a download
        // capability, so it never enters the activity record.
        suppressPayload: result.resultType === 'task' || containsStagingRef(request.params.arguments),
        errorMessage: result.isError ? 'Tool returned error response' : undefined,
      });

      return await maybeCompressToolResult(result, {
        serverName: serverInfo.name,
        toolName: cleanToolName,
        group,
        disableResultCompression: getServerToolConfig(serverInfo, tool)?.disableResultCompression,
      });
    } catch (error) {
      const unavailable =
        error instanceof ToolUnavailableError
          ? { message: error.message, reason: error.reason }
          : undefined;
      const activityToolName = getActivityToolNameFromRequest(request);
      logger.error('Error handling CallToolRequest', {
        group,
        username,
        callerId: keyId,
        callerLabel: keyName,
        toolName: activityToolName,
        ...summarizeErrorForLogging(error),
        ...(unavailable ? { decision: 'deny', reason: unavailable.reason } : {}),
      });

      // Log error activity
      const duration = Date.now() - startTime;
      await settleHostedIfNeeded({
        success: false,
        requestContent: getActivityInputFromToolRequest(request),
        responseContent: { error: formatErrorForLogging(error) },
      });
      const serverInfo =
        (typeof extra?.server === 'string' ? getServerByName(extra.server) : undefined) ||
        getServerByTool(activityToolName);
      const cleanToolName = stripToolServerPrefix(activityToolName, serverInfo?.name);

      await activityLogger.logToolCall({
        policy:
          policyAudit ??
          (unavailable ? { decision: 'deny', reason: unavailable.reason } : undefined),
        server: serverInfo?.name || 'unknown',
        tool: cleanToolName,
        duration,
        status: 'error',
        input: getActivityInputFromToolRequest(request),
        group,
        username,
        keyId,
        keyName,
        sourceIp,
        hasCredentialTemplate: hasPersonalAuthentication(serverInfo?.config),
        requestScoped: Boolean(
          serverInfo?.requestScoped || isRequestScopedTarget(serverInfo?.config),
        ),
        // An error path can still carry a ref (a staging call that failed after
        // rewriting); the payload rule applies to it as well.
        suppressPayload: containsStagingRef(request.params.arguments),
        // The reason is an internal diagnostic; the caller-facing message stays
        // identical for hidden and nonexistent targets.
        errorMessage: unavailable
          ? `${unavailable.message} (reason: ${unavailable.reason})`
          : formatErrorForLogging(error),
      });

      // For unavailable-target errors, surface exactly the unified message (no
      // error-class name, no reason) so hidden vs nonexistent is indistinguishable.
      const safeErrorText = unavailable ? unavailable.message : formatErrorForLogging(error);

      return {
        content: [
          {
            type: 'text',
            text: `Error: ${safeErrorText}`,
          },
        ],
        isError: true,
      };
    } finally {
      clientStateLease?.release();
      releaseOnDemandToolCall?.();
    }
  };

  return {
    handleListToolsRequestImpl,
    handleCallToolRequestImpl: (request: any, extra: any) =>
      withToolCallLogContext(() => handleCallToolRequestImpl(request, extra)),
    resolvePinnedSmartRoutingServers,
  };
};
