import { getToolPolicy } from './toolPolicyService.js';
import type { AuthorizationRouteKind } from './authorization/types.js';
/**
 * Smart Routing Service
 *
 * This service handles the $smart routing functionality, which provides
 * AI-powered tool discovery using vector semantic search.
 */

import { projectGroupToolName, assertValidGroupToolNames } from '../utils/groupToolNames.js';
import { Tool, ServerInfo, IGroupServerConfig } from '../types/index.js';
import type { StagedToolAnnotator } from '../types/mcpRouting.js';
import {
  getGroupServerExposedName,
  getServerConfigsInGroup,
  getServersInGroup,
} from './groupService.js';
import { searchToolsByVector } from './vectorSearchService.js';
import { getSmartRoutingConfig, type SmartRoutingConfig } from '../utils/smartRouting.js';
import {
  DEFAULT_TOOL_DEFINITION_FIELDS,
  type ToolDefinitionField,
} from '../constants/smartRoutingDefaults.js';
import { getGroupDao, getServerDao } from '../dao/index.js';
import { getMcpRequestGroup } from '../utils/mcpRequestGroup.js';
import { isAppOnlyTool } from '../utils/mcpApps.js';
import { canServeToolRequests } from '../utils/serverAvailability.js';
import { getNameSeparator } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { applyHiddenParams, findToolConfig } from '../utils/toolConfig.js';
import { STAGING_TOOL_DEFINITIONS } from './fileStaging/tools.js';
import { buildCodeModeMetaTools } from './codeMode/codeModeService.js';
import { generateToolTypeScriptSignature } from './codeMode/tsSignature.js';
import { normalizeCodeModeConfig, type ResolvedCodeModeConfig } from './codeMode/types.js';

// Reference to serverInfos from mcpService - will be set via init
let serverInfosRef: ServerInfo[] = [];
let getServerInfosFn: () => ServerInfo[] = () => serverInfosRef;
let filterToolsByConfigFn: (serverName: string, tools: Tool[]) => Promise<Tool[]>;
let filterToolsByGroupFn: (
  group: string | undefined,
  serverName: string,
  tools: Tool[],
) => Promise<Tool[]>;

/**
 * Initialize the smart routing service with references to mcpService functions
 */
export const initSmartRoutingService = (
  getServerInfos: () => ServerInfo[],
  filterToolsByConfig: (serverName: string, tools: Tool[]) => Promise<Tool[]>,
  filterToolsByGroup: (
    group: string | undefined,
    serverName: string,
    tools: Tool[],
  ) => Promise<Tool[]>,
) => {
  // Store the getter to avoid stale references while staying ESM-safe
  getServerInfosFn = getServerInfos;
  serverInfosRef = getServerInfos();
  filterToolsByConfigFn = filterToolsByConfig;
  filterToolsByGroupFn = filterToolsByGroup;
};

/**
 * Get current server infos (refreshed each call)
 */
const getServerInfos = (): ServerInfo[] => {
  return getServerInfosFn();
};

/**
 * Helper function to clean $schema field from inputSchema
 */
const cleanInputSchema = (schema: any): any => {
  if (!schema || typeof schema !== 'object') {
    return schema;
  }

  const cleanedSchema = { ...schema };
  delete cleanedSchema.$schema;

  return cleanedSchema;
};

/**
 * The tool as a model sees it in search_tools and describe_tool results: name,
 * description, the cleaned inputSchema and serverName, plus the optional fields
 * the smartRouting.toolDefinitionFields setting selects. Not a spread of the
 * cached tool, which also carries client-facing data such as base64 icons.
 */
const buildModelFacingTool = (
  tool: Tool,
  description: string,
  serverName: string,
  fields: readonly ToolDefinitionField[],
) => ({
  name: tool.name,
  description,
  inputSchema: cleanInputSchema(tool.inputSchema),
  ...Object.fromEntries(
    fields.filter((field) => tool[field] !== undefined).map((field) => [field, tool[field]]),
  ),
  serverName,
});

const getSmartTargetGroup = (group: string | undefined): string | undefined => {
  return group?.startsWith('$smart/') ? group.substring(7) || undefined : undefined;
};

