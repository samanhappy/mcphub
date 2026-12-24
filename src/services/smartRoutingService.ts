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
import {
  searchToolsByVector,
  searchToolsByVectorDetailed,
  type DetailedVectorToolSearchHit,
  type VectorToolSearchHit,
} from './vectorSearchService.js';
import {
  fuseHybridCandidates,
  scoreLexicalDocuments,
  type HybridLexicalDocument,
} from './hybridSearch.js';
import { getSmartRoutingConfig, type SmartRoutingConfig } from '../utils/smartRouting.js';
import {
  DEFAULT_TOOL_DEFINITION_FIELDS,
  type ToolDefinitionField,
} from '../constants/smartRoutingDefaults.js';
import { getGroupDao, getServerDao } from '../dao/index.js';
import { getMcpRequestGroup } from '../utils/mcpRequestGroup.js';
import { isAppOnlyTool } from '../utils/mcpApps.js';
import { canServeToolRequests, shouldAdvertiseServer } from '../utils/serverAvailability.js';
import { getNameSeparator } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { applyHiddenParams, findToolConfig, type ToolConfig } from '../utils/toolConfig.js';
import { normalizeTagList } from '../utils/serverConfigPersistence.js';
import { STAGING_TOOL_DEFINITIONS } from './fileStaging/tools.js';
import { buildCodeModeMetaTools } from './codeMode/codeModeService.js';
import { generateToolTypeScriptSignature } from './codeMode/tsSignature.js';
import { normalizeCodeModeConfig, type ResolvedCodeModeConfig } from './codeMode/types.js';

// Reference to serverInfos from mcpService - will be set via init
let serverInfosRef: ServerInfo[] = [];
let getServerInfosFn: () => ServerInfo[] = () => serverInfosRef;
let filterToolsByConfigFn: (
  serverName: string,
  tools: Tool[],
  preloadedServerConfig?: { tools?: Record<string, ToolConfig> } | null,
) => Promise<Tool[]>;
let filterToolsByGroupFn: (
  group: string | undefined,
  serverName: string,
  tools: Tool[],
  serverConfig?: IGroupServerConfig,
  options?: { skipPolicy?: boolean },
) => Promise<Tool[]>;

/**
 * Initialize the smart routing service with references to mcpService functions
 */
export const initSmartRoutingService = (
  getServerInfos: () => ServerInfo[],
  filterToolsByConfig: (
    serverName: string,
    tools: Tool[],
    preloadedServerConfig?: { tools?: Record<string, ToolConfig> } | null,
  ) => Promise<Tool[]>,
  filterToolsByGroup: (
    group: string | undefined,
    serverName: string,
    tools: Tool[],
    serverConfig?: IGroupServerConfig,
    options?: { skipPolicy?: boolean },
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

const searchToolsInputSchema = {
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
    tags: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Optional list of tags to filter tools (OR semantics: matches tools whose effective tags include any specified tag, case-insensitive). Omit or pass [] for no tag filter.',
    },
    servers: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Optional list of server names (from Available servers) to restrict the search scope. Combined with tags via AND when both are provided.',
    },
  },
  required: ['query'],
};

export interface SearchToolsOptions {
  tags?: string[];
  servers?: string[];
}

/** In-process evaluation only. Never read from MCP request arguments. */
export interface HybridExperimentOptions {
  mode: 'v0' | 'v1' | 'e1' | 'e1_wk' | 'e1_zf' | 'e2' | 'l1' | 'h1' | 'h2' | 'h3' | 'rerank' | 'union';
  candidateWindow?: number;
  fieldWeighted?: boolean;
  enableBigrams?: boolean;
  enablePhrases?: boolean;
  rrfK?: number;
  minLexicalOnlyScore?: number;
}

const getServerTags = (server: ServerInfo, storedConfig?: { tags?: unknown } | null): string[] => {
  const rawTags = storedConfig != null ? storedConfig.tags : server.config?.tags;
  return normalizeTagList(rawTags);
};

const getEffectiveToolTags = (
  serverTags: readonly string[],
  toolConfig?: ToolConfig & { tags?: unknown },
): string[] => {
  const toolTags = Array.isArray(toolConfig?.tags) ? toolConfig.tags : [];
  return normalizeTagList([...serverTags, ...toolTags]);
};

const normalizeServerFilter = (servers: unknown): string[] => {
  if (servers === undefined) {
    return [];
  }
  if (!Array.isArray(servers) || !servers.every((item) => typeof item === 'string')) {
    throw new Error('Servers parameter must be an array of strings');
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of servers) {
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
};

const normalizeTagFilter = (tags: unknown): string[] => {
  if (tags === undefined) {
    return [];
  }
  if (!Array.isArray(tags) || !tags.every((item) => typeof item === 'string')) {
    throw new Error('Tags parameter must be an array of strings');
  }
  return normalizeTagList(tags);
};

const sortTagsForDisplay = (tags: Iterable<string>): string[] =>
  normalizeTagList(Array.from(tags)).sort((a, b) => a.localeCompare(b, 'en'));

const buildSearchTextResult = (payload: Record<string, unknown>) => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify(payload),
    },
  ],
});