const getScopedTarget = (
  group: string | undefined,
): { targetGroup: string | undefined; allowDirectServer: boolean } => {
  if (!group || group === '$smart') {
    return { targetGroup: undefined, allowDirectServer: false };
  }
  if (group.startsWith('$smart/')) {
    return { targetGroup: group.substring(7) || undefined, allowDirectServer: false };
  }
  return { targetGroup: group, allowDirectServer: true };
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const groupExists = async (reference: string): Promise<boolean> => {
  const groupDao = getGroupDao();
  if (await groupDao.findByName(reference)) {
    return true;
  }
  if (UUID_REGEX.test(reference) && typeof groupDao.findById === 'function') {
    return Boolean(await groupDao.findById(reference));
  }
  return false;
};

const getGroupServerConfigMap = async (
  targetGroup: string | undefined,
): Promise<Map<string, IGroupServerConfig>> => {
  if (!targetGroup) {
    return new Map();
  }

  const serverConfigs = await getServerConfigsInGroup(targetGroup);
  return new Map(serverConfigs.map((serverConfig) => [serverConfig.name, serverConfig]));
};

const getExposedServerName = (serverName: string, serverConfig?: IGroupServerConfig): string => {
  return serverConfig ? getGroupServerExposedName(serverConfig) : serverName;
};

const replacePrefixedServerName = (
  name: string,
  fromServerName: string,
  toServerName: string,
): string => {
  if (fromServerName === toServerName) {
    return name;
  }

  const separator = getNameSeparator();
  const prefix = `${fromServerName}${separator}`;
  return name.startsWith(prefix)
    ? `${toServerName}${separator}${name.substring(prefix.length)}`
    : name;
};

const projectNameForGroup = (
  name: string,
  serverName: string,
  serverConfigsByName: Map<string, IGroupServerConfig>,
): string =>
  projectGroupToolName(name, serverName, serverConfigsByName.get(serverName), getNameSeparator());

const resolveNameFromGroup = (
  name: string,
  serverName: string,
  serverConfigsByName: Map<string, IGroupServerConfig>,
): string =>
  serverConfigsByName.get(serverName)?.preserveToolNames
    ? `${serverName}${getNameSeparator()}${name}`
    : replacePrefixedServerName(
        name,
        getExposedServerName(serverName, serverConfigsByName.get(serverName)),
        serverName,
      );

// Check the full catalog, rather than just search hits, so routing never depends on result order.
const validateOriginalToolNames = async (
  targetGroup: string | undefined,
  configs: Map<string, IGroupServerConfig>,
  routeKind?: AuthorizationRouteKind,
): Promise<void> => {
  if (![...configs.values()].some((config) => config.preserveToolNames)) return;
  const tools: Array<{ name: string }> = [];
  for (const server of await getAvailableServers(targetGroup, false, routeKind)) {
    const enabled = await filterToolsByConfigFn(
      server.name,
      server.tools.filter((tool) => !isAppOnlyTool(tool)),
    );
    const visible = await filterToolsByGroupFn(targetGroup, server.name, enabled);
    tools.push(
      ...visible.map((tool) => ({ name: projectNameForGroup(tool.name, server.name, configs) })),
    );
  }
  assertValidGroupToolNames(tools);
};

const projectToolForGroup = <T extends { name: string; serverName?: string }>(
  tool: T,
  serverConfigsByName: Map<string, IGroupServerConfig>,
): T => {
  if (!tool.serverName) {
    return tool;
  }

  return {
    ...tool,
    name: projectNameForGroup(tool.name, tool.serverName, serverConfigsByName),
    serverName: getExposedServerName(tool.serverName, serverConfigsByName.get(tool.serverName)),
  };
};

const describeToolInputSchema = {
  type: 'object',
  properties: {
    toolName: {
      type: 'string',
      description: 'The exact name of the tool to describe (from search_tools results)',
    },
  },
  required: ['toolName'],
};

/** Sentence telling the model which search_tools hits come without an inputSchema. */
const describeFullSchemaTopN = (fullSchemaTopN: number): string => {
  if (fullSchemaTopN === 0) {
    return 'Results do not include the inputSchema; use describe_tool to get it before calling a tool.';
  }
  const top =
    fullSchemaTopN === 1
      ? 'Only the first result includes'
      : `Only the first ${fullSchemaTopN} results include`;
  return `${top} the full inputSchema; use describe_tool to get it for any other result before calling it.`;
};

/**
 * Build meta-tool definitions for a given scope.
 * Pure function — no I/O, no config reads.
 *
 * `fullSchemaTopN` only applies to the standard mode: when set, search_tools
 * says which hits come without a schema and describe_tool is listed so the
 * model can fetch it. Unset keeps the standard mode's two tools as they were.
 */
export const buildSmartRoutingMetaTools = (
  scopeDescription: string,
  serversList: string,
  progressiveDisclosure: boolean,
  fullSchemaTopN?: number,
  codeMode?: ResolvedCodeModeConfig,
): any[] => {
  const tools: any[] = [];

  if (progressiveDisclosure) {
    // Progressive disclosure mode: search_tools returns minimal info,
    // describe_tool provides full schema
    tools.push(
      {
        name: 'search_tools',
        description: `STEP 1 of 3: Use this tool FIRST to discover and search for relevant tools across ${scopeDescription}. Returns tool names and descriptions only - use describe_tool to get full parameter details before calling.

For optimal results, use specific queries matching your exact needs. Call this tool multiple times with different queries for different parts of complex tasks. Example queries: "image generation tools", "code review tools", "data analysis", "translation capabilities", etc. Results are sorted by relevance using vector similarity.

Workflow: search_tools → describe_tool (for parameter details) → call_tool (to execute)

Available servers: ${serversList}`,
        inputSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description:
                'The search query to find relevant tools. Be specific and descriptive about the task you want to accomplish.',
            },
            limit: {
              type: 'integer',
              description:
                'Maximum number of results to return. Use higher values (20-30) for broad searches and lower values (5-10) for specific searches.',
              default: 10,
            },
          },
          required: ['query'],
        },
        annotations: {
          title: 'Search Tools',
          readOnlyHint: true,
        },
      },
      {
        name: 'describe_tool',
        description:
          'STEP 2 of 3: Use this tool AFTER search_tools to get the full parameter schema for a specific tool. This provides the complete inputSchema needed to correctly invoke the tool with call_tool.\n\nWorkflow: search_tools → describe_tool → call_tool',
        inputSchema: describeToolInputSchema,
        annotations: {
          title: 'Describe Tool',
          readOnlyHint: true,
        },
      },
      {
        name: 'call_tool',
        description:
          "STEP 3 of 3: Use this tool AFTER describe_tool to actually execute/invoke any tool you found. This is the execution step.\n\nWorkflow: search_tools → describe_tool → call_tool with the chosen tool name and required arguments.\n\nIMPORTANT: Always use describe_tool first to get the tool's inputSchema before invoking to ensure you provide the correct arguments.",
        inputSchema: {
          type: 'object',
          properties: {
            toolName: {
              type: 'string',
              description: 'The exact name of the tool to invoke (from search_tools results)',
            },
            arguments: {
              type: 'object',
              additionalProperties: true,
              description:
                'The arguments to pass to the tool based on its inputSchema from describe_tool (optional if tool requires no arguments)',
            },
          },
          required: ['toolName'],
        },
        annotations: {
          title: 'Call Tool',
          openWorldHint: true,
        },
      },
    );
  } else {
    // Standard mode: search_tools returns full schema (for the top N hits if limited)
    const schemaNote =
      fullSchemaTopN === undefined ? '' : `\n\n${describeFullSchemaTopN(fullSchemaTopN)}`;
    tools.push(
      {
        name: 'search_tools',
        description: `STEP 1 of 2: Use this tool FIRST to discover and search for relevant tools across ${scopeDescription}. This tool and call_tool work together as a two-step process: 1) search_tools to find what you need, 2) call_tool to execute it.

For optimal results, use specific queries matching your exact needs. Call this tool multiple times with different queries for different parts of complex tasks. Example queries: "image generation tools", "code review tools", "data analysis", "translation capabilities", etc. Results are sorted by relevance using vector similarity.

After finding relevant tools, you MUST use the call_tool to actually execute them. The search_tools only finds tools - it doesn't execute them.${schemaNote}

Available servers: ${serversList}`,
        inputSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description:
                'The search query to find relevant tools. Be specific and descriptive about the task you want to accomplish.',
            },
            limit: {
              type: 'integer',
              description:
                'Maximum number of results to return. Use higher values (20-30) for broad searches and lower values (5-10) for specific searches.',
              default: 10,
            },
          },
          required: ['query'],
        },
        annotations: {
          title: 'Search Tools',
          readOnlyHint: true,
        },
      },
      ...(fullSchemaTopN === undefined
        ? []
        : [
            {
              name: 'describe_tool',
              description:
                'Use this tool to get the full parameter schema of a search_tools result that was returned without an inputSchema, before invoking it with call_tool.',
              inputSchema: describeToolInputSchema,
              annotations: {
                title: 'Describe Tool',
                readOnlyHint: true,
              },
            },
          ]),
      {
        name: 'call_tool',
        description:
          "STEP 2 of 2: Use this tool AFTER search_tools to actually execute/invoke any tool you found. This is the execution step - search_tools finds tools, call_tool runs them.\n\nWorkflow: search_tools → examine results → call_tool with the chosen tool name and required arguments.\n\nIMPORTANT: Always check the tool's inputSchema from search_tools results before invoking to ensure you provide the correct arguments. The search results will show you exactly what parameters each tool expects.",
        inputSchema: {
          type: 'object',
          properties: {
            toolName: {
              type: 'string',
              description: 'The exact name of the tool to invoke (from search_tools results)',
            },
            arguments: {
              type: 'object',
              additionalProperties: true,
              description:
                'The arguments to pass to the tool based on its inputSchema (optional if tool requires no arguments)',
            },
          },
          required: ['toolName'],
        },
        annotations: {
          title: 'Call Tool',
          openWorldHint: true,
        },
      },
    );
  }

  if (codeMode?.enabled) {
    tools.push(...buildCodeModeMetaTools(codeMode, scopeDescription, serversList));
  }

  return tools;
};

/**
 * Compute the scope (server list + scope description) for a smart routing group.
 */
/**
 * The servers Smart Routing covers for a request: visible to the caller, able
 * to serve a tool call (connected, or idle and started on demand, which
 * call_tool wakes), and in the target group when there is one. The
 * search_tools description, the search itself, its no-match message and
 * describe_tool all use this one set, so they cannot disagree about what is
 * available.
 */
const getAvailableServers = async (
  targetGroup: string | undefined,
  allowDirectServer = false,
  routeKind?: AuthorizationRouteKind,
): Promise<ServerInfo[]> => {
  const policy = await getToolPolicy(targetGroup, undefined, routeKind ? { routeKind } : undefined);
  const serving = getServerInfos().filter(canServeToolRequests);
  const servers: ServerInfo[] = [];
  for (const server of serving) {
    const decision =
      typeof policy.authorizeAsync === 'function'
        ? await policy.authorizeAsync(server.name, undefined, true, 'tool.discover')
        : policy.authorize(server.name, undefined, true);
    if (decision.decision === 'allow') {
      servers.push(server);
    }
  }
  if (!targetGroup) {
    return servers;
  }
  const serversInGroup = new Set(await getServersInGroup(targetGroup));
  if (serversInGroup.size > 0 || !allowDirectServer || (await groupExists(targetGroup))) {
    return servers.filter((server) => serversInGroup.has(server.name));
  }
  return servers.filter((server) => server.name === targetGroup);
};