const buildEmptyFilteredSearchResult = (params: {
  query: string;
  threshold: number;
  progressiveDisclosure: boolean;
  guideline: string;
  nextSteps: string;
  availableTags?: string[];
  unmatchedTags?: string[];
  unmatchedServers?: string[];
}) =>
  buildSearchTextResult({
    tools: [],
    metadata: {
      query: params.query,
      threshold: params.threshold,
      totalResults: 0,
      progressiveDisclosure: params.progressiveDisclosure,
      ...(params.unmatchedServers && params.unmatchedServers.length > 0
        ? { unmatchedServers: params.unmatchedServers }
        : {}),
      ...(params.unmatchedTags && params.unmatchedTags.length > 0
        ? { unmatchedTags: params.unmatchedTags }
        : {}),
      ...(params.availableTags !== undefined ? { availableTags: params.availableTags } : {}),
      guideline: params.guideline,
      nextSteps: params.nextSteps,
    },
  });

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
  availableTags?: readonly string[],
): any[] => {
  const tools: any[] = [];
  const availableTagsSection =
    availableTags && availableTags.length > 0
      ? `\nAvailable tags: ${availableTags.join(', ')}`
      : '';

  if (progressiveDisclosure) {
    // Progressive disclosure mode: search_tools returns minimal info,
    // describe_tool provides full schema
    tools.push(
      {
        name: 'search_tools',
        description: `STEP 1 of 3: Use this tool FIRST to discover and search for relevant tools across ${scopeDescription}. Returns tool names and descriptions only - use describe_tool to get full parameter details before calling.

For optimal results, use specific queries matching your exact needs. Call this tool multiple times with different queries for different parts of complex tasks. Example queries: "image generation tools", "code review tools", "data analysis", "translation capabilities", etc. Results are sorted by relevance using vector similarity.

Workflow: search_tools → describe_tool (for parameter details) → call_tool (to execute)

Available servers: ${serversList}${availableTagsSection}`,
        inputSchema: searchToolsInputSchema,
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

Available servers: ${serversList}${availableTagsSection}`,
        inputSchema: searchToolsInputSchema,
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
    tools.push(...buildCodeModeMetaTools(codeMode, scopeDescription, serversList, availableTags));
  }

  return tools;
};

/**
 * The servers Smart Routing covers for a request: visible to the caller, able
 * to serve a tool call (connected, or idle and started on demand, which
 * call_tool wakes), and in the target group when there is one. `describe_tool`
 * resolves against this set directly, while `computeSmartRoutingScope` and
 * `handleSearchToolsRequest` refine it via `resolveVisibleServerInventory` so
 * servers with zero visible tools are excluded from discovery and filtering.
 */
const getAvailableServers = async (
  targetGroup: string | undefined,
  allowDirectServer = false,
  routeKind?: AuthorizationRouteKind,
  existingPolicy?: Awaited<ReturnType<typeof getToolPolicy>>,
): Promise<ServerInfo[]> => {
  const policy =
    existingPolicy ??
    (await getToolPolicy(targetGroup, undefined, routeKind ? { routeKind } : undefined));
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

type StoredServerConfig = Awaited<ReturnType<ReturnType<typeof getServerDao>['findById']>>;

interface VisibleServerEntry {
  server: ServerInfo;
  exposedName: string;
  storedConfig: StoredServerConfig;
  serverTags: string[];
  allServerToolsCount: number;
  visibleTools: Tool[];
  hasVisibleScope: boolean;
  configFor: (name: string) => ToolConfig | undefined;
  maskedTools: Map<Tool, Tool>;
  toolEffectiveTagsByName: Map<string, string[]>;
}

const filterToolsByPolicy = async (
  policy: Awaited<ReturnType<typeof getToolPolicy>>,
  serverName: string,
  tools: Tool[],
): Promise<Tool[]> => {
  if (!policy.active || tools.length === 0) {
    return tools;
  }
  return typeof policy.filterToolsAsync === 'function'
    ? policy.filterToolsAsync(serverName, tools)
    : policy.filterTools(serverName, tools);
};

const loadStoredConfigsByName = async (
  availableServers: ServerInfo[],
): Promise<Map<string, StoredServerConfig>> => {
  const byName = new Map<string, StoredServerConfig>();
  if (availableServers.length === 0) {
    return byName;
  }
  const serverDao = getServerDao();
  if (typeof serverDao.findAll === 'function') {
    const allServers = await serverDao.findAll();
    for (const storedConfig of allServers) {
      if (storedConfig?.name) {
        byName.set(storedConfig.name, storedConfig);
      }
    }
    return byName;
  }
  await Promise.all(
    availableServers.map(async (server) => {
      byName.set(server.name, await serverDao.findById(server.name));
    }),
  );
  return byName;
};

const resolveVisibleServerInventory = async (
  targetGroup: string | undefined,
  policy: Awaited<ReturnType<typeof getToolPolicy>>,
  serverConfigsByName: Map<string, IGroupServerConfig>,
  availableServers: ServerInfo[],
): Promise<{
  entries: VisibleServerEntry[];
  availableTags: string[];
  availableTagSet: Set<string>;
}> => {
  const storedConfigsByName = await loadStoredConfigsByName(availableServers);
  const entries: VisibleServerEntry[] = await Promise.all(
    availableServers.map(async (server) => {
      const exposedName = getExposedServerName(server.name, serverConfigsByName.get(server.name));
      const storedConfig = storedConfigsByName.get(server.name) ?? null;
      const serverTags = getServerTags(server, storedConfig);
      const allServerTools = server.tools ?? [];
      const runtimeToolNames = allServerTools.map((tool) => tool.name);
      const groupConfig = serverConfigsByName.get(server.name);
      const groupExcludesAllTools =
        Array.isArray(groupConfig?.tools) && groupConfig.tools.length === 0;
      const effectiveToolsConfig = storedConfig?.tools ?? server.config?.tools;
      // Cache misses too. This inventory belongs to one request and one server.
      const configs = new Map<string, ToolConfig | undefined>();
      const configFor = (name: string) => {
        if (!configs.has(name)) {
          configs.set(name, findToolConfig(effectiveToolsConfig, server.name, name, runtimeToolNames));
        }
        return configs.get(name);
      };

      let visibleTools: Tool[] = [];
      let hasVisibleScope = !groupExcludesAllTools;
      if (allServerTools.length > 0 && !groupExcludesAllTools) {
        const enabled = await filterToolsByConfigFn(
          server.name,
          allServerTools.filter((tool) => !isAppOnlyTool(tool)),
          storedConfig ?? null,
        );
        const selected = await filterToolsByGroupFn(targetGroup, server.name, enabled, groupConfig, {
          skipPolicy: true,
        });
        visibleTools = await filterToolsByPolicy(policy, server.name, selected);
        hasVisibleScope = visibleTools.length > 0;
      } else if (!groupExcludesAllTools && Array.isArray(groupConfig?.tools)) {
        // Without discovered upstream tools, still require at least one group-listed tool to survive config, group/hosted, and policy gates.
        const separator = getNameSeparator();
        const candidateTools = Array.from(new Set(groupConfig.tools))
          .map((rawName): Tool | null => {
            const prefixedName = `${server.name}${separator}${rawName}`;
            const toolConfig = configFor(prefixedName);
            return toolConfig?.enabled !== false
              ? ({
                  name: prefixedName,
                  description: '',
                  inputSchema: { type: 'object' },
                } as Tool)
              : null;
          })
          .filter((tool): tool is Tool => tool !== null);
        if (candidateTools.length === 0) {
          hasVisibleScope = false;
        } else {
          const enabled = await filterToolsByConfigFn(
            server.name,
            candidateTools,
            storedConfig ?? null,
          );
          const selected = await filterToolsByGroupFn(
            targetGroup,
            server.name,
            enabled,
            groupConfig,
            { skipPolicy: true },
          );
          visibleTools = await filterToolsByPolicy(policy, server.name, selected);
          hasVisibleScope = visibleTools.length > 0;
        }
      } else if (policy.active) {
        // Without runtime tools or an explicit group tool list, tool-level policy cannot build a
        // SQL allowlist for this idle server; omit it from advertised tags/scope until discoverable.
        hasVisibleScope = false;
      }

      const toolEffectiveTagsByName = new Map<string, string[]>();
      for (const tool of visibleTools) {
        const toolConfig = configFor(tool.name);
        toolEffectiveTagsByName.set(tool.name, getEffectiveToolTags(serverTags, toolConfig));
      }

      return {
        server,
        exposedName,
        storedConfig,
        serverTags,
        allServerToolsCount: allServerTools.length,
        visibleTools,
        hasVisibleScope,
        configFor,
        maskedTools: new Map<Tool, Tool>(),
        toolEffectiveTagsByName,
      };
    }),
  );

  const collectedTags: string[] = [];
  for (const entry of entries) {
    if (!entry.hasVisibleScope) {
      continue;
    }
    if (entry.visibleTools.length > 0) {
      for (const tags of entry.toolEffectiveTagsByName.values()) {
        collectedTags.push(...tags);
      }
    } else {
      collectedTags.push(...entry.serverTags);
    }
  }

  const availableTags = sortTagsForDisplay(collectedTags);
  const availableTagSet = new Set(availableTags.map((tag) => tag.toLowerCase()));
  return { entries, availableTags, availableTagSet };
};

const computeSmartRoutingScope = async (
  group: string | undefined,
  smartRoutingConfig: SmartRoutingConfig,
): Promise<{ scopeDescription: string; serversList: string; availableTags: string[] }> => {
  const serverDescriptionMode = smartRoutingConfig.serverDescriptionMode ?? 'names';

  // Extract target group if pattern is $smart/{group}
  const routeKind: AuthorizationRouteKind | undefined = isSmartRoutingGroup(group)
    ? 'mcp_smart'
    : undefined;
  const targetGroup = getSmartTargetGroup(group);
  const serverConfigsByName = await getGroupServerConfigMap(targetGroup);
  const policy = await getToolPolicy(targetGroup, undefined, routeKind ? { routeKind } : undefined);
  await validateOriginalToolNames(targetGroup, serverConfigsByName, routeKind);

  // The roster and tags in the descriptions name only healthy servers; search
  // and call_tool still cover every available one, so a failing server stays reachable.
  const availableServers = (
    await getAvailableServers(targetGroup, false, routeKind, policy)
  ).filter(shouldAdvertiseServer);
  const { entries, availableTags } = await resolveVisibleServerInventory(
    targetGroup,
    policy,
    serverConfigsByName,
    availableServers,
  );
  const visibleEntries = entries.filter((entry) => entry.hasVisibleScope);

  // Create simple server information with only server names or include descriptions when configured
  const serversList =
    serverDescriptionMode === 'full'
      ? visibleEntries
          .map(({ server, exposedName, serverTags }) => {
            const description = (server.config?.description || server.instructions || '')
              .trim()
              .replace(/\s+/g, ' ');
            const tagSuffix = serverTags.length > 0 ? ` [tags: ${serverTags.join(', ')}]` : '';
            return description
              ? `- ${exposedName}${tagSuffix}: ${description}`
              : `- ${exposedName}${tagSuffix}`;
          })
          .join('\n')
      : visibleEntries.map(({ exposedName }) => exposedName).join(', ');
  const formattedServersList =
    serverDescriptionMode === 'full' && serversList ? `\n${serversList}` : serversList;

  const scopeDescription = targetGroup
    ? `servers in the "${targetGroup}" group`
    : 'all available servers';

  return { scopeDescription, serversList: formattedServersList, availableTags };
};

/** Meta-tool definitions for a scope, for an explicit PD mode (for cost only). */
export const getSmartRoutingMetaToolDefinitions = async (
  group: string | undefined,
  progressiveDisclosure: boolean,
): Promise<any[]> => {
  const smartRoutingConfig = await getSmartRoutingConfig();
  const { scopeDescription, serversList, availableTags } = await computeSmartRoutingScope(
    group,
    smartRoutingConfig,
  );
  return buildSmartRoutingMetaTools(
    scopeDescription,
    serversList,
    progressiveDisclosure,
    smartRoutingConfig.fullSchemaTopN,
    normalizeCodeModeConfig(smartRoutingConfig.codeMode),
    availableTags,
  );
};

/** Meta-tool definitions for both base and progressive-disclosure modes, sharing one scope compute. */
export const getSmartRoutingMetaToolDefinitionsPair = async (
  group: string | undefined,
): Promise<{ base: any[]; progressiveDisclosure: any[] }> => {
  const smartRoutingConfig = await getSmartRoutingConfig();
  const { scopeDescription, serversList, availableTags } = await computeSmartRoutingScope(
    group,
    smartRoutingConfig,
  );
  const codeMode = normalizeCodeModeConfig(smartRoutingConfig.codeMode);
  return {
    base: buildSmartRoutingMetaTools(
      scopeDescription,
      serversList,
      false,
      smartRoutingConfig.fullSchemaTopN,
      codeMode,
      availableTags,
    ),
    progressiveDisclosure: buildSmartRoutingMetaTools(
      scopeDescription,
      serversList,
      true,
      smartRoutingConfig.fullSchemaTopN,
      codeMode,
      availableTags,
    ),
  };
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

  const { scopeDescription, serversList, availableTags } = await computeSmartRoutingScope(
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
      availableTags,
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

const MAX_SEARCH_LIMIT = 100;
const HYBRID_WINDOW_MULTIPLIER = 3;

interface ScopedSearch {
  query: string;
  limitNum: number;
  thresholdNum: number;
  entryByServerName: Map<string, VisibleServerEntry>;
  matchedToolsByServer: Map<string, Tool[]>;
  hasTagFilter: boolean;
  needsToolLevelTagFilter: boolean;
  policyActive: boolean;
}

type VectorScope = [serverNames: string[], allowedToolIds?: string[]];

const eligibleTools = (entry: VisibleServerEntry, params: ScopedSearch) =>
  params.hasTagFilter
    ? (params.matchedToolsByServer.get(entry.server.name) ?? [])
    : entry.visibleTools;

// Keep SQL scope and the idle-server exception identical for both search paths.
const getVectorScopes = (params: ScopedSearch): VectorScope[] => {
  const { entryByServerName, needsToolLevelTagFilter, policyActive } = params;
  if (entryByServerName.size === 0) {
    return [];
  }
  const useAllowedToolIds = policyActive || needsToolLevelTagFilter;
  if (!useAllowedToolIds) {
    return [[Array.from(entryByServerName.keys())]];
  }

  const toolIdServerNames: string[] = [];
  const emptyServerNames: string[] = [];
  const allowedToolIds: string[] = [];
  for (const entry of entryByServerName.values()) {
    if (!policyActive && entry.visibleTools.length === 0) {
      // Idle startOnDemand server without cached tools matched by server-level tags.
      emptyServerNames.push(entry.server.name);
      continue;
    }
    toolIdServerNames.push(entry.server.name);
    for (const tool of eligibleTools(entry, params)) {
      allowedToolIds.push(`${entry.server.name}:${tool.name}`);
    }
  }

  const scopes: VectorScope[] = [];
  if (allowedToolIds.length > 0) scopes.push([toolIdServerNames, allowedToolIds]);
  if (emptyServerNames.length > 0) scopes.push([emptyServerNames]);
  return scopes;
};

const bySimilarity = (a: VectorToolSearchHit, b: VectorToolSearchHit) =>
  (b.similarity ?? 0) - (a.similarity ?? 0);

const executeScopedVectorSearch = async (params: ScopedSearch): Promise<VectorToolSearchHit[]> => {
  const { query, limitNum, thresholdNum } = params;
  const scopes = getVectorScopes(params);
  if (!scopes.length) return [];
  if (scopes.length === 1) return searchToolsByVector(query, limitNum, thresholdNum, ...scopes[0]);
  const branches = await Promise.all(
    scopes.map((scope) => searchToolsByVector(query, limitNum, thresholdNum, ...scope)),
  );
  return branches.flat().sort(bySimilarity);
};

type VectorBranch = Awaited<ReturnType<typeof searchToolsByVectorDetailed>>;
type SearchHit =
  | (VectorToolSearchHit & { matchSource?: 'vector' | 'hybrid' })
  | { serverName: string; toolName: string; matchSource: 'lexical' };

// SQL applies LIMIT independently per branch, before server scores change the order.
const restoreV0Hits = (branches: VectorBranch[], limitNum: number) =>
  branches.flatMap(({ results }) => results.filter((hit) => hit.sqlRank < limitNum)).sort(bySimilarity);

// Deduplicate only after choosing the SQL window: a later row can have a higher blended score.
const scopedVectorHits = (hits: DetailedVectorToolSearchHit[], params: ScopedSearch) => {
  const vectors = new Map<string, DetailedVectorToolSearchHit>();
  for (const hit of hits) {
    const entry = params.entryByServerName.get(hit.serverName);
    if (!entry) continue;
    if (entry.visibleTools.length) {
      if (!entry.toolEffectiveTagsByName.has(hit.toolName)) continue;
      if (params.hasTagFilter && !eligibleTools(entry, params).some((tool) => tool.name === hit.toolName)) continue;
    }
    const id = `${hit.serverName}:${hit.toolName}`;
    if (!vectors.has(id)) vectors.set(id, hit);
  }
  return vectors;
};

const buildLexicalCatalog = (
  params: ScopedSearch,
  serverConfigsByName: Map<string, IGroupServerConfig>,
  includeServerDescription: boolean,
) => {
  const documents: HybridLexicalDocument[] = [];
  const tools = new Map<string, { serverName: string; toolName: string }>();
  for (const entry of params.entryByServerName.values()) {
    // Group allow-list placeholders on an idle server are not discovered tools.
    if (!entry.allServerToolsCount) continue;
    const { server, exposedName, serverTags } = entry;
    const serverDescription = includeServerDescription
      ? (server.config?.description || server.instructions || '').trim()
      : undefined;
    for (const tool of eligibleTools(entry, params)) {
      const id = `${server.name}:${tool.name}`;
      const toolConfig = entry.configFor(tool.name);
      const masked = applyHiddenParams(tool, toolConfig);
      entry.maskedTools.set(tool, masked);
      tools.set(id, { serverName: server.name, toolName: tool.name });
      documents.push({
        id,
        visibleToolName: projectNameForGroup(tool.name, server.name, serverConfigsByName),
        description: toolConfig?.description ?? tool.description ?? '',
        toolTags: normalizeTagList(toolConfig?.tags),
        serverTags,
        exposedServerName: exposedName,
        serverDescription,
        parameterNames: Object.keys(masked.inputSchema?.properties ?? {}),
      });
    }
  }
  return { documents, tools };
};

const normalizeComparable = (text: string) =>
  text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

const GENERIC_VISIBLE_NAMES = new Set(
  `get list search find create update delete query check fetch read write run upload download
   tool tools document documents doc docs item items info data status file files record records
   result results helper service server resource resources object objects value values content
   contents text name id ids type config setting settings
   查 查询 查看 获取 搜索 查找 创建 删除 修改 更新 上传 下载 执行 运行 看`.split(/\s+/),
);

// Keep identifier components intact. A short Han name is safe only as a whole visible name.
const containsBoundedName = (text: string, name: string) => {
  if (!name || name.length >= text.length) return false;
  const ascii = /[a-z0-9]/.test(name);
  if (!ascii) {
    const han = name.match(/\p{Script=Han}/gu);
    if ((han ?? Array.from(name)).length < 3) return false;
  }
  const identifier = /[a-z0-9_-]/;
  for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
    // A server:runtimeName storage key must not act like a visible name in a sentence.
    if (text[i - 1] === ':') continue;
    if (!ascii || (!identifier.test(text[i - 1] ?? '') && !identifier.test(text[i + name.length] ?? ''))) return true;
  }
  return false;
};

// Decide uniqueness before intersecting with vector hits, never from the top K alone.
const uniqueVisibleMatch = (query: string, documents: HybridLexicalDocument[]) => {
  const normalized = normalizeComparable(query);
  if (!normalized || GENERIC_VISIBLE_NAMES.has(normalized)) return;
  const separator = getNameSeparator();
  const allowBare = !/^\p{Script=Han}{1,2}$/u.test(normalized);
  const exact: string[] = [];
  const bounded: string[] = [];
  for (const { id, visibleToolName, exposedServerName } of documents) {
    const name = normalizeComparable(visibleToolName);
    if (GENERIC_VISIBLE_NAMES.has(name)) continue;
    const prefix = normalizeComparable(`${exposedServerName}${separator}`);
    if (name === normalized || (allowBare && name.startsWith(prefix) && name.slice(prefix.length) === normalized)) {
      exact.push(id);
    } else if (containsBoundedName(normalized, name)) {
      bounded.push(id);
    }
  }
  const matches = exact.length ? exact : bounded;
  return matches.length === 1 ? matches[0] : undefined;
};

const executeHybridSearch = async (
  params: ScopedSearch,
  config: SmartRoutingConfig,
  serverConfigsByName: Map<string, IGroupServerConfig>,
  experiment: HybridExperimentOptions,
): Promise<SearchHit[]> => {
  const started = performance.now();
  const { query, limitNum, thresholdNum } = params;
  const { mode } = experiment;
  const e1 = mode === 'e1' || mode === 'e1_wk' || mode === 'e1_zf';
  const rerank = mode === 'rerank' || mode === 'h1' || mode === 'h2';
  const hasExplicitThreshold = config.similarityThreshold != null;
  const scopes = mode === 'l1' ? [] : getVectorScopes(params);
  if (mode !== 'l1' && !scopes.length) return [];
  const defaultWindow = mode === 'e1_wk' ? limitNum : limitNum * HYBRID_WINDOW_MULTIPLIER;
  const windowSize = Math.min(
    MAX_SEARCH_LIMIT,
    Math.max(limitNum, experiment.candidateWindow ?? defaultWindow),
  );
  const branches = await Promise.all(
    scopes.map((scope) => searchToolsByVectorDetailed(query, windowSize, thresholdNum, ...scope)),
  );
  const vectorStatus = branches.some((branch) => branch.status === 'error')
    ? 'error'
    : branches.some((branch) => branch.status === 'degraded')
      ? 'degraded'
      : 'ok';
  let fallbackReason: string | null = null;
  const metrics = {
    event: 'smart_routing_hybrid_search',
    mode,
    vectorStatus: mode === 'l1' ? 'skipped' : vectorStatus,
    vectorCount: branches.reduce((count, branch) => count + branch.results.length, 0),
    lexicalDocCount: 0,
    lexicalHitCount: 0,
    fusedCount: 0,
  };
  const vectorHit = (hit: DetailedVectorToolSearchHit): SearchHit =>
    mode === 'e2' ? { ...hit, matchSource: 'vector' } : hit;
  const fallback = (reason: string) => {
    fallbackReason = reason;
    // Restore V0 from every non-error branch so a mixed degraded+ok query does not drop authorized hits.
    const usable = branches.filter((branch) => branch.status !== 'error');
    return Array.from(scopedVectorHits(restoreV0Hits(usable, limitNum), params).values(), vectorHit);
  };

  try {
    if (mode === 'v1') return branches.flatMap((branch) => branch.results).sort(bySimilarity);
    if (vectorStatus !== 'ok') return fallback(`vector_${vectorStatus}`);

    const vectors = scopedVectorHits(branches.flatMap((branch) => branch.results).sort(bySimilarity), params);
    const zeroHitRecall = mode === 'e1_zf' && !vectors.size && !hasExplicitThreshold;
    if (rerank && !vectors.size) return fallback('no_overlap');
    if (e1 && !vectors.size && !zeroHitRecall) return [];

    const { documents, tools } = buildLexicalCatalog(
      params,
      serverConfigsByName,
      config.serverDescriptionMode === 'full',
    );
    metrics.lexicalDocCount = documents.length;
    if ((e1 && !zeroHitRecall) || mode === 'e2') {
      const id = uniqueVisibleMatch(query, documents);
      const hits: SearchHit[] = [];
      if (id && vectors.has(id)) {
        hits.push(vectorHit(vectors.get(id)!));
        vectors.delete(id);
      } else if (id && mode === 'e2' && !hasExplicitThreshold) {
        hits.push({ ...tools.get(id)!, matchSource: 'lexical' });
      }
      for (const hit of vectors.values()) hits.push(vectorHit(hit));
      return hits;
    }

    const union = mode === 'union' || mode === 'h3' || zeroHitRecall;
    const allowLexicalOnly = union && !hasExplicitThreshold;
    const lexical = scoreLexicalDocuments(query, documents, {
      mode: experiment.fieldWeighted === false ? 'flat' : 'fieldWeighted',
      enableBigrams: experiment.enableBigrams,
      enablePhrases: experiment.enablePhrases,
      evaluateLexicalOnly: allowLexicalOnly,
    });
    metrics.lexicalHitCount = lexical.hits.length;
    if (lexical.skipped) return zeroHitRecall ? [] : fallback(lexical.skipReason ?? 'lexical_skipped');

    if (mode === 'l1') {
      return lexical.hits.map(({ id }) => ({ ...tools.get(id)!, matchSource: 'lexical' }));
    }
    if (rerank && !lexical.hits.some(({ id }) => vectors.has(id))) {
      return fallback('no_overlap');
    }

    const fused = fuseHybridCandidates({
      vectorIds: [...vectors.keys()],
      lexicalHits: lexical.hits,
      mode: union ? 'union' : 'rerank',
      boostExactVisibleName: mode !== 'h1',
      allowLexicalOnly,
      rrfK: experiment.rrfK,
      minLexicalOnlyScore: experiment.minLexicalOnlyScore,
    });
    metrics.fusedCount = fused.length;
    return fused.flatMap<SearchHit>(({ id, matchSource }) => {
      if (matchSource === 'lexical') {
        const tool = tools.get(id);
        return tool ? [{ ...tool, matchSource }] : [];
      }
      const hit = vectors.get(id);
      if (!hit) return [];
      return [union ? { ...hit, matchSource } : hit];
    });
  } catch {
    return fallback('lexical_error');
  } finally {
    logger.log('Smart routing hybrid search', { ...metrics, fallbackReason, elapsedMs: performance.now() - started });
  }
};

/** Forward only the public arguments, even if a caller supplies extra properties. */
export const handleSearchToolsRequest = (
  query: string,
  limit: number,
  sessionId: string,
  requestGroup?: string,
  optionsOrAnnotateTool?: SearchToolsOptions | StagedToolAnnotator,
  annotateToolArg?: StagedToolAnnotator,
): Promise<any> =>
  handleSearchToolsRequestInternal(
    query,
    limit,
    sessionId,
    requestGroup,
    optionsOrAnnotateTool,
    annotateToolArg,
  );

/** The experiment argument is available only to in-process evaluation callers. */
export const handleSearchToolsRequestInternal = async (
  query: string,
  limit: number,
  sessionId: string,
  requestGroup?: string,
  optionsOrAnnotateTool?: SearchToolsOptions | StagedToolAnnotator,
  annotateToolArg?: StagedToolAnnotator,
  hybridExperiment?: HybridExperimentOptions,
): Promise<ReturnType<typeof buildSearchTextResult>> => {
  if (!query || typeof query !== 'string') {
    throw new Error('Query parameter is required and must be a string');
  }

  const options = typeof optionsOrAnnotateTool === 'function' ? undefined : optionsOrAnnotateTool;
  const annotateTool =
    typeof optionsOrAnnotateTool === 'function' ? optionsOrAnnotateTool : annotateToolArg;

  const requestedTags = normalizeTagFilter(options?.tags);
  const requestedServers = normalizeServerFilter(options?.servers);
  const hasTagFilter = requestedTags.length > 0;
  const hasServerFilter = requestedServers.length > 0;
  const hasExplicitFilter = hasTagFilter || hasServerFilter;

  const limitNum = Math.min(Math.max(parseInt(String(limit)) || 10, 1), MAX_SEARCH_LIMIT);

  const smartRoutingConfig = await getSmartRoutingConfig();
  const progressiveDisclosure = smartRoutingConfig.progressiveDisclosure ?? false;
  const fullSchemaTopN = progressiveDisclosure ? undefined : smartRoutingConfig.fullSchemaTopN;
  const toolDefinitionFields =
    smartRoutingConfig.toolDefinitionFields ?? DEFAULT_TOOL_DEFINITION_FIELDS;
  const thresholdNum =
    smartRoutingConfig.similarityThreshold ?? getHeuristicSimilarityThreshold(query);

  const experiment: HybridExperimentOptions | undefined =
    hybridExperiment ?? (smartRoutingConfig.hybridSearchEnabled ? { mode: 'rerank' } : undefined);
  const useHybrid = experiment && experiment.mode !== 'v0';
  if (!useHybrid) logger.log(`Using similarity threshold: ${thresholdNum} for query: "${query}"`);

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
  const policy = await getToolPolicy(group, undefined, routeKind ? { routeKind } : undefined);
  await validateOriginalToolNames(targetGroup, serverConfigsByName, routeKind);
  const availableServers = await getAvailableServers(
    targetGroup,
    allowDirectServer,
    routeKind,
    policy,
  );
  const { entries, availableTags, availableTagSet } = await resolveVisibleServerInventory(
    targetGroup,
    policy,
    serverConfigsByName,
    availableServers,
  );

  if (targetGroup && !useHybrid) {
    logger.log(
      entries.length > 0
        ? `Filtering search to servers in group "${targetGroup}": ${entries.map((entry) => entry.server.name).join(', ')}`
        : `Group "${targetGroup}" has no servers, search will return no results`,
    );
  }

  // Short-circuit strict metadata filtering before embedding/vector SQL.
  const unmatchedTags = requestedTags.filter((tag) => !availableTagSet.has(tag.toLowerCase()));
  const requestedTagLowerSet = new Set(requestedTags.map((tag) => tag.toLowerCase()));
  const visibleEntries = entries.filter((entry) => entry.hasVisibleScope);
  const exposedVisibleNames = new Set(visibleEntries.map((entry) => entry.exposedName));
  const unmatchedServers = requestedServers.filter((name) => !exposedVisibleNames.has(name));

  let scopedEntries = visibleEntries;
  if (hasServerFilter) {
    const requestedServerSet = new Set(requestedServers);
    scopedEntries = scopedEntries.filter((entry) => requestedServerSet.has(entry.exposedName));

    if (scopedEntries.length === 0) {
      const availableServerNames = visibleEntries.map((entry) => entry.exposedName);
      const guideline =
        availableServerNames.length > 0
          ? `No tools found: none of the requested servers (${requestedServers.join(', ')}) are available. Available servers: ${availableServerNames.join(', ')}.${
              availableTags.length > 0 ? ` Available tags: ${availableTags.join(', ')}.` : ''
            }`
          : 'No tools found: no connected server is available to search.';
      return buildEmptyFilteredSearchResult({
        query,
        threshold: thresholdNum,
        progressiveDisclosure,
        unmatchedServers,
        unmatchedTags,
        availableTags: hasTagFilter || availableTags.length > 0 ? availableTags : undefined,
        guideline,
        nextSteps:
          availableServerNames.length > 0
            ? 'Retry search_tools using servers from the available list or omit the servers filter.'
            : 'Tell the user that no tools are currently available.',
      });
    }
  }

  const matchedToolsByServer = new Map<string, Tool[]>();
  let needsToolLevelTagFilter = false;

  if (hasTagFilter) {
    const matchedTagCount = requestedTags.length - unmatchedTags.length;
    if (matchedTagCount === 0) {
      const guideline =
        availableTags.length > 0
          ? `No tools matched the requested tags (${unmatchedTags.join(', ')}). Available tags: ${availableTags.join(', ')}.`
          : `No tools matched the requested tags (${unmatchedTags.join(', ')}): no tags are configured on the available tools.`;
      return buildEmptyFilteredSearchResult({
        query,
        threshold: thresholdNum,
        progressiveDisclosure,
        unmatchedTags,
        unmatchedServers,
        availableTags,
        guideline,
        nextSteps:
          availableTags.length > 0
            ? 'Retry search_tools using tags from availableTags or omit the tags filter.'
            : 'Retry search_tools without the tags filter.',
      });
    }

    const nextScopedEntries: VisibleServerEntry[] = [];
    for (const entry of scopedEntries) {
      const serverMatched = entry.serverTags.some((tag) =>
        requestedTagLowerSet.has(tag.toLowerCase()),
      );
      if (entry.visibleTools.length > 0) {
        const matchingTools = entry.visibleTools.filter((tool) =>
          (entry.toolEffectiveTagsByName.get(tool.name) ?? []).some((tag) =>
            requestedTagLowerSet.has(tag.toLowerCase()),
          ),
        );
        if (matchingTools.length === 0) {
          continue;
        }
        matchedToolsByServer.set(entry.server.name, matchingTools);
        // Narrow via allowedToolIds before SQL LIMIT whenever any raw server tool is ineligible
        // (disabled, excluded by group, or untagged) or the idle server has no runtime tool list.
        if (
          !serverMatched ||
          entry.allServerToolsCount === 0 ||
          matchingTools.length < entry.allServerToolsCount
        ) {
          needsToolLevelTagFilter = true;
        }
        nextScopedEntries.push(entry);
      } else if (serverMatched) {
        nextScopedEntries.push(entry);
      }
    }
    scopedEntries = nextScopedEntries;

    if (scopedEntries.length === 0) {
      const requestedServersDesc = hasServerFilter
        ? ` within servers (${requestedServers.join(', ')})`
        : '';
      return buildEmptyFilteredSearchResult({
        query,
        threshold: thresholdNum,
        progressiveDisclosure,
        unmatchedTags,
        unmatchedServers,
        availableTags,
        guideline: `No tools matched tags (${requestedTags.join(', ')})${requestedServersDesc}.${
          availableTags.length > 0 ? ` Available tags: ${availableTags.join(', ')}.` : ''
        }`,
        nextSteps: 'Adjust or remove the tags/servers filter and retry search_tools.',
      });
    }
  }

  const entryByServerName = new Map(scopedEntries.map((entry) => [entry.server.name, entry]));
  const searchParams = {
    query,
    limitNum,
    thresholdNum,
    entryByServerName,
    matchedToolsByServer,
    hasTagFilter,
    needsToolLevelTagFilter,
    policyActive: policy.active,
  };
  const searchResults: SearchHit[] = useHybrid
    ? await executeHybridSearch(searchParams, smartRoutingConfig, serverConfigsByName, experiment)
    : await executeScopedVectorSearch(searchParams);
  if (!useHybrid) logger.log(`Search results: ${JSON.stringify(searchResults)}`);

  // Find actual tool information from serverInfos by serverName and toolName
  const resolvedTools = await Promise.all(
    searchResults.map(async (result) => {
      const entry = entryByServerName.get(result.serverName);
      if (!entry) {
        return null;
      }
      const { server, storedConfig, serverTags, toolEffectiveTagsByName } = entry;

      // An idle server still has its cached tools; without them the hit
      // falls back to the stored embedding below
      if (server.tools && server.tools.length > 0) {
        // Find the tool in server.tools
        const actualTool = server.tools.find((tool) => tool.name === result.toolName);
        if (actualTool) {
          if (isAppOnlyTool(actualTool)) {
            return null;
          }

          // Check if the tool is enabled in configuration
          const tools = await filterToolsByConfigFn(
            server.name,
            [actualTool],
            storedConfig ?? null,
          );
          if (tools.length > 0) {
            const toolConfig = entry.configFor(actualTool.name);
            const effectiveTags =
              toolEffectiveTagsByName.get(actualTool.name) ??
              getEffectiveToolTags(serverTags, toolConfig);

            if (
              hasTagFilter &&
              !effectiveTags.some((tag) => requestedTagLowerSet.has(tag.toLowerCase()))
            ) {
              return null;
            }

            const tagsField = effectiveTags.length > 0 ? { tags: effectiveTags } : {};

            // Return the actual tool info from serverInfos with custom description
            if (progressiveDisclosure) {
              // Progressive disclosure: return only name and description
              return {
                name: actualTool.name,
                description: toolConfig?.description ?? actualTool.description,
                serverName: result.serverName,
                ...tagsField,
              };
            } else {
              // Standard mode: return the full definition
              return {
                ...buildModelFacingTool(
                  entry.maskedTools.get(actualTool) ?? applyHiddenParams(actualTool, toolConfig),
                  toolConfig?.description ?? actualTool.description,
                  result.serverName,
                  toolDefinitionFields,
                ),
                ...tagsField,
              };
            }
          }
        }
      }

      // A lexical-only candidate has no stored embedding to fall back to.
      if (result.matchSource === 'lexical') return null;

      // Fallback to search result if server or tool not found or disabled
      const fallbackToolConfig = entry.configFor(result.toolName);
      const fallbackTags = getEffectiveToolTags(serverTags, fallbackToolConfig);
      if (
        hasTagFilter &&
        !fallbackTags.some((tag) => requestedTagLowerSet.has(tag.toLowerCase()))
      ) {
        return null;
      }
      const fallbackTagsField = fallbackTags.length > 0 ? { tags: fallbackTags } : {};

      if (progressiveDisclosure) {
        return {
          name: result.toolName,
          description: result.description || '',
          serverName: result.serverName,
          ...fallbackTagsField,
        };
      } else {
        return {
          ...applyHiddenParams(
            {
              name: result.toolName,
              description: result.description || '',
              inputSchema: cleanInputSchema(result.inputSchema || {}),
              serverName: result.serverName,
            },
            fallbackToolConfig,
          ),
          ...fallbackTagsField,
        };
      }
    }),
  );
  // `score` is the raw query-to-tool similarity, the value compared with the
  // threshold; the order also weighs how well the tool's server matches.
  const scoredTools = resolvedTools.map((tool, index) => {
    const result = searchResults[index];
    return tool && {
      ...tool,
      ...(result.matchSource === 'lexical'
        ? {}
        : { score: roundScore(result.toolSimilarity ?? result.similarity) }),
      ...(result.matchSource ? { matchSource: result.matchSource } : {}),
    };
  });
  const modelVisibleTools = scoredTools.filter((tool) => tool !== null);

  // Filter the resolved tools
  const filterResults = await Promise.all(
    modelVisibleTools.map(async (tool) => {
      if (tool.name) {
        const serverName = tool.serverName;
        if (serverName) {
          const entry = entryByServerName.get(serverName);
          let tools = await filterToolsByConfigFn(
            serverName,
            [tool as Tool],
            entry ? (entry.storedConfig ?? null) : undefined,
          );
          if (tools.length === 0) {
            return false;
          }

          tools = await filterToolsByGroupFn(
            group,
            serverName,
            tools,
            serverConfigsByName.get(serverName),
            { skipPolicy: true },
          );
          tools = await filterToolsByPolicy(policy, serverName, tools);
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
    .slice(0, limitNum)
    // Past the first fullSchemaTopN hits, keep only what is needed to pick a tool
    .map((tool, index) =>
      fullSchemaTopN === undefined || index < fullSchemaTopN
        ? tool
        : {
            name: tool.name,
            description: tool.description,
            serverName: tool.serverName,
            ...(Array.isArray(tool.tags) && tool.tags.length > 0 ? { tags: tool.tags } : {}),
            ...(tool.score !== undefined ? { score: tool.score } : {}),
            ...(tool.matchSource ? { matchSource: tool.matchSource } : {}),
          },
    );

  // Build response based on mode
  let guideline: string;
  let nextSteps: string;

  if (tools.length === 0) {
    // Say what was searched, so the model can conclude the capability is not
    // here instead of retrying the same search with other words
    const searchedServers = scopedEntries.map((entry) => entry.exposedName);
    if (hasExplicitFilter) {
      const filterDetails = [
        hasTagFilter ? `Searched tags: ${requestedTags.join(', ')}.` : '',
        searchedServers.length > 0 ? `Searched servers: ${searchedServers.join(', ')}.` : '',
        unmatchedTags.length > 0 ? `Unmatched tags: ${unmatchedTags.join(', ')}.` : '',
        availableTags.length > 0 ? `Available tags: ${availableTags.join(', ')}.` : '',
      ]
        .filter(Boolean)
        .join(' ');
      guideline =
        searchedServers.length > 0
          ? `No tool matched the query with a similarity of at least ${thresholdNum} within the requested filter. ${filterDetails}`
          : `No tools found within the requested filter. ${filterDetails}`;
      nextSteps =
        'Try different keywords, or adjust/remove the tags or servers filter to broaden your search.';
    } else {
      guideline =
        searchedServers.length > 0
          ? `No tool matched the query with a similarity of at least ${thresholdNum}. Searched servers: ${searchedServers.join(', ')}. If none of them covers the task, it is not available here.`
          : 'No tools found: no connected server is available to search.';
      nextSteps =
        searchedServers.length > 0
          ? 'Try different keywords for the same task, or tell the user that no available tool covers it.'
          : 'Tell the user that no tools are currently available.';
    }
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

  if (tools.length > 0 && unmatchedTags.length > 0) {
    guideline = `${guideline} Unmatched tags ignored: ${unmatchedTags.join(', ')}.`;
  }

  const response = {
    tools,
    metadata: {
      query: query,
      threshold: thresholdNum,
      totalResults: tools.length,
      progressiveDisclosure,
      ...(unmatchedTags.length > 0 ? { unmatchedTags } : {}),
      ...(unmatchedServers.length > 0 ? { unmatchedServers } : {}),
      ...(hasExplicitFilter && (availableTags.length > 0 || hasTagFilter) ? { availableTags } : {}),
      guideline,
      nextSteps,
    },
  };

  return buildSearchTextResult(response);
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
      toolConfig?.description ?? tool.description,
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