const computeSmartRoutingScope = async (
  group: string | undefined,
  smartRoutingConfig: SmartRoutingConfig,
): Promise<{ scopeDescription: string; serversList: string }> => {
  const serverDescriptionMode = smartRoutingConfig.serverDescriptionMode ?? 'names';

  // Extract target group if pattern is $smart/{group}
  const routeKind: AuthorizationRouteKind | undefined = isSmartRoutingGroup(group)
    ? 'mcp_smart'
    : undefined;
  const targetGroup = getSmartTargetGroup(group);
  const serverConfigsByName = await getGroupServerConfigMap(targetGroup);
  await validateOriginalToolNames(targetGroup, serverConfigsByName, routeKind);

  const availableServers = await getAvailableServers(targetGroup, false, routeKind);

  // Create simple server information with only server names or include descriptions when configured
  const serversList =
    serverDescriptionMode === 'full'
      ? availableServers
          .map((server) => {
            const exposedName = getExposedServerName(
              server.name,
              serverConfigsByName.get(server.name),
            );
            const description = (server.config?.description || server.instructions || '')
              .trim()
              .replace(/\s+/g, ' ');
            return description ? `- ${exposedName}: ${description}` : `- ${exposedName}`;
          })
          .join('\n')
      : availableServers
          .map((server) => getExposedServerName(server.name, serverConfigsByName.get(server.name)))
          .join(', ');
  const formattedServersList =
    serverDescriptionMode === 'full' && serversList ? `\n${serversList}` : serversList;

  const scopeDescription = targetGroup
    ? `servers in the "${targetGroup}" group`
    : 'all available servers';

  return { scopeDescription, serversList: formattedServersList };
};

/** Meta-tool definitions for a scope, for an explicit PD mode (for cost only). */
export const getSmartRoutingMetaToolDefinitions = async (
  group: string | undefined,
  progressiveDisclosure: boolean,
): Promise<any[]> => {
  const smartRoutingConfig = await getSmartRoutingConfig();
  const { scopeDescription, serversList } = await computeSmartRoutingScope(
    group,
    smartRoutingConfig,
  );
  return buildSmartRoutingMetaTools(
    scopeDescription,
    serversList,
    progressiveDisclosure,
    smartRoutingConfig.fullSchemaTopN,
    normalizeCodeModeConfig(smartRoutingConfig.codeMode),
  );
};

/**
 * Generate the list of smart routing tools based on configuration
 */
export const getSmartRoutingTools = async (
  group: string | undefined,
): Promise<{ tools: any[] }> => {
  // Get smart routing config to check progressive disclosure setting
  const smartRoutingConfig = await getSmartRoutingConfig();
  const progressiveDisclosure = smartRoutingConfig.progressiveDisclosure ?? false;

  const { scopeDescription, serversList } = await computeSmartRoutingScope(
    group,
    smartRoutingConfig,
  );

  return {
    tools: buildSmartRoutingMetaTools(
      scopeDescription,
      serversList,
      progressiveDisclosure,
      smartRoutingConfig.fullSchemaTopN,
      normalizeCodeModeConfig(smartRoutingConfig.codeMode),
    ),
  };
};

/**
 * Default similarity threshold when none is configured: lower for short, general
 * queries (more diverse results), higher for long or explicitly precise ones.
 */
export const getHeuristicSimilarityThreshold = (query: string): number => {
  if (query.length > 30 || query.includes('specific') || query.includes('exact')) {
    return 0.4;
  }
  if (query.length < 10 || query.split(' ').length <= 2) {
    return 0.2;
  }
  return 0.3;
};

/** Similarity rounded to two decimals, as reported to the model. */
const roundScore = (similarity: number): number => Math.round(similarity * 100) / 100;

/**
 * Handle the search_tools request for smart routing
 */
export const handleSearchToolsRequest = async (
  query: string,
  limit: number,
  sessionId: string,
  requestGroup?: string,
  annotateTool?: StagedToolAnnotator,
): Promise<any> => {
  if (!query || typeof query !== 'string') {
    throw new Error('Query parameter is required and must be a string');
  }

  const limitNum = Math.min(Math.max(parseInt(String(limit)) || 10, 1), 100);

  const smartRoutingConfig = await getSmartRoutingConfig();
  const progressiveDisclosure = smartRoutingConfig.progressiveDisclosure ?? false;
  const fullSchemaTopN = progressiveDisclosure ? undefined : smartRoutingConfig.fullSchemaTopN;
  const toolDefinitionFields =
    smartRoutingConfig.toolDefinitionFields ?? DEFAULT_TOOL_DEFINITION_FIELDS;
  const thresholdNum =
    smartRoutingConfig.similarityThreshold ?? getHeuristicSimilarityThreshold(query);

  logger.log(`Using similarity threshold: ${thresholdNum} for query: "${query}"`);

  // Determine server filtering based on route scope ($smart, $smart/{group}, or explicit group/server)
  const rawGroup = getMcpRequestGroup({ sessionId, group: requestGroup });
  const routeKind: AuthorizationRouteKind | undefined = isSmartRoutingGroup(rawGroup)
    ? 'mcp_smart'
    : undefined;
  let group = rawGroup;
  const { targetGroup, allowDirectServer } = getScopedTarget(group);
  if (targetGroup) {
    group = targetGroup;
  }
  const serverConfigsByName = await getGroupServerConfigMap(targetGroup);
  await validateOriginalToolNames(targetGroup, serverConfigsByName, routeKind);
  const availableServers = await getAvailableServers(targetGroup, allowDirectServer, routeKind);
  const servers = availableServers.map((server) => server.name);
  if (targetGroup) {
    logger.log(
      servers.length > 0
        ? `Filtering search to servers in group "${targetGroup}": ${servers.join(', ')}`
        : `Group "${targetGroup}" has no servers, search will return no results`,
    );
  }

  const policy = await getToolPolicy(group, undefined, routeKind ? { routeKind } : undefined);
  let allowedToolIds: string[] | undefined;
  if (policy.active) {
    allowedToolIds = [];
    for (const server of availableServers) {
      const configured = await filterToolsByConfigFn(
        server.name,
        server.tools.filter((tool) => !isAppOnlyTool(tool)),
      );
      const selected = await filterToolsByGroupFn(targetGroup, server.name, configured);
      const allowedTools =
        typeof policy.filterToolsAsync === 'function'
          ? await policy.filterToolsAsync(server.name, selected)
          : policy.filterTools(server.name, selected);
      allowedToolIds.push(...allowedTools.map((tool) => `${server.name}:${tool.name}`));
    }
  }
  const searchResults =
    servers.length === 0 || allowedToolIds?.length === 0
      ? []
      : allowedToolIds
        ? await searchToolsByVector(query, limitNum, thresholdNum, servers, allowedToolIds)
        : await searchToolsByVector(query, limitNum, thresholdNum, servers);
  logger.log(`Search results: ${JSON.stringify(searchResults)}`);

  // Find actual tool information from serverInfos by serverName and toolName
  const resolvedTools = await Promise.all(
    searchResults.map(async (result) => {
      // An idle server still has its cached tools; without them the hit
      // falls back to the stored embedding below
      const server = availableServers.find((serverInfo) => serverInfo.name === result.serverName);
      if (server && server.tools && server.tools.length > 0) {
        // Find the tool in server.tools
        const actualTool = server.tools.find((tool) => tool.name === result.toolName);
        if (actualTool) {
          if (isAppOnlyTool(actualTool)) {
            return null;
          }

          // Check if the tool is enabled in configuration
          const tools = await filterToolsByConfigFn(server.name, [actualTool]);
          if (tools.length > 0) {
            // Apply custom description and hidden parameters from configuration
            const serverConfig = (await getServerDao().findById(server.name)) ?? server.config;
            const toolConfig = findToolConfig(
              serverConfig?.tools,
              server.name,
              actualTool.name,
              server.tools.map((tool) => tool.name),
            );

            // Return the actual tool info from serverInfos with custom description
            if (progressiveDisclosure) {
              // Progressive disclosure: return only name and description
              return {
                name: actualTool.name,
                description: toolConfig?.description || actualTool.description,
                serverName: result.serverName,
              };
            } else {
              // Standard mode: return the full definition
              return buildModelFacingTool(
                applyHiddenParams(actualTool, toolConfig),
                toolConfig?.description || actualTool.description,
                result.serverName,
                toolDefinitionFields,
              );
            }
          }
        }
      }

      // Fallback to search result if server or tool not found or disabled
      if (progressiveDisclosure) {
        return {
          name: result.toolName,
          description: result.description || '',
          serverName: result.serverName,
        };
      } else {
        const serverConfig = server && ((await getServerDao().findById(server.name)) ?? server.config);
        const toolConfig = findToolConfig(
          serverConfig?.tools,
          result.serverName,
          result.toolName,
          server?.tools.map((tool) => tool.name),
        );
        return applyHiddenParams(
          {
            name: result.toolName,
            description: result.description || '',
            inputSchema: cleanInputSchema(result.inputSchema || {}),
            serverName: result.serverName,
          },
          toolConfig,
        );
      }
    }),
  );
  // `score` is the raw query-to-tool similarity, the value compared with the
  // threshold; the order also weighs how well the tool's server matches.
  const scoredTools = resolvedTools.map((tool, index) => {
    const result = searchResults[index];
    return tool && { ...tool, score: roundScore(result.toolSimilarity ?? result.similarity) };
  });
  const modelVisibleTools = scoredTools.filter((tool) => tool !== null);

  // Filter the resolved tools
  const filterResults = await Promise.all(
    modelVisibleTools.map(async (tool) => {
      if (tool.name) {
        const serverName = tool.serverName;
        if (serverName) {
          let tools = await filterToolsByConfigFn(serverName, [tool as Tool]);
          if (tools.length === 0) {
            return false;
          }

          tools = await filterToolsByGroupFn(group, serverName, tools);
          return tools.length > 0;
        }
      }
      return true;
    }),
  );
  const tools = modelVisibleTools
    .filter((_, i) => filterResults[i])
    .map((tool) => {
      const projected = projectToolForGroup(tool, serverConfigsByName);
      return annotateTool ? annotateTool(projected, tool.serverName) : projected;
    })
    // Past the first fullSchemaTopN hits, keep only what is needed to pick a tool
    .map((tool, index) =>
      fullSchemaTopN === undefined || index < fullSchemaTopN
        ? tool
        : {
            name: tool.name,
            description: tool.description,
            serverName: tool.serverName,
            score: tool.score,
          },
    );

  // Build response based on mode
  let guideline: string;
  let nextSteps: string;

  if (tools.length === 0) {
    // Say what was searched, so the model can conclude the capability is not
    // here instead of retrying the same search with other words
    const searchedServers = servers.map((serverName) =>
      getExposedServerName(serverName, serverConfigsByName.get(serverName)),
    );
    guideline =
      searchedServers.length > 0
        ? `No tool matched the query with a similarity of at least ${thresholdNum}. Searched servers: ${searchedServers.join(', ')}. If none of them covers the task, it is not available here.`
        : 'No tools found: no connected server is available to search.';
    nextSteps =
      searchedServers.length > 0
        ? 'Try different keywords for the same task, or tell the user that no available tool covers it.'
        : 'Tell the user that no tools are currently available.';
  } else if (progressiveDisclosure) {
    guideline =
      "Found tools, most relevant first; score is the query-to-tool similarity (0-1). Use describe_tool to get the full parameter schema before calling. If these tools don't match exactly what you need, try another search with more specific keywords.";
    nextSteps =
      'Use describe_tool with the toolName to get the full inputSchema, then use call_tool to execute.';
  } else {
    const trimmedSchemas = fullSchemaTopN !== undefined && tools.length > fullSchemaTopN;
    guideline = `Found tools, most relevant first; score is the query-to-tool similarity (0-1).${
      trimmedSchemas ? ` ${describeFullSchemaTopN(fullSchemaTopN)}` : ''
    } If these tools don't match exactly what you need, try another search with more specific keywords.`;
    nextSteps = trimmedSchemas
      ? 'To use a tool, call call_tool with the toolName and required arguments; call describe_tool first for a result without an inputSchema.'
      : 'To use a tool, call call_tool with the toolName and required arguments.';
  }

  const response = {
    tools,
    metadata: {
      query: query,
      threshold: thresholdNum,
      totalResults: tools.length,
      progressiveDisclosure,
      guideline,
      nextSteps,
    },
  };

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(response),
      },
    ],
  };
};

/**
 * Handle the describe_tool request for smart routing (progressive disclosure mode)
 */
export const handleDescribeToolRequest = async (
  toolName: string,
  sessionId: string,
  requestGroup?: string,
  annotateTool?: StagedToolAnnotator,
): Promise<any> => {
  if (!toolName || typeof toolName !== 'string') {
    throw new Error('toolName parameter is required and must be a string');
  }

  // Hub built-ins are not in the vector index: describe them from their static
  // definition instead of reporting "not found" (#1056 PR3). The envelope must
  // match the ordinary path or MCP clients cannot read the answer.
  const builtin = STAGING_TOOL_DEFINITIONS.find((tool) => tool.name === toolName);
  if (builtin) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            tool: {
              name: builtin.name,
              title: builtin.title,
              description: builtin.description,
              inputSchema: builtin.inputSchema,
              server: 'mcphub',
            },
            metadata: {
              message: `Full schema for hub tool '${builtin.name}'. Call it directly by name; it is not reachable through call_tool.`,
            },
          }),
        },
      ],
    };
  }

  logger.log(`Handling describe_tool request for: ${toolName}`);

  // Determine route scope filtering
  const rawGroup = getMcpRequestGroup({ sessionId, group: requestGroup });
  const routeKind: AuthorizationRouteKind | undefined = isSmartRoutingGroup(rawGroup)
    ? 'mcp_smart'
    : undefined;
  let group = rawGroup;
  const { targetGroup, allowDirectServer } = getScopedTarget(group);
  const serverConfigsByName = await getGroupServerConfigMap(targetGroup);
  await validateOriginalToolNames(targetGroup, serverConfigsByName, routeKind);
  if (targetGroup) {
    group = targetGroup;
  }

  // Find the tool across the available servers, an idle one included: call_tool wakes it
  for (const serverInfo of await getAvailableServers(targetGroup, allowDirectServer, routeKind)) {
    const resolvedToolName = resolveNameFromGroup(toolName, serverInfo.name, serverConfigsByName);

    // Check if this server has the tool
    const tool = serverInfo.tools?.find((t) => t.name === resolvedToolName);
    if (!tool || isAppOnlyTool(tool)) {
      continue;
    }

    // Check if the tool is enabled in configuration
    const tools = await filterToolsByConfigFn(serverInfo.name, [tool]);
    if (tools.length === 0) {
      continue;
    }

    // Apply group filtering if applicable
    if (group) {
      const filteredTools = await filterToolsByGroupFn(group, serverInfo.name, tools);
      if (filteredTools.length === 0) {
        continue;
      }
    }

    // Get custom description and hidden parameters from configuration
    const serverConfig = (await getServerDao().findById(serverInfo.name)) ?? serverInfo.config;
    const toolConfig = findToolConfig(
      serverConfig?.tools,
      serverInfo.name,
      tool.name,
      serverInfo.tools.map((candidate) => candidate.name),
    );

    // Return the full definition, with the same fields as a search_tools hit
    const smartRoutingConfig = await getSmartRoutingConfig();
    const { toolDefinitionFields } = smartRoutingConfig;
    const codeModeEnabled = normalizeCodeModeConfig(smartRoutingConfig.codeMode).enabled;
    const projectedName = projectNameForGroup(tool.name, serverInfo.name, serverConfigsByName);
    const modelFacingTool = buildModelFacingTool(
      applyHiddenParams(tool, toolConfig),
      toolConfig?.description || tool.description,
      getExposedServerName(serverInfo.name, serverConfigsByName.get(serverInfo.name)),
      toolDefinitionFields ?? DEFAULT_TOOL_DEFINITION_FIELDS,
    );
    const toolInfo = {
      ...modelFacingTool,
      name: projectedName,
      ...(codeModeEnabled
        ? {
            typescriptSignature: generateToolTypeScriptSignature(
              projectedName,
              modelFacingTool.inputSchema,
            ),
          }
        : {}),
    };

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            tool: annotateTool ? annotateTool(toolInfo, serverInfo.name) : toolInfo,
            metadata: {
              message: `Full schema for tool '${toolName}'. Use call_tool with the toolName and arguments based on the inputSchema.`,
            },
          }),
        },
      ],
    };
  }

  // Tool not found
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          error: `Tool '${toolName}' not found or not available`,
          metadata: {
            message:
              'The specified tool was not found. Use search_tools to discover available tools.',
          },
        }),
      },
    ],
    isError: true,
  };
};

/**
 * Check if the given group is a smart routing group
 */
export const isSmartRoutingGroup = (group: string | undefined): boolean => {
  return group === '$smart' || (group?.startsWith('$smart/') ?? false);
};
