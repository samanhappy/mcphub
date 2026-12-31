import {
  cancelPendingForms,
  StatelessForm,
  withStatelessForm,
} from './statelessElicitationService.js';
import { findRouteGroup } from '../utils/routeGroup.js';
import { hasHiddenServerValues } from '../utils/serverValueVisibility.js';
import { isPublishedBuiltin } from './builtinPublication.js';
import {
  createRequestScopedTransport,
  hasRegisteredRequestScopedStrategies,
  isRequestScopedOperationSupported,
  isRequestScopedTarget,
  protectRequestScopedClient,
  requiresRequestCredentials,
  type RequestScopedCredential,
} from './requestScopedRuntime.js';
import { isInDatabaseTransaction, runAfterTransactionCommit } from '../db/transactionContext.js';
import { createToolHandlers, findToolOnServer } from './mcpTools.js';
import { temporaryRestPrefix } from '../utils/restToolSession.js';
import { createPromptHandlers, normalizePromptForList } from './mcpPrompts.js';
import {
  getExposedServerName,
  getGroupLookupName,
  normalizeToolNameForServer,
  resolveNameFromGroup,
} from '../utils/mcpRouteNames.js';
import { projectGroupToolName } from '../utils/groupToolNames.js';
import { ToolUnavailableError } from '../utils/toolUnavailableError.js';
export { ToolUnavailableError } from '../utils/toolUnavailableError.js';
export {
  summarizeArgumentsForLogging,
  summarizeToolResultForLogging,
} from '../utils/mcpRequestLogging.js';
import { compatibleToolNames } from '../utils/compatibleToolNames.js';
import { callWithTasks, registerTaskHandlers } from './mcpTasks.js';
import { getToolPolicy } from './toolPolicyService.js';
import { getContentPolicy, type ContentAction } from './mcpContentPolicy.js';
import type { AuthorizationAction } from './authorization/types.js';
import { DEFAULT_INSTALL_BASE_URL, resolveInstallBaseUrl } from '../utils/installBaseUrl.js';
import { isLegacyServerId, legacyServerId } from '../utils/serverIdentity.js';
import { registerServerIdRemapListener } from '../utils/serverIdReferences.js';
import { listVisiblePersonalKeyServers } from './personalKeyServerScope.js';
import {
  hasStagedTools,
  resolveStagingCwd,
  serverVersionMatchesPinnedProfile,
  validateResolvedSshArgs,
  validateSshServerConfig,
} from './fileStaging/adapter.js';
import {
  dispatchStagedToolCall as dispatchStagingCall,
  resolveStagingServerId,
} from './fileStaging/dispatch.js';
import { hasStagingPrincipal, resolveStagingPrincipal } from './fileStaging/identity.js';
import {
  getFileStagingSettings,
  getStagingStateStore,
  isStagingRuntimeSupported,
} from './fileStaging/settings.js';
import { StagingError } from './fileStaging/types.js';
import {
  annotateStagedToolDefinition,
  findInvalidStagedParamInSchema,
} from './fileStaging/toolHints.js';
import {
  STAGING_TOOL_DEFINITIONS,
  executeStagingTool,
  isReservedStagingName,
  isStagingToolName,
  resolvePreferredServerArg,
} from './fileStaging/tools.js';
import { isDeepStrictEqual } from 'node:util';
import { isReplicaMode } from '../utils/replicaMode.js';
import { withKeyedLock, withLockConnection, withReplicaLock } from './replicaLock.js';
import type { ToolPolicyAudit } from '../types/index.js';
import {
  getSensitivePassthroughTargetHeaders,
  isSafePassthroughHeader,
  parsePassthroughHeader,
} from '../utils/passthroughHeaders.js';
import { observeToolCall } from './metricsService.js';
import {
  hasPersonalOAuth,
  hasUsablePersonalOAuthGrant,
  PersonalOAuthContext,
  personalOAuthContexts,
  personalAuthorizationRequired,
  PersonalAuthorizationRequiredError,
} from './personalOAuthService.js';
import { preserveListFreshness, remainingListTtl } from '../utils/listFreshness.js';
import {
  expandServerConfig,
  getServerEnvironment,
  resolveStdioPath,
} from './serverConfigEnvironment.js';
import { getMcpRequestGroup } from '../utils/mcpRequestGroup.js';
import { canProxySkills, upstreamSkills, type UpstreamSkills } from './upstreamSkills.js';
import {
  groupUpstreamSkills,
  type GroupUpstreamSkills,
  type OrdinaryReadScope,
} from './groupUpstreamSkills.js';
import { isHostedSkillUri } from './hostedSkillCatalog.js';
import type { GroupSkillPreview } from '../types/hostedSkill.js';
import {
  clientAdvertisesSkills,
  registerUpstreamSkillHandlers,
  SKILLS_EXTENSION_ID,
  canServeNativeSkills,
  getGroupSkillsDelivery,
  listGroupSkillSources,
  readHostedSkillResource,
  registerSkillHandlers,
} from './mcpSkills.js';
import {
  executeSkillTool,
  isReservedSkillToolName,
  isSkillToolName,
  SKILL_TOOL_DEFINITIONS,
  SKILLS_TOOLS_INSTRUCTION,
  shouldExposeSkillTools,
} from './mcpSkillTools.js';
import { revalidateUpstreamList, type UpstreamList } from './upstreamListRefresh.js';
import { LegacyMcpClient, type LegacyFallbackTransport } from '../clients/legacyMcpClient.js';
import {
  type ElicitationTarget,
  enableToolCallElicitation,
  getElicitationCapabilities,
  installElicitationRelay,
  isElicitationClientClosed,
  withElicitation,
} from './elicitationService.js';
import { LEGACY_PROTOCOL_VERSIONS, resolveUpstreamProtocolMode } from '../utils/mcpProtocol.js';
import {
  createRequestServerProjection,
  getRequestServers,
  withRequestServers,
} from './mcpRequestScope.js';
import { createHash, randomUUID } from 'node:crypto';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import {
  isActiveGroupRouteForGroup,
  resolveActiveGroupGrantedServerNames,
  resolveGroupGrantedServerNames,
  resolveGroupGrantedServerNamesForRoute,
} from './groupServerGrants.js';
import { canServeToolRequests } from '../utils/serverAvailability.js';
import { createResourceHandlers, normalizeResourceForList } from './mcpResources.js';
import {
  ResourceSubscriptionManager,
  ResourceSubscriptionUnsupportedError,
  type ResourceSubscriptionHandle,
  type ResourceUpdateDelivery,
  type SubscriptionProtocol,
} from './mcpResourceSubscriptions.js';
import type {
  FilteredGroupServersResult,
  IsolatedClientContext,
  McpAppsRouteContext,
  ProjectedRouteTool,
  StagedToolAnnotator,
} from '../types/mcpRouting.js';
import {
  applyHiddenParams,
  findToolConfig,
  getEffectiveHiddenParams,
  removeHiddenArguments,
  type ToolConfig,
} from '../utils/toolConfig.js';
import type { RequestPrincipal } from './authorizationService.js';
import {
  prepareCapabilitySnapshot,
  recordCapabilitySnapshot,
  flushCapabilitySnapshot,
  type CapabilityScope,
} from './capabilitySnapshotService.js';
import { PrincipalRuntimeService } from './principalRuntimeService.js';
import { UserContextService } from './userContextService.js';
import { registerMcpEventHandlers } from './mcpEventsService.js';
import {
  refreshUpstreamCapabilityCatalogs,
  summarizeUpstreamCapabilities,
} from './upstreamCapabilities.js';
import { deleteCredentialBindings, missingCredentialError } from './credentialBindingService.js';
import {
  CredentialBindingError,
  hasCredentialTemplate,
  hasPersonalAuthentication,
  resolveCredentialArguments,
  hasUrlCredentialSlots,
  validateCredentialTemplate,
} from '../utils/credentialTemplate.js';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { captureStdioTreeSafely, killStdioProcessTree } from './mcpStdioLifecycle.js';
import {
  closeServerRuntime,
  createOnDemandLifecycle,
  isStdioServer,
} from './mcpConnectionLifecycle.js';
export {
  STDIO_TERMINATION_DRAIN_BUDGET_MS,
  drainStdioTerminations,
  resetStdioTerminationsForTest,
} from './mcpStdioLifecycle.js';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  type Client,
  type OAuthClientProvider,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  StreamableHTTPClientTransportOptions,
  UnauthorizedError,
} from '../clients/mcpSdkClient.js';
import { ProtocolError, Server, ServerCapabilities } from '@modelcontextprotocol/server';
import type {
  Prompt as McpPrompt,
  Resource as McpResource,
  Tool as McpTool,
  Transport,
  RequestOptions,
  ServerContext,
} from '@modelcontextprotocol/server';
import { createFetchWithProxy, getProxyConfigFromEnv } from './proxy.js';
import { assertSafeUrl, createRedirectValidatingFetch } from '../utils/ssrf.js';
import { withMcpEventNameHeader } from '../utils/mcpEventHeaders.js';
import { createAbortIsolatingFetch } from '../utils/abortIsolatingFetch.js';
import { ResilientJsonSchemaValidator } from '../utils/jsonSchemaValidator.js';
import { getUserDao } from '../dao/index.js';
import {
  ServerInfo,
  ServerConfig,
  Tool,
  Resource,
  ProxychainsConfig,
  IGroup,
  IGroupServerConfig,
  IUser,
  UpstreamAuthorizationState,
  UpstreamResourceTemplate,
  ToolFileStagingConfig,
  SkillsDeliveryMode,
} from '../types/index.js';
import { replaceEnvVars, getNameSeparator } from '../config/index.js';
import config from '../config/index.js';
import { validateMaxBufferSize } from '../utils/stdioOptions.js';
import { usesStdioTransport } from '../utils/serverConfigValidation.js';
import { validateServerName } from '../utils/serverNameValidation.js';
import { getGroup } from './sseService.js';
import { mcpEventBus } from './mcpEventBus.js';
import { userAccessEvents } from './userAccessEvents.js';
import { getServerConfigInGroup, normalizeGroupServers } from './groupService.js';
import {
  enqueueServerCleanup,
  enqueueServerSync,
  enqueueSingleToolSync,
  enqueueToolRemoval,
} from './embeddingSyncScheduler.js';
import {
  needsToolEmbeddingSyncRetry,
  trackToolEmbeddingSync,
} from './toolEmbeddingSyncState.js';
import { OpenAPIClient } from '../clients/openapi.js';
import { GraphQLClient } from '../clients/graphql.js';
import {
  evaluateRouteServer,
  extractRouteHeaderValue,
  isRouteServerInfo,
  projectPrimaryToolsForRoute,
  ROUTE_HEADER_NAME,
} from './routeServerService.js';
import { authorizationService } from './authorizationService.js';
import { RequestContextService } from './requestContextService.js';
import { getDataService } from './services.js';
import {
  getBearerKeyDao,
  getServerDao,
  getSystemConfigDao,
  getBuiltinPromptDao,
  getBuiltinResourceDao,
  getCredentialBindingDao,
  ServerConfigWithName,
} from '../dao/index.js';
import { initializeAllOAuthClients } from './oauthService.js';
import { isOAuthReauthorizationError } from '../utils/oauthError.js';
import { createOAuthProvider, MCPHubOAuthProvider } from './mcpOAuthProvider.js';
import { isBearerKeyExpired } from '../utils/bearerKeyExpiry.js';
import { initSmartRoutingService, isSmartRoutingGroup } from './smartRoutingService.js';
import { getSmartRoutingInstructions } from './smartRoutingInstructions.js';
import { getActivityLoggingService } from './activityLoggingService.js';
import { filterHostedTools } from './hostedAuthService.js';
import {
  formatErrorForLogging,
  summarizeErrorForLogging,
} from '../utils/serialization.js';
import { addStdioErrorContext, observeStdioStderr } from '../utils/stdioDiagnostics.js';
import {
  bindServerLogContext,
  getRunningTool,
  trackRunningTool,
  withServerLogContext,
} from '../utils/serverLogContext.js';
import logService from './logService.js';
import {
  MCP_APPS_CAPABILITIES,
  filterModelVisibleTools,
  hasMcpAppsCapability,
  isAppOnlyTool,
  stripMcpAppsMetadata,
} from '../utils/mcpApps.js';
import { MCPHUB_INSTANCE_CAPABILITIES, isThisMcpHubInstance } from '../utils/mcpHubIdentity.js';
import {
  supportsCacheRefresh,
  injectRefreshFlag,
  clearRunnerCache,
  resolveRunnerPackageVersion,
} from '../utils/cacheUtils.js';
import { checkPackageUpdate } from '../utils/packageUpdate.js';

const servers: { [sessionId: string]: Server } = {};

import { setupClientKeepAlive } from './keepAliveService.js';
import {
  createUpstreamRequestError,
  isUpstreamConnectionFailure,
  UpstreamRequestError,
} from '../utils/upstreamError.js';
import { logger } from '../utils/logger.js';
import { normalizeTagList } from '../utils/serverConfigPersistence.js';
import { stripNullishDeep } from '../utils/connectionRelevantConfig.js';
import { isOAuthStateExpired } from '../utils/oauthStateTtl.js';

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * Check if proxychains4 is available on the system (Linux/macOS only).
 * Returns the path to proxychains4 if found, null otherwise.
 */
const findProxychains4 = (): string | null => {
  // Windows is not supported
  if (process.platform === 'win32') {
    return null;
  }

  // Common proxychains4 binary paths
  const possiblePaths = [
    '/usr/bin/proxychains4',
    '/usr/local/bin/proxychains4',
    '/opt/homebrew/bin/proxychains4', // macOS Homebrew ARM
    '/usr/local/Cellar/proxychains-ng/*/bin/proxychains4', // macOS Homebrew Intel
  ];

  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      return p;
    }
  }

  // Try to find in PATH
  const pathEnv = process.env.PATH || '';
  const pathDirs = pathEnv.split(path.delimiter);
  for (const dir of pathDirs) {
    const fullPath = path.join(dir, 'proxychains4');
    if (fs.existsSync(fullPath)) {
      return fullPath;
    }
  }

  return null;
};

let proxychainsTempDir: string | null = null;
const trackedProxychainsConfigs = new Set<string>();
const transportProxychainsConfigs = new WeakMap<object, string>();

const ensureProxychainsTempDir = (): string => {
  if (proxychainsTempDir && fs.existsSync(proxychainsTempDir)) {
    fs.chmodSync(proxychainsTempDir, 0o700);
    return proxychainsTempDir;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-proxychains-'));
  fs.chmodSync(dir, 0o700);
  proxychainsTempDir = dir;
  return dir;
};

/**
 * Remove a specific tracked proxychains4 temporary config file.
 * Idempotent; retains the path for retry if unlinking fails with an error other than ENOENT.
 */
export const cleanupProxychainsConfigPath = (configPath: string): boolean => {
  if (!trackedProxychainsConfigs.has(configPath)) {
    return true;
  }

  try {
    fs.unlinkSync(configPath);
    trackedProxychainsConfigs.delete(configPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      trackedProxychainsConfigs.delete(configPath);
      return true;
    }
    logger.warn(`Failed to remove proxychains4 config: ${configPath}`, error);
    return false;
  }
};

/**
 * Remove all tracked proxychains4 temporary config files and, once empty, their private directory.
 */
export const cleanupAllProxychainsConfigs = (): void => {
  for (const configPath of [...trackedProxychainsConfigs]) {
    cleanupProxychainsConfigPath(configPath);
  }

  if (proxychainsTempDir && trackedProxychainsConfigs.size === 0) {
    const dirToRemove = proxychainsTempDir;
    try {
      fs.rmSync(dirToRemove, { recursive: true, force: true });
      proxychainsTempDir = null;
    } catch (error) {
      logger.warn(`Failed to remove proxychains4 temp directory: ${dirToRemove}`, error);
    }
  }
};

const cleanupTransportProxychainsConfig = (transport: unknown): void => {
  if (!transport || typeof transport !== 'object') {
    return;
  }
  const configPath = transportProxychainsConfigs.get(transport);
  if (configPath) {
    cleanupProxychainsConfigPath(configPath);
  }
};

const attachProxychainsConfigCleanup = (
  transport: { close: () => Promise<void>; start?: () => Promise<void> },
  configPath: string,
): void => {
  transportProxychainsConfigs.set(transport, configPath);

  const originalClose = transport.close.bind(transport);
  transport.close = () => {
    let closePromise: Promise<void>;
    try {
      closePromise = Promise.resolve(originalClose());
    } catch (error) {
      cleanupProxychainsConfigPath(configPath);
      throw error;
    }
    cleanupProxychainsConfigPath(configPath);
    return closePromise.finally(() => {
      cleanupProxychainsConfigPath(configPath);
    });
  };

  if (typeof transport.start === 'function') {
    const originalStart = transport.start.bind(transport);
    transport.start = () => {
      try {
        return Promise.resolve(originalStart()).catch((error) => {
          cleanupProxychainsConfigPath(configPath);
          throw error;
        });
      } catch (error) {
        cleanupProxychainsConfigPath(configPath);
        throw error;
      }
    };
  }
};

/**
 * Generate a temporary proxychains4 configuration file.
 * Returns the path to the generated config file.
 */
export const generateProxychainsConfig = (
  serverName: string,
  proxyConfig: ProxychainsConfig,
): string | null => {
  // If a custom config path is provided, use it directly
  if (proxyConfig.configPath) {
    if (fs.existsSync(proxyConfig.configPath)) {
      return proxyConfig.configPath;
    }
    logger.warn(`[${serverName}] Custom proxychains config not found: ${proxyConfig.configPath}`);
    return null;
  }

  // Validate required fields
  if (!proxyConfig.host || !proxyConfig.port) {
    logger.warn(`[${serverName}] Proxy host and port are required for proxychains4`);
    return null;
  }

  const proxyType = proxyConfig.type || 'socks5';
  const proxyLine =
    proxyConfig.username && proxyConfig.password
      ? `${proxyType} ${proxyConfig.host} ${proxyConfig.port} ${proxyConfig.username} ${proxyConfig.password}`
      : `${proxyType} ${proxyConfig.host} ${proxyConfig.port}`;

  const configContent = `# Proxychains4 configuration for MCP server: ${serverName}
# Generated by MCPHub

localnet 127.0.0.0/255.0.0.0
localnet 10.0.0.0/255.0.0.0
localnet 172.16.0.0/255.240.0.0
localnet 192.168.0.0/255.255.0.0

strict_chain
proxy_dns
remote_dns_subnet 224
tcp_read_time_out 15000
tcp_connect_time_out 8000

[ProxyList]
${proxyLine}
`;

  // Create a per-process 0o700 temp directory and write an exclusive 0o600 config file
  const tempDir = ensureProxychainsTempDir();
  const safeName = serverName.replace(/[^a-zA-Z0-9-_]/g, '_');
  const configPath = path.join(tempDir, `${safeName}-${randomUUID()}.conf`);
  fs.writeFileSync(configPath, configContent, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });

  trackedProxychainsConfigs.add(configPath);

  logger.log(`[${serverName}] Generated proxychains4 config: ${configPath}`);

  return configPath;
};

/**
 * Validate that a command is safe to execute.
 * Blocks shell builtins and common injection patterns.
 */
const isSafeCommand = (command: string): boolean => {
  // Block shell builtins that could be used for command injection
  const blockedCommands = new Set([
    'sh',
    'bash',
    'zsh',
    'fish',
    'csh',
    'ksh',
    'tcsh',
    'cmd',
    'powershell',
    'pwsh',
    'eval',
    'exec',
    'source',
    '.',
  ]);

  const basename = command.split('/').pop()?.split('\\').pop()?.toLowerCase() || '';
  if (blockedCommands.has(basename)) {
    return false;
  }

  // Block commands with shell metacharacters
  if (/[;&|`$(){}[\]!]/.test(command)) {
    return false;
  }

  return true;
};

/**
 * Sanitize arguments to prevent command injection.
 * Removes shell metacharacters and dangerous patterns.
 */
const sanitizeArgs = (args: string[]): string[] => {
  return args.map((arg) => {
    // Remove shell metacharacters that could be used for injection
    // Allow common flags (-f, --flag, -vvv) and paths
    if (
      /^[a-zA-Z0-9._/\\:@=+,-]+$/.test(arg.replace(/\{\{args\.[A-Za-z_][A-Za-z0-9_]*\}\}/g, 'slot'))
    ) {
      return arg;
    }
    // For arguments with special characters, log a warning
    // Also block redirection operators (>, <, >>) and newlines
    logger.warn(`[proxychains] Potentially unsafe argument blocked: ${arg}`);
    return arg.replace(/\{\{args\.[A-Za-z_][A-Za-z0-9_]*\}\}|[;&|`$(){}[\]!><\n\r]/g, (match) =>
      match.startsWith('{{args.') ? match : '',
    );
  });
};

/**
 * Wrap a command with proxychains4 if proxy is configured and available.
 * Returns modified command and args if proxychains4 is used, original values otherwise.
 */
const wrapWithProxychains = (
  serverName: string,
  command: string,
  args: string[],
  proxyConfig?: ProxychainsConfig,
): { command: string; args: string[]; generatedConfigPath?: string } => {
  // Skip if proxy is not enabled or not configured
  if (!proxyConfig?.enabled) {
    return { command, args };
  }

  // Check platform - Windows is not supported
  if (process.platform === 'win32') {
    logger.warn(
      `[${serverName}] proxychains4 proxy is not supported on Windows, ignoring proxy configuration`,
    );
    return { command, args };
  }

  // SECURITY: Validate command is safe
  if (!isSafeCommand(command)) {
    logger.error(`[${serverName}] Blocked unsafe command for proxychains4 wrapping: ${command}`);
    throw new Error(
      `[${serverName}] Unsafe command blocked: ${command}. Shell builtins and metacharacters are not allowed.`,
    );
  }

  // Find proxychains4 binary
  const proxychains4Path = findProxychains4();
  if (!proxychains4Path) {
    logger.warn(
      `[${serverName}] proxychains4 not found on system, install it with: apt install proxychains4 (Debian/Ubuntu) or brew install proxychains-ng (macOS)`,
    );
    return { command, args };
  }

  // Generate or get config file
  const configPath = generateProxychainsConfig(serverName, proxyConfig);
  if (!configPath) {
    logger.warn(`[${serverName}] Failed to setup proxychains4 configuration, skipping proxy`);
    return { command, args };
  }

  // SECURITY: Sanitize arguments
  const sanitizedArgs = sanitizeArgs(args);

  // Wrap command with proxychains4
  logger.log(
    `[${serverName}] Using proxychains4 proxy: ${proxyConfig.type || 'socks5'}://${proxyConfig.host}:${proxyConfig.port}`,
  );

  const generatedConfigPath = proxyConfig.configPath ? undefined : configPath;
  return {
    command: proxychains4Path,
    args: ['-f', configPath, command, ...sanitizedArgs],
    ...(generatedConfigPath ? { generatedConfigPath } : {}),
  };
};

export const initUpstreamServers = async (): Promise<void> => {
  // Initialize OAuth clients for servers with dynamic registration
  await initializeAllOAuthClients();

  // Register all tools from upstream servers
  await registerAllTools(true);

  // Initialize smart routing service with references to mcpService functions
  initSmartRoutingService(
    getVisibleServerInfos,
    filterToolsByConfig,
    filterToolsByGroup,
    resolveRoutesForRequest,
    async (group) => (await getFilteredServerInfosForGroup(group)).filteredServerInfos,
  );
};

type McpServerDescriptor = {
  name: string;
  version: string;
  group?: string;
  instructions?: string;
  appendGroupSuffix?: boolean;
  skillsDelivery?: SkillsDeliveryMode;
  upstreamSkills?: UpstreamSkills;
  groupSkills?: GroupUpstreamSkills;
  resourcesSubscribe?: boolean;
  routeServers: FilteredGroupServersResult;
};

const hasResourceSubscriptionSupport = (infos: ServerInfo[]): boolean =>
  infos.some(
    (info) =>
      info.enabled !== false &&
      !isRequestScopedTarget(info.config) &&
      (info.client
        ? !isHubSelfConnection(info.client) &&
          info.client.getServerCapabilities?.()?.resources?.subscribe === true
        : info.config?.startOnDemand === true && info.supportsResourceSubscribe === true),
  );

// Legacy transports build their descriptor before a request context exists, so
// capabilities must also account for servers the route may grant.
const hasGrantedResourceSubscriptionSupport = async (
  group: string | undefined,
  directInfos: ServerInfo[],
): Promise<boolean> => {
  if (!group || RequestContextService.getInstance().getRequestContext()) return false;
  const granted = await resolveGroupGrantedServerNamesForRoute(group);
  if (granted.size === 0) return false;
  const directNames = new Set(directInfos.map((info) => info.name));
  return hasResourceSubscriptionSupport(
    getRequestServerPool().filter((info) => granted.has(info.name) && !directNames.has(info.name)),
  );
};

// Blank parts are dropped; nothing left means no instructions at all, not "".
const joinInstructions = (...parts: (string | undefined)[]): string | undefined =>
  parts
    .map((part) => part?.trim())
    .filter(Boolean)
    .join('\n\n') || undefined;

// Instructions of the group a route names ($smart/<group> or <group>), for a
// caller allowed on that route. Unified routes (/mcp, /sse, and bare $smart)
// fall back to systemConfig.routing.globalRouteInstructions.
const getRouteInstructions = async (group?: string): Promise<string | undefined> => {
  const lookupGroup = getGroupLookupName(group);
  let base: string | undefined;
  if (lookupGroup) {
    const foundGroup = await findRouteGroup(lookupGroup);
    base = foundGroup && canAccessGroupRoute(foundGroup) ? foundGroup.instructions : undefined;
  } else {
    const systemConfig = await getSystemConfigDao().get();
    const rawGlobalInstructions = systemConfig?.routing?.globalRouteInstructions;
    base = typeof rawGlobalInstructions === 'string' ? rawGlobalInstructions : undefined;
  }
  const skillHint = (await shouldExposeSkillTools(group))
    ? SKILLS_TOOLS_INSTRUCTION
    : undefined;
  return joinInstructions(base, skillHint);
};

const routeTargetExists = async (target: string): Promise<boolean> =>
  Boolean((await findRouteGroup(target)) || (await getServerDao().findById(target)));

const canProxyUpstreamSkills = (): boolean =>
  RequestContextService.getInstance().getRequestContext()?.stateless === true &&
  clientAdvertisesSkills();

/**
 * The Skills of a group's member servers, for groups that deliver Skills natively,
 * and the members that could serve Skills but are not connected.
 */
const resolveGroupUpstreamSkills = async (
  group: string,
): Promise<{ source?: GroupUpstreamSkills; offline: string[] }> => {
  // Read the mode from the group being served: getGroupSkillsDelivery falls back to
  // native for a non-public group reached without a user, as with a system key.
  const route = await findRouteGroup(group);
  if (!route || route.skillsDelivery === 'off' || route.skillsDelivery === 'tools')
    return { offline: [] };
  return withReplicaServerScope(async () => {
    const { filteredServerInfos, serverConfigsByName } = await getFilteredServerInfosForGroup(group);
    const infos = new Map(filteredServerInfos.map((info) => [info.name, info]));
    // A server without a selected Skill has nothing to add, so it is not asked.
    const configs = Array.from(serverConfigsByName.values()).filter(
      ({ skills }) => skills?.length !== 0,
    );
    const members = await Promise.all(
      configs.map(async ({ name, resources, skills }) => {
        const info = infos.get(name);
        // A self-connection would send the request back into this group.
        if (!info?.client || isHubSelfConnection(info.client)) return;
        const source = await upstreamSkills(info, SKILLS_EXTENSION_ID, {
          route: group,
          resources,
          skills,
        });
        return source && { name, source };
      }),
    );
    const available = members.filter((member) => member !== undefined);
    return {
      source: available.length ? groupUpstreamSkills(available) : undefined,
      offline: configs
        .map(({ name }) => name)
        .filter((name) => {
          const info = infos.get(name);
          return canProxySkills(info?.config) && info?.status !== 'connected';
        }),
    };
  });
};

const getGroupUpstreamSkills = async (group: string): Promise<GroupUpstreamSkills | undefined> =>
  canProxyUpstreamSkills() ? (await resolveGroupUpstreamSkills(group)).source : undefined;

/** What the group's MCP endpoint serves to the current user, for display. */
export const previewGroupSkills = async (group: string): Promise<GroupSkillPreview> => {
  const { source, offline } = await resolveGroupUpstreamSkills(group);
  const { skills, failed } = await listGroupSkillSources(group, source);
  return { skills, unavailableServers: [...offline, ...failed] };
};

const getMcpServerDescriptor = async (group?: string): Promise<McpServerDescriptor> => {
  const [groupInstructions, skillsDelivery] = await Promise.all([
    getRouteInstructions(group),
    getGroupSkillsDelivery(group),
  ]);
  if (!group || isSmartRoutingGroup(group)) {
    // Built-in smart routing hints first, then the group's own text and the skills hint
    const smartRoutingInstructions =
      group && isSmartRoutingGroup(group) ? await getSmartRoutingInstructions() : undefined;
    const routeServers = await getFilteredServerInfosForGroup(getGroupLookupName(group));
    return {
      routeServers,
      name: config.mcpHubName,
      version: config.mcpHubVersion,
      group,
      instructions: joinInstructions(smartRoutingInstructions, groupInstructions),
      skillsDelivery,
      resourcesSubscribe:
        hasResourceSubscriptionSupport(routeServers.filteredServerInfos) ||
        (await hasGrantedResourceSubscriptionSupport(group, routeServers.filteredServerInfos)),
    };
  }

  const routeServers = await getFilteredServerInfosForGroup(group);
  const { filteredServerInfos } = routeServers;
  const resourcesSubscribe =
    hasResourceSubscriptionSupport(filteredServerInfos) ||
    (await hasGrantedResourceSubscriptionSupport(group, filteredServerInfos));
  const groupSkills = await getGroupUpstreamSkills(group);
  if (filteredServerInfos.length === 1) {
    const [serverInfo] = filteredServerInfos;
    // A group with one visible server is still a group, even if its name matches.
    const proxy =
      serverInfo.config?.type === 'streamable-http' &&
      serverInfo.config.proxySkills !== false &&
      group === serverInfo.name &&
      canProxyUpstreamSkills() &&
      !(await findRouteGroup(group));
    return {
      groupSkills,
      routeServers,
      upstreamSkills: proxy
        ? await withReplicaServerScope(async () => {
            const visible = getVisibleServerByName(group);
            return visible && upstreamSkills(visible, SKILLS_EXTENSION_ID);
          })
        : undefined,
      name: serverInfo.name,
      version: serverInfo.version || config.mcpHubVersion,
      instructions: joinInstructions(groupInstructions, serverInfo.instructions),
      appendGroupSuffix: false,
      // Never substitute the hosted catalog for a missing upstream capability.
      skillsDelivery: proxy ? 'off' : skillsDelivery,
      resourcesSubscribe,
    };
  }

  // A name matching neither a group nor a server yields a valid but empty
  // endpoint; MCP has no error channel for it, so the instructions say why.
  const unknownTarget =
    filteredServerInfos.length === 0 && !(await routeTargetExists(group))
      ? `No group or server named '${group}' exists, so this endpoint exposes no tools.`
      : undefined;

  return {
    name: config.mcpHubName,
    version: config.mcpHubVersion,
    group,
    routeServers,
    instructions: joinInstructions(groupInstructions, unknownTarget),
    appendGroupSuffix: true,
    skillsDelivery,
    groupSkills,
    resourcesSubscribe,
  };
};

export const getMcpServer = async (sessionId?: string, group?: string): Promise<Server> => {
  const descriptor = await getMcpServerDescriptor(
    group || (sessionId ? getGroup(sessionId) : group),
  );

  if (!sessionId) {
    const server = createMcpServer(descriptor.name, descriptor.version, descriptor);
    if (RequestContextService.getInstance().getRequestContext()?.stateless) {
      const lookup = getGroupLookupName(group);
      const { filteredServerInfos, serverConfigsByName } = descriptor.routeServers;
      registerTaskHandlers(server, filteredServerInfos, async (info, name) =>
        withReplicaServerScope(async () => {
          const tool = info.tools.find(
            (t) => normalizeToolNameForServer(info.name, t.name) === name,
          );
          if (!tool) return false;
          const live = await getServerDao().findById(info.name);
          if (
            !live ||
            live.enabled === false ||
            live.id !== info.config?.id ||
            live.owner !== info.config?.owner
          ) return false;
          const directVisible = getVisibleServerByName(info.name);
          if (directVisible && directVisible.client !== info.client) return false;
          if (!directVisible || getDataService().filterData([live]).length === 0) {
            const principal = UserContextService.getInstance().getCurrentUser() as
              | RequestPrincipal
              | null;
            if (
              !(await authorizationService.canAccessServer(
                'server.invoke',
                live,
                principal,
              ))
            ) {
              return false;
            }
            const scoped = getRequestServerPool().find((item) => item.name === info.name);
            if (!scoped || scoped.client !== info.client) return false;
          }
          const enabled = await filterToolsByConfig(info.name, [tool], live);
          const visible = await filterToolsByGroup(
            lookup,
            info.name,
            enabled,
            serverConfigsByName.get(info.name),
          );
          if (!visible.length) return false;
          const policy = await getToolPolicy(group);
          const decision = policy.authorizeAsync
            ? await policy.authorizeAsync(info.name, name, false, 'tool.invoke')
            : policy.authorize(info.name, name);
          return decision.decision !== 'deny';
        }),
      );
    }
    const authorization =
      RequestContextService.getInstance().getRequestContext()?.eventsAuthorization;
    if (group && authorization) {
      const lookup = getGroupLookupName(group);
      const route = lookup ? await findRouteGroup(lookup) : null;
      if (route || group === '$smart') {
        const { filteredServerInfos } = await getFilteredServerInfosForGroup(lookup);
        await registerMcpEventHandlers(
          server,
          route,
          authorization,
          filteredServerInfos,
          subscribeResourceForClient,
          isSmartRoutingGroup(group),
        );
      }
    }
    return server;
  }

  if (!servers[sessionId]) {
    const server = createMcpServer(descriptor.name, descriptor.version, descriptor);
    downstreamServerSessionIds.set(server, sessionId);
    servers[sessionId] = server;
  } else {
    logger.log(`MCP server already exists for sessionId: ${sessionId}`);
  }
  return servers[sessionId];
};

export const deleteMcpServer = (sessionId: string): void => {
  delete servers[sessionId];
  void resourceSubscriptions.unsubscribeSession(sessionId);
  // Clean up any per-session isolated upstream clients for this session
  cleanupIsolatedSession(sessionId);
};

/**
 * Close an isolated upstream client and its transport, killing the whole stdio
 * process tree (to avoid orphaned wrappers like `npx`) when applicable.
 */
const closeIsolatedClient = (serverName: string, client: Client, transport: any): void => {
  const candidateTransport = transport as { pid?: unknown };

  // Before either close(). The SDK's client.close() closes its own transport,
  // and for a stdio transport that is the SIGTERM to the child, so a wrapper
  // such as `npx` that honours it can be gone before any later walk could find
  // the descendants it leaves behind.
  const { pid: stdioPid, captured } = captureStdioTreeSafely(
    serverName,
    () => candidateTransport.pid,
  );

  try {
    client.close();
  } catch (e) {
    logger.warn(`[${serverName}] Error closing isolated client:`, e);
  }

  try {
    transport.close();
  } catch (e) {
    logger.warn(`[${serverName}] Error closing isolated transport:`, e);
  }

  // For stdio transports, kill the whole process tree to avoid orphans
  if (stdioPid) {
    killStdioProcessTree(serverName, stdioPid, captured);
  }
};

/**
 * Clean up per-session isolated upstream clients for a given session.
 * Closes all clients and transports, then removes the session entry.
 */
const cleanupIsolatedSession = (sessionId: string): void => {
  const sessionClients = sessionIsolatedClients.get(sessionId);
  if (sessionClients) {
    for (const [serverName, { client, transport }] of sessionClients) {
      closeIsolatedClient(serverName, client, transport);
    }

    sessionIsolatedClients.delete(sessionId);

    // Clean up any leftover creation locks for this session
    for (const key of isolatedClientCreationLocks.keys()) {
      if (key.startsWith(`${sessionId}:`)) {
        isolatedClientCreationLocks.delete(key);
      }
    }
    logger.log(`Cleaned up isolated clients for session: ${sessionId}`);
  }

  // Drop per-session OpenAPI cookie jars so authenticated state does not
  // outlive the downstream session.
  for (const serverInfo of serverInfos) {
    serverInfo.openApiClient?.clearSessionCookies?.(sessionId);
  }
};

/** Helper to write an isolated session upstream client into the tracking map. */
const setSessionIsolatedClient = (
  sessionId: string,
  serverName: string,
  client: Client,
  transport: any,
): void => {
  let sessionClients = sessionIsolatedClients.get(sessionId);
  if (!sessionClients) {
    sessionClients = new Map();
    sessionIsolatedClients.set(sessionId, sessionClients);
  }
  sessionClients.set(serverName, { client, transport });
};

/**
 * Get or create a per-session isolated upstream client for a server.
 * Used when the server has `perSessionClient: true` in its config.
 * Uses a creation lock to prevent duplicate connections from concurrent calls.
 */
const getOrCreateIsolatedClient = async (
  sessionId: string,
  serverInfo: ServerInfo,
  downstream?: ElicitationTarget,
): Promise<{ client: Client; transport: any }> => {
  // Quick check without lock — already exists
  const sessionClients = sessionIsolatedClients.get(sessionId);
  if (sessionClients) {
    const existing = sessionClients.get(serverInfo.name);
    if (existing && !isElicitationClientClosed(existing.client)) {
      return existing;
    }
  }

  // Use a lock keyed by session+server to prevent concurrent duplicate creation
  const lockKey = `${sessionId}:${serverInfo.name}`;
  const existingLock = isolatedClientCreationLocks.get(lockKey);
  if (existingLock) {
    return existingLock;
  }

  // Attributed to the server alone: the connection outlives the call that opens it.
  const create = async (): Promise<{ client: Client; transport: any }> => {
    // Re-check after acquiring the lock — another call may have created it
    const sessionClientsAfterLock = sessionIsolatedClients.get(sessionId);
    if (sessionClientsAfterLock) {
      const existing = sessionClientsAfterLock.get(serverInfo.name);
      if (existing && !isElicitationClientClosed(existing.client)) {
        return existing;
      }
    }

    const serverConfig = serverInfo.config;
    if (!serverConfig) {
      throw new Error(`Server config not found for isolated server: ${serverInfo.name}`);
    }

    if (!sessionIsolatedClients.has(sessionId)) {
      sessionIsolatedClients.set(sessionId, new Map());
    }

    const reservedClients = sessionIsolatedClients.get(sessionId);
    const generation = serverInfo.runtimeGeneration;
    let transport = await createTransportFromConfig(serverInfo.name, serverConfig);
    const client = createUpstreamMcpClient(
      serverInfo.name,
      () => serverInfo,
      serverConfig,
      downstream,
    );

    try {
      if (serverInfo.runtimeGeneration !== generation) throw new Error('Server runtime changed');
      transport = await connectUpstream(
        client,
        transport,
        serverInfo.options || {},
        resolveUpstreamProtocolMode(
          serverConfig,
          !(downstream instanceof StatelessForm) && Boolean(getElicitationCapabilities(downstream)),
        ) === 'auto'
          ? () => createTransportFromConfig(serverInfo.name, serverConfig)
          : undefined,
      );
      if (serverInfo.runtimeGeneration !== generation) throw new Error('Server runtime changed');
    } catch (connectError) {
      closeIsolatedClient(serverInfo.name, client, transport);
      throw connectError;
    }

    // Guard: the session was cleaned up during the async connect if its map was
    // deleted (identity no longer matches) — close the just-created connection.
    if (sessionIsolatedClients.get(sessionId) !== reservedClients) {
      logger.warn(
        `Session ${sessionId} was deleted during isolated client creation for ${serverInfo.name}, closing new client`,
      );
      closeIsolatedClient(serverInfo.name, client, transport);
      throw new Error(`Session ${sessionId} no longer exists`);
    }

    setSessionIsolatedClient(sessionId, serverInfo.name, client, transport);
    logger.log(`Created isolated client for session ${sessionId} -> ${serverInfo.name}`);

    return { client, transport };
  };
  const createPromise = withServerLogContext(serverInfo.name, create);

  isolatedClientCreationLocks.set(lockKey, createPromise);
  // Release the lock once creation settles. The rejection itself is surfaced to
  // (and handled by) the awaiting caller below; swallow it here so this
  // bookkeeping chain never becomes an unhandled promise rejection.
  void createPromise
    .finally(() => {
      isolatedClientCreationLocks.delete(lockKey);
    })
    .catch(() => undefined);

  return createPromise;
};

export const notifyToolChanged = async (
  name?: string,
  options?: { reportEmbeddingProgress?: boolean },
) => {
  await registerAllTools(false, name, options);
  broadcastToolListChanged();
};

const broadcastListChanged = (
  listType: 'tool' | 'resource' | 'prompt',
  sendNotification: (server: Server) => Promise<void>,
): void => {
  mcpEventBus.publish({ kind: `${listType}s_list_changed` });
  Object.values(servers).forEach((server) => {
    sendNotification(server)
      .then(() => {
        logger.log(`${listType} list changed notification sent successfully`);
      })
      .catch((error) => {
        logger.warn(`Failed to send ${listType} list changed notification:`, error.message);
      });
  });
};

const resolveRouteOwnerPrincipal = async (
  owner?: string,
): Promise<import('./authorizationService.js').RequestPrincipal | null> => {
  if (!owner) {
    return null;
  }
  const user = await getUserDao().findByUsername(owner);
  if (user) {
    return user as import('./authorizationService.js').RequestPrincipal;
  }
  // Unknown/deleted owner: fail closed as a non-admin principal with no group memberships.
  return { username: owner, isAdmin: false, userGroups: [] };
};

const canRouteOwnerUse = async (routeInfo: ServerInfo, member: ServerInfo): Promise<boolean> => {
  const ownerPrincipal = await resolveRouteOwnerPrincipal(routeInfo.owner);
  return !ownerPrincipal || authorizationService.can('server.discover', member, ownerPrincipal);
};

const evaluateRouteServerForOwner = async (
  routeInfo: ServerInfo,
  inventory: ServerInfo[],
  extraCheck?: (member: ServerInfo) => boolean,
): Promise<import('../types/index.js').RouteValidationStatus> => {
  const ownerPrincipal = await resolveRouteOwnerPrincipal(routeInfo.owner);
  return evaluateRouteServer(routeInfo, inventory, new Date(), (member) => {
    if (ownerPrincipal && !authorizationService.can('server.discover', member, ownerPrincipal)) {
      return false;
    }
    if (extraCheck && !extraCheck(member)) {
      return false;
    }
    return true;
  });
};

// The tools last handed to the search index for each shared route entry.
const indexedRouteTools = new WeakMap<ServerInfo, { tools: Tool[]; at: number }>();
// Dashboard polls re-evaluate routes, so a failing index must not be retried each time.
const ROUTE_INDEX_RETRY_MS = 60_000;

/** Evaluate a shared route entry and keep its search index in step with its tools. */
const evaluateSharedRoute = async (routeInfo: ServerInfo): Promise<void> => {
  const { status, primary } = await evaluateRouteServerForOwner(routeInfo, serverInfos);
  // Like any disconnected server, a route keeps its rows through an outage.
  if (status !== 'ok') return;
  // A primary that has connected but not listed its tools yet is not an empty one.
  const primaryInfo = getServerByName(primary ?? '');
  if (
    routeInfo.tools.length === 0 &&
    !(primaryInfo && getServerCacheVersions(primaryInfo).tools > 0)
  ) {
    return;
  }
  const indexed = indexedRouteTools.get(routeInfo);
  const shouldRetry =
    needsToolEmbeddingSyncRetry(routeInfo) &&
    Date.now() - (indexed?.at ?? 0) >= ROUTE_INDEX_RETRY_MS;
  if (!shouldRetry && isDeepStrictEqual(indexed?.tools, routeInfo.tools)) return;
  indexedRouteTools.set(routeInfo, { tools: routeInfo.tools, at: Date.now() });
  trackToolEmbeddingSync(
    routeInfo,
    syncToolsAsVectorEmbeddings(routeInfo.name, routeInfo.tools, {
      knownRuntimeToolNames: routeInfo.tools.map((tool) => tool.name),
    }),
    '[EMBED_SYNC_ERROR] Failed to sync route tool embeddings',
  );
};

const revalidateAllRouteServers = async (): Promise<void> => {
  for (const info of serverInfos) {
    if (isRouteServerInfo(info) && info.enabled !== false) {
      await evaluateSharedRoute(info);
    }
  }
};

/**
 * Routes as the current request sees them, for Smart Routing. A route is left out
 * when the caller cannot see its primary, whose tools it would otherwise reveal.
 */
const resolveRoutesForRequest = async (infos: ServerInfo[]): Promise<ServerInfo[]> => {
  const resolved = await Promise.all(
    infos.map(async (info) => {
      if (!isRouteServerInfo(info) || info.enabled === false) return info;
      if (!getVisibleServerByName(info.config?.route?.primary ?? '')) return undefined;
      const copy = { ...info };
      await evaluateRouteServerForOwner(copy, getRequestServers(serverInfos));
      return copy;
    }),
  );
  return resolved.filter((info): info is ServerInfo => info !== undefined);
};

/**
 * A route as `viewer` sees it in the dashboard. Personal servers only connect per
 * user, so a route over them is as healthy as the viewer's own connections.
 */
const presentRouteForViewer = async (
  routeInfo: ServerInfo,
  viewer: RequestPrincipal | null,
  loadOwn: (info: ServerInfo) => Promise<ServerInfo>,
): Promise<ServerInfo> => {
  const route = routeInfo.config?.route;
  if (!route || !viewer?.username || routeInfo.enabled === false) return routeInfo;
  const targets = new Set([route.primary, ...Object.values(route.members)]);
  const personal = serverInfos.filter(
    (info) =>
      targets.has(info.name) &&
      hasPersonalAuthentication(info.config) &&
      authorizationService.can('server.discover', info, viewer),
  );
  if (!personal.length) return routeInfo;
  const own = new Map(
    await Promise.all(
      personal.map(async (info) => [info.name, await loadOwn(info)] as const),
    ),
  );
  const copy = { ...routeInfo };
  await evaluateRouteServerForOwner(
    copy,
    serverInfos.map((info) => own.get(info.name) ?? info),
  );
  return copy;
};

export const recheckRouteServer = async (
  name: string,
  principal?: import('./authorizationService.js').RequestPrincipal | null,
): Promise<import('../types/index.js').RouteValidationStatus | null> => {
  const routeInfo = serverInfos.find((info) => info.name === name);
  if (!routeInfo || !isRouteServerInfo(routeInfo)) {
    return null;
  }

  const ownerPrincipal = await resolveRouteOwnerPrincipal(routeInfo.owner);
  const isMemberPermitted = (member: ServerInfo): boolean => {
    if (ownerPrincipal && !authorizationService.can('server.discover', member, ownerPrincipal)) {
      return false;
    }
    if (principal && !authorizationService.can('server.discover', member, principal)) {
      return false;
    }
    return true;
  };

  // Refresh live tool lists on connected member servers when possible so manual
  // re-checks detect upstream changes immediately.
  const memberNames = new Set(Object.values(routeInfo.config?.route?.members ?? {}));
  if (routeInfo.config?.route?.primary) {
    memberNames.add(routeInfo.config.route.primary);
  }
  // The caller's own view of members that connect with personal credentials.
  const own = new Map<string, ServerInfo>();
  await Promise.allSettled(
    [...memberNames].map(async (memberName) => {
      const shared = serverInfos.find((info) => info.name === memberName);
      if (!shared || shared.enabled === false || !isMemberPermitted(shared)) return;
      const isPersonal = hasPersonalAuthentication(shared.config);
      let release: (() => void) | undefined;
      try {
        let member = shared;
        if (isPersonal) {
          if (!principal?.username) return;
          const lease = await principalRuntimes.acquire(memberName, principal);
          release = lease.release;
          member = lease.info;
          own.set(memberName, member);
        }
        if (member.status !== 'connected' || !member.client) return;
        const result = await member.client.listTools({}, member.options || {});
        if (Array.isArray(result?.tools)) {
          const normalizedTools = result.tools.map((tool) =>
            normalizeToolForCache(member.name, tool),
          );
          // Later list-changed notifications compare against this cache, so a change
          // must also reach the snapshot and search index now.
          if (isDeepStrictEqual(member.tools, normalizedTools)) {
            member.tools = preserveListFreshness(result.tools, normalizedTools);
          } else if (isPersonal) {
            updatePersonalToolsCache(member, result.tools, normalizedTools);
          } else {
            updateServerToolsCache(member, result.tools, { normalizedTools });
          }
        }
        const serverVersion = member.client.getServerVersion?.();
        if (serverVersion) {
          member.version = serverVersion.version;
          member.serverInfoName = serverVersion.name;
        }
      } catch (error) {
        logger.warn(`Failed to refresh tools for route member '${memberName}'`, {
          error: summarizeErrorForLogging(error),
        });
      } finally {
        release?.();
      }
    }),
  );

  // Shared state follows the owner only; the requester's view stays in a copy.
  await evaluateSharedRoute(routeInfo);
  const status = evaluateRouteServer(
    { ...routeInfo },
    serverInfos.map((info) => own.get(info.name) ?? info),
    new Date(),
    isMemberPermitted,
  );
  broadcastListChanged('tool', (server) => server.sendToolListChanged());
  return status;
};

export const broadcastToolListChanged = (): void => {
  void revalidateAllRouteServers().catch((error) => {
    logger.warn('Failed to revalidate route servers:', summarizeErrorForLogging(error));
  });
  broadcastListChanged('tool', (server) => server.sendToolListChanged());
};

export const broadcastResourceListChanged = (): void => {
  broadcastListChanged('resource', (server) => server.sendResourceListChanged());
};

export const broadcastPromptListChanged = (): void => {
  broadcastListChanged('prompt', (server) => server.sendPromptListChanged());
};

export const updateServerInfoVisibility = (
  serverName: string,
  visibility: ServerConfig['visibility'],
  sharedWithUsers?: string[],
  sharedWithUserGroups?: string[],
  allowGroupGrants?: boolean,
): void => {
  const serverInfo = getServerByName(serverName);
  if (!serverInfo) {
    return;
  }

  serverInfo.visibility = visibility;
  serverInfo.sharedWithUsers = sharedWithUsers;
  serverInfo.sharedWithUserGroups = sharedWithUserGroups;

  if (serverInfo.config) {
    serverInfo.config = {
      ...serverInfo.config,
      visibility,
      sharedWithUsers,
      sharedWithUserGroups,
      ...(allowGroupGrants !== undefined ? { allowGroupGrants } : {}),
    };
  }
};

type ServerInfoMetadata = Pick<
  ServerConfig,
  'tags' | 'description' | 'repositoryUrl' | 'documentationUrl'
>;

// Hot-update runtime metadata; an undefined field is removed so cleared values do not linger.
// Returns a copy so a config object shared with the DAO is never mutated.
const withServerMetadata = (config: ServerConfig, metadata: ServerInfoMetadata): ServerConfig => {
  const next: Record<string, unknown> = { ...config };
  for (const key of ['tags', 'description', 'repositoryUrl', 'documentationUrl'] as const) {
    if (metadata[key] === undefined) {
      delete next[key];
    } else {
      next[key] = metadata[key];
    }
  }
  return next as ServerConfig;
};

export const updateServerInfoMetadata = (
  serverName: string,
  metadata: ServerInfoMetadata,
): void => {
  const serverInfo = getServerByName(serverName);
  if (serverInfo?.config) {
    serverInfo.config = withServerMetadata(serverInfo.config, metadata);
  }
};

// Point a live route at renamed members; the caller broadcasts, which re-evaluates it.
export const updateServerInfoRoute = (serverName: string, route: ServerConfig['route']): void => {
  const serverInfo = getServerByName(serverName);
  if (serverInfo?.config) {
    serverInfo.config = { ...serverInfo.config, route };
  }
};

// Strip read-time metadata that never affects the live transport or spawned tool list.
const withoutReadOnlyMetadata = (config: ServerConfig | undefined): ServerConfig | undefined => {
  if (!config) return config;
  const {
    tags: _tags,
    repositoryUrl: _repositoryUrl,
    documentationUrl: _documentationUrl,
    tools,
    ...rest
  } = config;
  if (!tools) {
    return rest as ServerConfig;
  }
  const strippedTools = Object.fromEntries(
    Object.entries(tools).flatMap(([toolName, toolConfig]) => {
      if (!toolConfig || typeof toolConfig !== 'object') {
        return [[toolName, toolConfig] as const];
      }
      const { tags: _toolTags, ...toolRest } = toolConfig;
      // Drop empty default-only entries so removing the last tool tag matches an absent tools map.
      const isDefaultOnly =
        toolRest.enabled !== false && Object.keys(toolRest).every((key) => key === 'enabled');
      return isDefaultOnly ? [] : ([[toolName, toolRest]] as const);
    }),
  );
  return Object.keys(strippedTools).length > 0
    ? ({ ...rest, tools: strippedTools } as ServerConfig)
    : (rest as ServerConfig);
};

// Refresh a server's own embedding row (tags/description changed) without touching tool rows.
export const syncServerMetadataEmbedding = (serverName: string): void => {
  const serverInfo = getServerByName(serverName);
  if (!serverInfo || serverInfo.enabled === false) {
    return;
  }
  syncToolsAsVectorEmbeddings(serverName, [], {
    partial: true,
    serverMetadataOnly: true,
  }).catch((error) => {
    logger.warn(`[EMBED_SYNC_ERROR] Failed to sync metadata embedding for server "${serverName}"`);
    logger.error('Error syncing server metadata embedding', { serverName, error });
  });
};

export const syncToolEmbedding = async (serverName: string, toolName: string) => {
  const serverInfo = getServerByName(serverName);
  if (!serverInfo) {
    logger.warn(`Server not found: ${serverName}`);
    return;
  }
  // The runtime cache names tools with the server prefix, but a direct API call
  // (or a client that only knows the upstream name) may pass the bare name.
  // Match both, mirroring the dual lookup used for the disabled-tool check, so a
  // description update always reaches the right tool (see #1198).
  const tool =
    serverInfo.tools.find((t) => t.name === toolName) ??
    serverInfo.tools.find((t) => normalizeToolNameForServer(serverInfo.name, t.name) === toolName);
  if (!tool) {
    logger.warn(`Tool not found: ${toolName} on server: ${serverName}`);
    return;
  }
  if (isAppOnlyTool(tool)) {
    return;
  }
  // Save tool as vector embedding for search via centralized scheduler
  enqueueSingleToolSync(serverName, tool, prepareToolsForEmbedding).catch((error) => {
    logger.warn(
      `[EMBED_SYNC_ERROR] Failed to sync embedding for tool "${toolName}" on server "${serverName}"`,
    );
    logger.error('Error syncing single tool embedding', { serverName, toolName, error });
  });
};

// Helper function to clean $schema field from inputSchema
const cleanInputSchema = (schema: any): any => {
  if (!schema || typeof schema !== 'object') {
    return schema;
  }

  const cleanedSchema = { ...schema };
  delete cleanedSchema.$schema;

  return cleanedSchema;
};

export const normalizeToolForCache = (serverName: string, tool: McpTool): Tool => {
  return {
    ...tool,
    name: `${serverName}${getNameSeparator()}${tool.name}`,
    description: tool.description || '',
    inputSchema: cleanInputSchema(tool.inputSchema || {}),
  };
};

const hasDescriptionOverride = (config?: { description?: string }): boolean => {
  return Boolean(config && typeof config.description === 'string');
};

const resolveDescriptionOverride = (
  defaultDescription: string | undefined,
  config?: { description?: string },
): string => {
  return hasDescriptionOverride(config) ? config?.description || '' : defaultDescription || '';
};

// The dashboard/API projection keeps the full input schema (the dashboard
// lists every parameter to choose what to hide) and reports the configured list.
const buildToolWithDescriptionMetadata = (tool: Tool, toolConfig?: ToolConfig): Tool => {
  const upstreamDescription = tool.description || '';
  const toolTags = normalizeTagList(toolConfig?.tags);

  return {
    ...tool,
    description: resolveDescriptionOverride(upstreamDescription, toolConfig),
    defaultDescription: upstreamDescription,
    hasDescriptionOverride: hasDescriptionOverride(toolConfig),
    ...(toolTags.length > 0 ? { tags: toolTags } : {}),
    ...(toolConfig?.hiddenParams?.length ? { hiddenParams: toolConfig.hiddenParams } : {}),
    ...(toolConfig?.disableResultCompression === true ? { disableResultCompression: true } : {}),
    ...(toolConfig?.fileStaging ? { fileStaging: toolConfig.fileStaging } : {}),
    enabled: toolConfig?.enabled !== false,
  };
};

// Apply any per-tool description override, tags, and hidden parameters before
// the tool text is embedded for Smart Routing search. Deliberately narrower
// than buildToolWithDescriptionMetadata: only `description` (plus the
// hasDescriptionOverride marker used by the tool-set hash), `tags`, and
// `inputSchema` are touched, so serverInfo.tools (built by
// normalizeToolForCache/updateServerToolsCache) still never carries `enabled` --
// preserving the existing invariant that execution gating reads the persisted
// config directly, not this projection. Without this step, overrides only
// affected client-facing output (tools/list, describe_tool, dashboard) while
// search_tools embeddings kept ranking against the raw upstream description (#1198).
const applyDescriptionOverridesForEmbedding = async (
  serverName: string,
  tools: Tool[],
  knownRuntimeToolNames?: readonly string[],
): Promise<Tool[]> => {
  const serverConfig = await getServerDao().findById(serverName);
  if (!serverConfig?.tools) {
    return tools;
  }
  const globalServerTools = getServerByName(serverName)?.tools;
  const runtimeNames =
    globalServerTools && globalServerTools.length > 0
      ? globalServerTools.map((tool) => tool.name)
      : (knownRuntimeToolNames ?? []);
  return tools.map((tool) => {
    const toolConfig = findToolConfig(serverConfig.tools, serverName, tool.name, runtimeNames);
    const visibleTool = applyHiddenParams(tool, toolConfig);
    const toolTags = normalizeTagList(toolConfig?.tags);
    return {
      ...visibleTool,
      ...(hasDescriptionOverride(toolConfig)
        ? {
            description: resolveDescriptionOverride(tool.description, toolConfig),
            hasDescriptionOverride: true,
          }
        : {}),
      ...(toolTags.length > 0 ? { tags: toolTags } : {}),
    };
  });
};

const prepareToolsForEmbedding = async (
  serverName: string,
  tools: Tool[],
  knownRuntimeToolNames?: readonly string[],
): Promise<Tool[]> => {
  const toolsWithOverrides = await applyDescriptionOverridesForEmbedding(
    serverName,
    tools,
    knownRuntimeToolNames,
  );
  return filterModelVisibleTools(toolsWithOverrides);
};

export const syncToolsAsVectorEmbeddings = (
  serverName: string,
  tools: Tool[],
  options?: {
    reportProgress?: boolean;
    partial?: boolean;
    serverMetadataOnly?: boolean;
    knownRuntimeToolNames?: readonly string[];
  },
): Promise<void> => enqueueServerSync(serverName, tools, options, prepareToolsForEmbedding);

/**
 * Embed the tools of a credential server, which never connects globally.
 * Tools disabled in the server's tools config are never embedded: search
 * filters them out of the hits anyway, but only after they have taken result
 * slots. A toggle reaches the index without extra wiring: the tools config is
 * part of the runtime revision, so the next acquire reconnects and re-syncs.
 *
 * Two callers, two scopes:
 * - `partial: true` (every per-user connect): the list is what one user's
 *   credentials show, and users may see different tools. The rows of the
 *   listed, enabled tools are added or refreshed and nothing else is pruned,
 *   so tools only other users see stay indexed. The listed tools that are
 *   disabled are removed by name, queued before the sync.
 * - otherwise (the reindex endpoint, which passes the union of every binding's
 *   tools): the list is complete, so rows of tools outside it are pruned.
 *
 * A route over this server has no tools outside a user's request either, so its
 * rows are written here too, from the same list.
 *
 * Resolves to the number of tools handed to the vector store.
 */
export const syncCredentialServerToolEmbeddings = async (
  serverName: string,
  tools: Tool[],
  options?: { reportProgress?: boolean; partial?: boolean },
): Promise<number> => {
  const batchRuntimeNames = tools.map((tool) => tool.name);
  const enabledTools = await filterToolsByConfig(serverName, tools, undefined, true);
  if (options?.partial) {
    const enabledNames = new Set(enabledTools.map((tool) => tool.name));
    const disabledNames = tools
      .map((tool) => tool.name)
      .filter((toolName) => !enabledNames.has(toolName));
    if (disabledNames.length > 0) {
      void enqueueToolRemoval(serverName, disabledNames).catch(() => undefined);
    }
  }
  await syncToolsAsVectorEmbeddings(serverName, enabledTools, {
    ...options,
    knownRuntimeToolNames: batchRuntimeNames,
  });
  for (const route of serverInfos) {
    if (route.enabled === false || route.config?.route?.primary !== serverName) continue;
    const primary = getServerByName(serverName);
    if (!primary || !(await canRouteOwnerUse(route, primary))) continue;
    await syncCredentialServerToolEmbeddings(
      route.name,
      projectPrimaryToolsForRoute(route.name, { name: serverName, tools }),
      options?.partial ? { partial: true } : undefined,
    );
  }
  return enabledTools.length;
};

const normalizePromptForCache = (serverName: string, prompt: McpPrompt) => {
  return normalizePromptForList({
    ...prompt,
    name: `${serverName}${getNameSeparator()}${prompt.name}`,
  });
};

const normalizeResourceForCache = (resource: McpResource): Resource => {
  return normalizeResourceForList(resource);
};

// Resource URIs are the identity of a resource within one upstream. A hub that
// points back at itself can re-list the same URI several times while its list
// notification is in flight; keeping only the first occurrence prevents that
// echo from growing the cache even before instance-level self detection runs.
const normalizeResourcesForCache = (resources: McpResource[]): Resource[] => {
  const seen = new Set<string>();
  return resources
    .filter((resource) => {
      if (seen.has(resource.uri)) return false;
      seen.add(resource.uri);
      return true;
    })
    .map(normalizeResourceForCache);
};

// Store all server information
let serverInfos: ServerInfo[] = [];
registerServerIdRemapListener('file-mode-runtime', (oldId, newId, manager) => {
  if (manager) return;
  // File-mode metadata edits can backfill an ID without reconnecting the server.
  const info = serverInfos.find((server) => server.config?.id === oldId);
  if (info?.config) info.config = { ...info.config, id: newId };
});

/**
 * How many upstream connections an initialization pass may open at once.
 * Unset, empty or `0` keeps the previous behaviour of connecting every enabled
 * server in parallel. Read per pass so a restart is enough to change it.
 */
const resolveStartupConcurrency = (): number => {
  const raw = process.env.STARTUP_CONNECT_CONCURRENCY?.trim();
  if (!raw) {
    return 0;
  }

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    logger.warn(
      `Ignoring invalid STARTUP_CONNECT_CONCURRENCY="${raw}"; expected a non-negative integer. Connecting without a limit.`,
    );
    return 0;
  }

  return parsed;
};

type ConnectGate = {
  run: <T>(start: () => Promise<T>, isStillWanted?: () => boolean) => Promise<T>;
};

/**
 * Rejection reason for a queued connection that was dropped before it started,
 * because the server it belonged to was disabled, removed or superseded while
 * it waited for a slot. Not a connection failure: nothing was spawned and there
 * is nothing wrong with the server, so callers report it as a cancellation
 * rather than marking the server as failed.
 */
class QueuedConnectCancelledError extends Error {
  constructor() {
    super('Queued connection was cancelled before it started');
    this.name = 'QueuedConnectCancelledError';
  }
}

/**
 * Defers the *invocation* of a connect rather than wrapping its promise, so a
 * server waiting for a slot has not started its request yet and its timeout
 * budget is not spent queueing. A limit of 0 runs everything immediately.
 *
 * Because work waits here, what the operator wants can change while it waits -
 * a queued server may be disabled, removed or replaced by a later pass. The
 * `isStillWanted` guard is therefore evaluated when the slot is granted, not
 * when the work is queued; a queued entry that is no longer wanted is cancelled
 * and its slot handed straight to the next in line.
 */
const createConnectGate = (limit: number): ConnectGate => {
  if (limit <= 0) {
    // Nothing queues, so nothing can go stale while it waits.
    return { run: (start) => start() };
  }

  let active = 0;
  const waiting: Array<() => void> = [];

  const startNextWaiting = () => {
    waiting.shift()?.();
  };

  const release = () => {
    active -= 1;
    startNextWaiting();
  };

  return {
    run: <T>(start: () => Promise<T>, isStillWanted?: () => boolean): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const begin = () => {
          if (isStillWanted && !isStillWanted()) {
            // The slot was never taken, so pass it on rather than release it.
            reject(new QueuedConnectCancelledError());
            startNextWaiting();
            return;
          }

          active += 1;
          start().then(resolve, reject).finally(release);
        };

        if (active < limit) {
          begin();
        } else {
          waiting.push(begin);
        }
      }),
  };
};

// Bumped by every initializeClientsFromSettings pass. Connections are started
// fire-and-forget and settle long after the pass that started them returned, so
// a callback needs to know whether a later pass has run before it writes its
// result anywhere. See the `liveServerInfo` helper in that function.
let initGeneration = 0;

// Header-dependent discovery must never publish descriptors or embeddings globally.
const requestDiscoveryInfos = new WeakSet<ServerInfo>();

// Request-scoped runtimes minus server exclusions from a system bearer key. This is the
// candidate pool for both direct visibility and group grants; it never widens key scope.
const getRequestServerPool = (): ServerInfo[] => {
  const scoped = getRequestServers(serverInfos);
  // A system key with accessType 'exclude' hides its excluded servers (and the
  // members of excluded groups, already expanded by the auth layer) from every
  // listing, call resolution and smart-routing surface that reads this list.
  const excludedServers = RequestContextService.getInstance().getBearerKeyExclusions();
  if (!excludedServers || excludedServers.length === 0) {
    return scoped;
  }
  const excluded = new Set(excludedServers);
  return scoped.filter((serverInfo) => !excluded.has(serverInfo.name));
};

const getVisibleServerInfos = (): ServerInfo[] =>
  getDataService().filterData(getRequestServerPool());

const getVisibleServerByName = (name: string): ServerInfo | undefined => {
  return getVisibleServerInfos().find((serverInfo) => serverInfo.name === name);
};

export const withPersonalKeyServers = async <T>(
  allowedIds: readonly string[],
  action: () => Promise<T>,
): Promise<T> => {
  const context = RequestContextService.getInstance().getRequestContext();
  if (context) context.serverScopedKey = true;

  const ids = new Set(allowedIds);
  const liveServers = await listVisiblePersonalKeyServers(
    UserContextService.getInstance().getCurrentUser(),
  );
  const allowedByName = new Map(
    liveServers
      .filter(({ id, enabled }) => ids.has(id) && enabled !== false)
      .map(({ name, id }) => [name, id]),
  );
  return withRequestServers(
    getRequestServers(serverInfos).filter(
      ({ name, config }) => config?.id && allowedByName.get(name) === config.id,
    ),
    action,
  );
};

// A system 'servers' key sees only the servers it names. Hub built-ins stay
// available on routes that already resolved to a validated target.
export const withKeyAllowedServers = async <T>(
  allowedNames: readonly string[],
  action: () => Promise<T>,
  { suppressHubBuiltins = false }: { suppressHubBuiltins?: boolean } = {},
): Promise<T> => {
  const context = RequestContextService.getInstance().getRequestContext();
  if (context && suppressHubBuiltins) context.serverScopedKey = true;
  const allowed = new Set(allowedNames);
  return withRequestServers(
    getRequestServers(serverInfos).filter(({ name }) => allowed.has(name)),
    action,
  );
};

// Per-session upstream clients for isolated servers (perSessionClient: true).
// Map<sessionId, Map<serverName, { client, transport }>>
const sessionIsolatedClients = new Map<string, Map<string, { client: Client; transport: any }>>();

// Locks to prevent concurrent creation of the same isolated client
const isolatedClientCreationLocks = new Map<string, Promise<any>>();

// Explicit application state for modern clients, independent of MCP transports.
// Active calls pin entries; idle state expires and admission is bounded.
const CLIENT_STATE_IDLE_MS = 30 * 60 * 1000;
const MAX_CLIENT_STATES = 1000;
const clientStates = new Map<
  string,
  { active: number; lastUsed: number; cookieClients: Set<NonNullable<ServerInfo['openApiClient']>> }
>();
let clientStateSweep: ReturnType<typeof setInterval> | undefined;

const removeClientState = (id: string): void => {
  const state = clientStates.get(id);
  if (!state) return;
  clientStates.delete(id);
  cleanupIsolatedSession(id);
  for (const client of state.cookieClients) client.clearSessionCookies(id);
};

const acquireClientState = (
  serverInfo: ServerInfo,
  openAiSession?: unknown,
  restId?: string,
  form = false,
): { id: string; release: () => void } => {
  if (restId) return retainClientState(serverInfo, restId);
  const contextService = RequestContextService.getInstance();
  const scope = contextService.getRequestContext()?.clientStateScope;
  const explicitHandle = contextService.getHeader('x-mcphub-state-id');
  if (!scope) {
    throw new Error(
      'Stateful tools on stateless MCP require authenticated bearer access and an application state handle',
    );
  }

  let handle: string;
  if (explicitHandle !== undefined) {
    if (
      typeof explicitHandle !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(explicitHandle)
    ) {
      throw new Error('X-MCPHub-State-Id must be a UUID v4');
    }
    handle = explicitHandle.toLowerCase();
  } else if (typeof openAiSession === 'string' && openAiSession.trim()) {
    handle = `openai:${createHash('sha256').update(openAiSession).digest('hex')}`;
  } else {
    throw new Error(
      'Stateful tools on stateless MCP require X-MCPHub-State-Id (UUID v4) or _meta["openai/session"]',
    );
  }

  // Legacy initialize fixes capabilities for the lifetime of an isolated connection.
  // Never lend a form-capable connection to a caller without that capability.
  return retainClientState(serverInfo, `client-state:${scope}:${handle}${form ? ':form' : ''}`);
};

const retainClientState = (serverInfo: ServerInfo, id: string) => {
  let state = clientStates.get(id);
  if (state && state.active === 0 && Date.now() - state.lastUsed >= CLIENT_STATE_IDLE_MS) {
    removeClientState(id);
    state = undefined;
  }
  if (!state) {
    if (clientStates.size >= MAX_CLIENT_STATES) {
      throw new Error('Client state capacity reached; retry after idle state expires');
    }
    state = { active: 0, lastUsed: Date.now(), cookieClients: new Set() };
    clientStates.set(id, state);
  }
  if (!clientStateSweep) {
    // Hub-wide, so it must not keep the context of the call that started it.
    clientStateSweep = withServerLogContext(undefined, () =>
      setInterval(() => {
        for (const [key, entry] of clientStates) {
          if (entry.active === 0 && Date.now() - entry.lastUsed >= CLIENT_STATE_IDLE_MS) {
            removeClientState(key);
          }
        }
      }, 60 * 1000),
    );
    clientStateSweep.unref();
  }
  if (serverInfo.openApiClient) state.cookieClients.add(serverInfo.openApiClient);
  state.active++;
  const entry = state;
  return {
    id,
    release: () => {
      entry.active--;
      entry.lastUsed = Date.now();
      if (entry.active === 0 && id.startsWith(temporaryRestPrefix)) removeClientState(id);
    },
  };
};

type StdioGrantConnection = {
  owner: string;
  name: string;
  revoked: boolean;
  started?: boolean;
  release?: () => void;
};

const stdioLaunchChecks = new WeakMap<Transport, () => void | Promise<void>>();
const stdioGrantForTransport = new WeakMap<Transport, StdioGrantConnection>();
// A process can be running before a regular, personal, or session runtime is published.
const stdioConnections = new Map<string, Map<StdioGrantConnection, () => void>>();

export const connectClientWithDiagnostics = async (
  client: Client,
  transport: Transport,
  options?: RequestOptions & { legacyFallbackTransport?: LegacyFallbackTransport },
): Promise<void> => {
  const grant = stdioGrantForTransport.get(transport);
  if (grant) {
    const connections = stdioConnections.get(grant.owner) ?? new Map();
    stdioConnections.set(grant.owner, connections);
    connections.set(grant, () => {
      grant.revoked = true;
      closeIsolatedClient(grant.name, client, transport);
    });
    grant.release = () => {
      connections.delete(grant);
      if (!connections.size) stdioConnections.delete(grant.owner);
      grant.started = false;
      grant.release = undefined;
    };
  }
  try {
    // The SDK spawns a disposable STDIO probe before calling the session transport's start().
    // Check the owner before both launches. The SDK handles STDIO fallback on the session
    // transport, keeping it under the same grant even when the probe process exits.
    const checkLaunch = stdioLaunchChecks.get(transport);
    if (checkLaunch) await checkLaunch();
    await client.connect(
      transport,
      transport instanceof StdioClientTransport && options?.legacyFallbackTransport
        ? { ...options, legacyFallbackTransport: undefined }
        : options,
    );
    if (grant?.revoked) throw new Error(STDIO_PERMISSION_REVOKED);
  } catch (error) {
    if (grant?.started) closeIsolatedClient(grant.name, client, transport);
    cleanupTransportProxychainsConfig(transport);
    throw addStdioErrorContext(error, transport);
  } finally {
    if (grant && !grant.started) grant.release?.();
  }
};

/**
 * Connects an upstream and returns the transport that actually connected. In
 * auto mode the client retries the legacy handshake on a fresh transport when
 * the `server/discover` probe fails without an era verdict, so the caller's
 * original transport can be the spent one.
 */
const connectUpstream = async <T extends Transport>(
  client: Client,
  transport: T,
  options: RequestOptions | undefined,
  legacyFallbackTransport?: LegacyFallbackTransport,
): Promise<T> => {
  await connectClientWithDiagnostics(
    client,
    transport,
    legacyFallbackTransport ? { ...options, legacyFallbackTransport } : options,
  );
  return (client.transport as T | undefined) ?? transport;
};

// Track servers pending a cache-refresh reinstall.
// Consumed once by createTransportFromConfig on the next reconnect.
const pendingReinstalls = new Set<string>();

// Test-only helper to set serverInfos directly. Not for production use.
export const setServerInfosForTest = (infos: ServerInfo[]): void => {
  serverInfos = infos;
};

// Test-only helper to register a per-session isolated upstream client, so the
// close path for those can be exercised. Not for production use.
export const setIsolatedClientForTest = (
  sessionId: string,
  serverName: string,
  entry: { client: Client; transport: unknown },
): void => {
  const existing = sessionIsolatedClients.get(sessionId) ?? new Map();
  existing.set(serverName, entry as { client: Client; transport: any });
  sessionIsolatedClients.set(sessionId, existing);
};

const serverCacheVersions = new WeakMap<
  ServerInfo,
  { tools: number; prompts: number; resources: number }
>();

const getServerCacheVersions = (serverInfo: ServerInfo) => {
  let versions = serverCacheVersions.get(serverInfo);
  if (!versions) {
    versions = { tools: 0, prompts: 0, resources: 0 };
    serverCacheVersions.set(serverInfo, versions);
  }
  return versions;
};

export const updateServerToolsCache = (
  serverInfo: ServerInfo,
  tools: McpTool[],
  options?: {
    reportEmbeddingProgress?: boolean;
    restored?: boolean;
    normalizedTools?: Tool[];
  },
): void => {
  getServerCacheVersions(serverInfo).tools += 1;
  if (!options?.restored) recordCapabilitySnapshot(serverInfo, tools);
  const normalizedTools =
    options?.normalizedTools ?? tools.map((tool) => normalizeToolForCache(serverInfo.name, tool));
  serverInfo.tools = preserveListFreshness(tools, normalizedTools);
  trackToolEmbeddingSync(
    serverInfo,
    syncToolsAsVectorEmbeddings(serverInfo.name, serverInfo.tools, {
      reportProgress: options?.reportEmbeddingProgress === true,
      knownRuntimeToolNames: serverInfo.tools.map((tool) => tool.name),
    }),
    '[EMBED_SYNC_ERROR] Failed to sync tool embeddings',
  );
};

// One user's view of a personal server: never shared, and never the whole index.
const updatePersonalToolsCache = (
  serverInfo: ServerInfo,
  tools: McpTool[],
  normalizedTools: Tool[],
): void => {
  recordCapabilitySnapshot(serverInfo, tools);
  serverInfo.tools = preserveListFreshness(tools, normalizedTools);
  trackToolEmbeddingSync(
    serverInfo,
    syncCredentialServerToolEmbeddings(serverInfo.name, serverInfo.tools, { partial: true }),
    '[EMBED_SYNC_ERROR] Failed to sync personal tool embeddings',
  );
};

const updateServerPromptsCache = (
  serverInfo: ServerInfo,
  prompts: McpPrompt[],
  normalizedPrompts?: ServerInfo['prompts'],
): void => {
  getServerCacheVersions(serverInfo).prompts += 1;
  serverInfo.prompts = preserveListFreshness(
    prompts,
    normalizedPrompts ?? prompts.map((prompt) => normalizePromptForCache(serverInfo.name, prompt)),
  );
};

const updateServerResourcesCache = (
  serverInfo: ServerInfo,
  resources: McpResource[],
  normalizedResources?: Resource[],
): void => {
  getServerCacheVersions(serverInfo).resources += 1;
  serverInfo.resources = preserveListFreshness(
    resources,
    normalizedResources ?? normalizeResourcesForCache(resources),
  );
};

const updateServerResourceTemplatesCache = (
  serverInfo: ServerInfo,
  resourceTemplates: UpstreamResourceTemplate[] | undefined,
): void => {
  serverInfo.resourceTemplates = Array.isArray(resourceTemplates) ? resourceTemplates : [];
};

// Deterministic local SDK validation / unsupported-method errors and JSON-RPC
// MethodNotFound (-32601) will not clear through reconnect backoff.
const DETERMINISTIC_DISCOVERY_SDK_ERROR_CODES = new Set<string>([
  'INVALID_RESULT',
  'UNSUPPORTED_RESULT_TYPE',
  'CAPABILITY_NOT_SUPPORTED',
  'METHOD_NOT_SUPPORTED_BY_PROTOCOL_VERSION',
]);
const JSON_RPC_METHOD_NOT_FOUND = -32601;

const isDeterministicCapabilityDiscoveryError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && DETERMINISTIC_DISCOVERY_SDK_ERROR_CODES.has(code)) {
    return true;
  }
  return code === JSON_RPC_METHOD_NOT_FOUND;
};

// Best effort: many servers do not implement resources/templates/list.
const refreshServerResourceTemplatesCache = async (
  getTarget: () => ServerInfo | undefined,
  client: Client,
  options?: RequestOptions,
  owner: Client = client,
): Promise<UpstreamResourceTemplate[] | undefined> => {
  try {
    if (!client.getServerCapabilities?.()?.resources) return undefined;
    const { resourceTemplates } = await client.listResourceTemplates({}, options || {});
    const target = getTarget();
    if (target && target.client === owner && target.status !== 'disconnected') {
      updateServerResourceTemplatesCache(target, resourceTemplates);
    }
    return resourceTemplates;
  } catch (error) {
    logger.debug('Failed to list resource templates for server', {
      serverName: getTarget()?.name,
      error: summarizeErrorForLogging(error),
    });
    return undefined;
  }
};

// Modern HTTP has no list-changed push stream. Refresh only the lists needed
// by the current request; TTL and in-flight work are scoped to the live client.
const refreshModernServerLists = async (
  info: ServerInfo,
  fields: Array<Exclude<UpstreamList, 'templates'>>,
): Promise<void> => {
  const client = info.client;
  if (
    !client ||
    client.getProtocolEra?.() !== 'modern' ||
    info.enabled === false ||
    info.status !== 'connected'
  )
    return;
  if (isHubSelfConnection(client)) return;
  const capabilities = client.getServerCapabilities();
  const current = () =>
    info.client === client && info.enabled !== false && info.status === 'connected';
  await Promise.all(
    fields.map(async (field) => {
      if (!capabilities?.[field]) return;
      await revalidateUpstreamList(client, field, async () => {
        if (field === 'tools') {
          const { tools } = await client.listTools({}, info.options || {});
          if (!current()) return;
          const normalized = tools.map((tool) => normalizeToolForCache(info.name, tool));
          const changed = !isDeepStrictEqual(info.tools, normalized);
          if (hasPersonalAuthentication(info.config) || requestDiscoveryInfos.has(info)) {
            info.tools = preserveListFreshness(tools, normalized);
            if (!requestDiscoveryInfos.has(info)) {
              if (changed) recordCapabilitySnapshot(info, tools);
              if (changed || needsToolEmbeddingSyncRetry(info)) {
                trackToolEmbeddingSync(
                  info,
                  syncCredentialServerToolEmbeddings(info.name, info.tools, {
                    partial: true,
                  }),
                  '[EMBED_SYNC_ERROR] Failed to sync personal tool embeddings',
                );
              }
            }
          } else if (changed) {
            updateServerToolsCache(info, tools, { normalizedTools: normalized });
            broadcastToolListChanged();
          } else {
            info.tools = preserveListFreshness(tools, normalized);
            if (needsToolEmbeddingSyncRetry(info)) {
              trackToolEmbeddingSync(
                info,
                syncToolsAsVectorEmbeddings(info.name, info.tools, {
                  reportProgress: false,
                  knownRuntimeToolNames: info.tools.map((tool) => tool.name),
                }),
                '[EMBED_SYNC_ERROR] Failed to sync tool embeddings',
              );
            }
          }
        } else if (field === 'prompts') {
          const { prompts } = await client.listPrompts({}, info.options || {});
          if (current()) {
            const normalized = prompts.map((prompt) => normalizePromptForCache(info.name, prompt));
            const changed = !isDeepStrictEqual(info.prompts, normalized);
            if (changed) {
              updateServerPromptsCache(info, prompts, normalized);
              if (!hasPersonalAuthentication(info.config) && !requestDiscoveryInfos.has(info))
                broadcastPromptListChanged();
            } else {
              info.prompts = preserveListFreshness(prompts, normalized);
            }
          }
        } else {
          const { resources } = await client.listResources({}, info.options || {});
          if (current()) {
            const normalized = normalizeResourcesForCache(resources);
            const changed = !isDeepStrictEqual(info.resources, normalized);
            if (changed) {
              updateServerResourcesCache(info, resources, normalized);
              if (!hasPersonalAuthentication(info.config) && !requestDiscoveryInfos.has(info))
                broadcastResourceListChanged();
            } else {
              info.resources = preserveListFreshness(resources, normalized);
            }
          }
        }
      });
    }),
  );
};

const logListChangedRefreshError = (listType: 'tool' | 'prompt' | 'resource'): void => {
  logger.warn(`Failed to refresh ${listType} list after upstream notification`);
};

// A server that points back at this MCPHub instance is a client of our own
// server descriptor. Product name/version is shared by every MCPHub process,
// so it cannot distinguish a loop from a legitimate hub-to-hub upstream. The
// per-process capability survives reverse proxies and Docker service names and
// is unique for this exact instance.
const isHubSelfConnection = (client: Client): boolean => {
  return isThisMcpHubInstance(client.getServerCapabilities?.());
};

const warnedSelfConnectionChanges = new Set<string>();
const ignoreSelfConnectionListChange = (
  client: Client,
  serverInfo: ServerInfo,
  listType: 'tool' | 'prompt' | 'resource',
): boolean => {
  if (!isHubSelfConnection(client)) {
    return false;
  }
  const key = `${serverInfo.name}:${listType}`;
  if (!warnedSelfConnectionChanges.has(key)) {
    warnedSelfConnectionChanges.add(key);
    logger.warn(
      `Ignoring ${listType} list change from self-connection '${serverInfo.name}' to prevent a recursive notification loop`,
    );
  }
  return true;
};

const createUpstreamMcpClient = (
  name: string,
  getServerInfo: () => ServerInfo | undefined,
  serverConfig: ServerConfig,
  downstream?: ElicitationTarget,
): Client => {
  const elicitation = getElicitationCapabilities(downstream);
  // SDK auto-fulfillment dispatches input_required to the same relay handler.
  const mode = resolveUpstreamProtocolMode(
    serverConfig,
    !(downstream instanceof StatelessForm) && Boolean(elicitation),
  );
  const client = new LegacyMcpClient(
    {
      name: `mcp-client-${name}`,
      version: '1.0.0',
    },
    {
      versionNegotiation: { mode },
      capabilities: {
        ...MCP_APPS_CAPABILITIES,
        ...(serverConfig.type === 'streamable-http' &&
        serverConfig.proxySkills !== false &&
        mode === 'auto'
          ? { extensions: { ...MCP_APPS_CAPABILITIES.extensions, [SKILLS_EXTENSION_ID]: {} } }
          : {}),
        ...(elicitation ? { elicitation } : {}),
      },
      jsonSchemaValidator: new ResilientJsonSchemaValidator(),
      listChanged: {
        tools: {
          debounceMs: 0,
          onChanged: (error, tools) => {
            const serverInfo = getServerInfo();
            if (error) {
              logListChangedRefreshError('tool');
              return;
            }
            if (!serverInfo || !tools) {
              return;
            }
            if (ignoreSelfConnectionListChange(client, serverInfo, 'tool')) {
              return;
            }
            // Mark newer notification delivery even if the normalized list matches
            // an empty pre-publication cache, so deferred initial discovery cannot
            // overwrite a notification-driven removal or update.
            getServerCacheVersions(serverInfo).tools += 1;
            const normalizedTools = tools.map((tool) =>
              normalizeToolForCache(serverInfo.name, tool),
            );
            if (isDeepStrictEqual(serverInfo.tools, normalizedTools)) {
              if (needsToolEmbeddingSyncRetry(serverInfo)) {
                trackToolEmbeddingSync(
                  serverInfo,
                  syncToolsAsVectorEmbeddings(serverInfo.name, serverInfo.tools, {
                    reportProgress: false,
                    knownRuntimeToolNames: serverInfo.tools.map((tool) => tool.name),
                  }),
                  '[EMBED_SYNC_ERROR] Failed to sync tool embeddings',
                );
              }
              return;
            }
            updateServerToolsCache(serverInfo, tools, { normalizedTools });
            broadcastToolListChanged();
          },
        },
        prompts: {
          debounceMs: 0,
          onChanged: (error, prompts) => {
            const serverInfo = getServerInfo();
            if (error) {
              logListChangedRefreshError('prompt');
              return;
            }
            if (!serverInfo || !prompts) {
              return;
            }
            if (ignoreSelfConnectionListChange(client, serverInfo, 'prompt')) {
              return;
            }
            getServerCacheVersions(serverInfo).prompts += 1;
            const normalizedPrompts = prompts.map((prompt) =>
              normalizePromptForCache(serverInfo.name, prompt),
            );
            if (isDeepStrictEqual(serverInfo.prompts, normalizedPrompts)) {
              return;
            }
            updateServerPromptsCache(serverInfo, prompts, normalizedPrompts);
            broadcastPromptListChanged();
          },
        },
        resources: {
          debounceMs: 0,
          onChanged: (error, resources) => {
            const serverInfo = getServerInfo();
            if (error) {
              logListChangedRefreshError('resource');
              return;
            }
            if (!serverInfo || !resources) {
              return;
            }
            if (ignoreSelfConnectionListChange(client, serverInfo, 'resource')) {
              return;
            }
            getServerCacheVersions(serverInfo).resources += 1;
            // Resource cache writes deduplicate by URI before normalizing, so
            // change detection compares through the same pipeline and reuses it.
            const normalizedResources = normalizeResourcesForCache(resources);
            const resourcesChanged = !isDeepStrictEqual(
              serverInfo.resources,
              normalizedResources,
            );
            if (resourcesChanged) {
              updateServerResourcesCache(serverInfo, resources, normalizedResources);
              broadcastResourceListChanged();
            }
            // Templates have no list-changed notification of their own, so a
            // template-only change is surfaced through the resource list
            // notification once the refreshed cache actually differs.
            if (serverInfo.client) {
              const previousTemplates = serverInfo.resourceTemplates;
              void refreshServerResourceTemplatesCache(
                getServerInfo,
                serverInfo.client,
                serverInfo.options,
              ).then(() => {
                const current = getServerInfo();
                if (
                  !resourcesChanged &&
                  current &&
                  current.client === serverInfo.client &&
                  !isDeepStrictEqual(previousTemplates ?? [], current.resourceTemplates ?? [])
                ) {
                  broadcastResourceListChanged();
                }
              });
            }
          },
        },
      },
    },
  );
  if (elicitation && downstream) installElicitationRelay(client, downstream);
  else if (mode === 'auto') enableToolCallElicitation(client);
  return protectReplicaOAuthClient(client, name, serverConfig);
};

export interface ServerConnectionStats {
  total: number;
  connected: number;
  disconnected: number;
}

// Normalize and infer server type for safe client display
const normalizeServerType = (
  type?: string,
): 'stdio' | 'sse' | 'streamable-http' | 'openapi' | 'graphql' | 'route' | undefined => {
  if (!type) return undefined;
  const allowed = ['stdio', 'sse', 'streamable-http', 'openapi', 'graphql', 'route'];
  return allowed.includes(type) ? (type as any) : undefined;
};

const inferServerType = (
  conf?: ServerConfig,
): 'stdio' | 'sse' | 'streamable-http' | 'openapi' | 'graphql' | 'route' | undefined => {
  if (!conf) return undefined;

  const normalized = normalizeServerType(conf.type);
  if (normalized) return normalized;

  if (conf.route?.primary || (conf.route?.members && Object.keys(conf.route.members).length > 0)) {
    return 'route';
  }

  // OpenAPI configs should be treated as openapi even when type is omitted
  if (conf.openapi?.url || conf.openapi?.schema) {
    return 'openapi';
  }

  // Same for GraphQL: the presence of a graphql block is what makes it one
  if (conf.graphql?.schema || conf.graphql?.schemaPath || conf.graphql?.operations?.length) {
    return 'graphql';
  }

  // Streamable HTTP must be explicit; otherwise, fall back to SSE when URL is present
  if (conf.url) {
    return conf.type === 'streamable-http' ? 'streamable-http' : 'sse';
  }

  // Command-based servers default to stdio
  if (conf.command || (conf.args && conf.args.length > 0)) {
    return 'stdio';
  }

  return undefined;
};

export const summarizeServerConnections = (
  infos: Pick<ServerInfo, 'status' | 'enabled'>[],
): ServerConnectionStats => {
  const enabledServers = infos.filter((serverInfo) => serverInfo.enabled !== false);
  const connectedServers = enabledServers.filter((serverInfo) => serverInfo.status === 'connected');

  return {
    total: enabledServers.length,
    connected: connectedServers.length,
    disconnected: enabledServers.length - connectedServers.length,
  };
};

export const getServerConnectionStats = (): ServerConnectionStats => {
  // Per-principal and request-scoped definitions have no shared connection whose readiness can be checked.
  return summarizeServerConnections(
    serverInfos.filter((info) => !requiresRequestCredentials(info.config)),
  );
};

export const getMetricsServerSnapshot = () =>
  serverInfos
    .filter((info) => info.enabled !== false && !requiresRequestCredentials(info.config))
    .map((info) => ({ status: info.status, type: inferServerType(info.config) || 'unknown' }));

// Returns true if all enabled servers are connected
export const connected = (): boolean => {
  const { total, connected: connectedServers } = getServerConnectionStats();
  return total === connectedServers;
};

// Global cleanup function to close all connections
export const cleanupAllServers = (): void => {
  cancelPendingForms();
  void resourceSubscriptions.reset();
  stopPackageUpdateSweep();
  if (clientStateSweep) clearInterval(clientStateSweep);
  clientStateSweep = undefined;
  for (const id of clientStates.keys()) removeClientState(id);
  principalRuntimes.invalidate();
  for (const serverInfo of serverInfos) closeServerRuntime(serverInfo);
  serverInfos = [];

  // Drain all per-session isolated upstream clients (perSessionClient: true),
  for (const sessionId of [...sessionIsolatedClients.keys()]) {
    cleanupIsolatedSession(sessionId);
  }

  // Clear session servers as well
  Object.keys(servers).forEach((sessionId) => {
    delete servers[sessionId];
  });

  cleanupAllProxychainsConfigs();
};

const headerValueToString = (value: string | string[] | undefined): string | undefined => {
  if (Array.isArray(value)) {
    return value[0];
  }

  return typeof value === 'string' ? value : undefined;
};

const getHeaderValue = (
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | string[] | undefined => {
  if (headers[name]) {
    return headers[name];
  }

  const lowerName = name.toLowerCase();
  if (headers[lowerName]) {
    return headers[lowerName];
  }

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName) {
      return value;
    }
  }

  return undefined;
};

const getHttpErrorStatusCode = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  const err = error as {
    code?: unknown;
    status?: unknown;
    response?: { status?: unknown };
  };
  const code = err.status ?? err.response?.status ?? err.code;
  if (typeof code === 'number' && Number.isFinite(code)) {
    return code;
  }

  if (typeof code === 'string') {
    const parsedCode = Number.parseInt(code, 10);
    return Number.isFinite(parsedCode) ? parsedCode : undefined;
  }

  return undefined;
};

/** The tool ran and reported a 401 in its own result, so the call must not be sent again. */
class ToolResultAuthError extends Error {}

const isRecoverableHttp4xxError = (error: unknown): boolean => {
  const statusCode = getHttpErrorStatusCode(error);
  if (statusCode !== undefined) {
    return statusCode === 401 || statusCode === 404;
  }

  const message =
    typeof (error as { message?: unknown })?.message === 'string'
      ? (error as { message: string }).message
      : '';

  return /Error POSTing to endpoint \(HTTP 40[14]/.test(message);
};

/**
 * Map a failed protected tool call to what it proves about upstream
 * authorization (#1801). Only a 401 (or its MCP error-payload form) proves the
 * stored credentials are not accepted; a bare 403 (e.g. a policy denial such
 * as an IP block) is inconclusive — only an explicit `insufficient_scope`
 * signal (RFC 6750) proves the grant lacks a scope; timeouts and 5xx are
 * inconclusive. Per #1801 discussion, unknown must never be rendered as a
 * re-auth prompt, so callers keep the stored credentials and may retry.
 */
export type ToolCallAuthorizationOutcome = 'unauthorized' | 'insufficient_scope' | 'unknown';

const hasExplicitInsufficientScopeSignal = (message: string): boolean =>
  /insufficient[_ -]?scope/i.test(message);

const isHttpUnauthorizedError = (error: unknown): boolean => {
  if (getHttpErrorStatusCode(error) === 401) return true;
  const message =
    typeof (error as { message?: unknown })?.message === 'string'
      ? (error as { message: string }).message
      : '';
  return /Error POSTing to endpoint \(HTTP 401/.test(message);
};

export const classifyToolCallAuthorization = (error: unknown): ToolCallAuthorizationOutcome => {
  // An expired access token with no refresh token (or a rejected refresh
  // grant) means the stored credentials are no longer accepted. These errors
  // carry no status code, so without this check they would classify as
  // `unknown` and a stale `authorized` state would survive every failing call
  // (#1801). isOAuthReauthorizationError (#1997) recognizes them.
  if (isOAuthReauthorizationError(error)) return 'unauthorized';

  const statusCode = getHttpErrorStatusCode(error);
  if (isHttpUnauthorizedError(error)) return 'unauthorized';

  const message =
    typeof (error as { message?: unknown })?.message === 'string'
      ? (error as { message: string }).message
      : '';
  if (statusCode === 403 || /Error POSTing to endpoint \(HTTP 403/.test(message)) {
    // A bare 403 can be a policy denial (IP allowlist, rate limit) where
    // requesting more scopes would not help; require the RFC 6750 signal.
    return hasExplicitInsufficientScopeSignal(message) ? 'insufficient_scope' : 'unknown';
  }
  return 'unknown';
};

/**
 * What a finished tool call proves about upstream authorization (#1801).
 * `success` means the upstream accepted the request with the stored
 * credentials; the other variants come from `classifyToolCallAuthorization`.
 * A success may carry `protected: true` when the caller has evidence that the
 * operation actually required authorization — a completed OAuth token grant
 * (the authorization server just issued tokens for the stored grant, wired in
 * by the OAuth provider's `saveTokens`) or the explicit authorization flow; a
 * plain success can come from an anonymous public tool.
 */
export type ToolCallAuthorizationEvidence =
  | { outcome: 'success'; protected?: boolean }
  | { outcome: Exclude<ToolCallAuthorizationOutcome, 'unknown'> }
  | { outcome: 'unknown' };

/**
 * Update the runtime authorization state from real tool-call evidence (#1801).
 * Only servers with an OAuth configuration carry a state. A successful call
 * proves the stored credentials are accepted only when credentials exist — an
 * anonymous public tool succeeding says nothing about authorization. A 401
 * proves the credentials were rejected. Everything else (bare 403, timeout,
 * 5xx, aborted call) is inconclusive: the previous state is kept, credentials
 * are preserved, and no reauthorization is triggered.
 */
export const applyToolCallAuthorizationEvidence = (
  serverInfo: ServerInfo,
  evidence: ToolCallAuthorizationEvidence,
): void => {
  const oauthConfig = serverInfo.config?.oauth;
  if (!oauthConfig) return;

  const hasStoredCredentials = Boolean(oauthConfig.accessToken || oauthConfig.refreshToken);
  let nextState: UpstreamAuthorizationState;
  if (evidence.outcome === 'success') {
    // A plain success cannot establish that the operation was protected: an
    // anonymous public tool on the same server succeeds with or without the
    // stored credentials, so it proves nothing about them. Keep the existing
    // state — including 'unknown' and 'unauthorized' — unless the caller has
    // evidence that a protected operation accepted the current credentials
    // (#1801).
    if (!evidence.protected || !hasStoredCredentials) return;
    nextState = 'authorized';
  } else if (evidence.outcome === 'unauthorized') {
    nextState = 'unauthorized';
  } else {
    // `unknown` and `insufficient_scope` are inconclusive about whether the
    // stored credentials are accepted: keep the previous state and the stored
    // credentials. Scope-driven reauthorization belongs to the explicit
    // authorization flow (#1801), not to a failed call.
    return;
  }

  if (serverInfo.oauth?.authorizationState === nextState) return;
  serverInfo.oauth = { ...serverInfo.oauth, authorizationState: nextState };
};

// A later success is protected evidence only for the exact tool that returned 401.
const unauthorizedToolNames = new WeakMap<ServerInfo, Set<string>>();

const hadPriorUnauthorized = (serverInfo: ServerInfo, toolName: string): boolean =>
  unauthorizedToolNames.get(serverInfo)?.has(toolName) === true;

const rememberUnauthorizedTool = (serverInfo: ServerInfo, toolName: string): void => {
  const toolNames = unauthorizedToolNames.get(serverInfo) ?? new Set<string>();
  toolNames.add(toolName);
  unauthorizedToolNames.set(serverInfo, toolNames);
};

// The SSE transport reports the status of a failed POST only in the message.
const getSsePostStatus = (error: unknown): number | undefined => {
  const match = /^Error POSTing to endpoint \(HTTP (\d{3})/.exec(
    String((error as { message?: unknown })?.message ?? ''),
  );
  return match ? Number(match[1]) : undefined;
};

/**
 * True when an SSE upstream cannot have started the tool, so sending the call again is safe.
 * After a timeout, a lost connection or a 5xx, the first run may be done or still going.
 */
const isRejectedSseCall = (error: any): boolean => {
  if (isRecoverableHttp4xxError(error) || error instanceof UnauthorizedError) return true;
  const status = getSsePostStatus(error);
  if (status !== undefined) return status >= 400 && status < 500;
  const message = String(error?.message ?? '');
  // The event stream reopens by itself after an upstream restart, on a session that was never
  // initialized. These two messages are specific to the Python SDK; other SDKs may answer differently.
  if (error?.code === -32602) {
    return /^Invalid request parameters$|before initialization was complete/.test(message);
  }
  return message === 'Not connected';
};

export const collectPassthroughHeaders = (
  requestHeaders: Record<string, string | string[] | undefined> | null,
  passthroughHeaderNames?: string[],
): Record<string, string> => {
  if (
    !requestHeaders ||
    !Array.isArray(passthroughHeaderNames) ||
    passthroughHeaderNames.length === 0
  ) {
    return {};
  }

  const passthroughHeaders: Record<string, string> = {};

  for (const entry of passthroughHeaderNames) {
    if (!isSafePassthroughHeader(entry)) {
      continue;
    }
    const { source, target } = parsePassthroughHeader(entry);

    const headerValue = headerValueToString(getHeaderValue(requestHeaders, source));

    if (headerValue !== undefined) {
      passthroughHeaders[target] = headerValue;
    }
  }

  return passthroughHeaders;
};

type DisposableFetchLike = FetchLike & { dispose(): Promise<void> };

export function createRequestContextAwareFetch(
  baseFetch: DisposableFetchLike,
  passthroughHeaderNames?: string[],
): DisposableFetchLike;
export function createRequestContextAwareFetch(
  baseFetch: FetchLike,
  passthroughHeaderNames?: string[],
): FetchLike;
export function createRequestContextAwareFetch(
  baseFetch: FetchLike & { dispose?: () => Promise<void> },
  passthroughHeaderNames?: string[],
): FetchLike & { dispose?: () => Promise<void> } {
  if (!Array.isArray(passthroughHeaderNames) || passthroughHeaderNames.length === 0) {
    return baseFetch;
  }

  const wrappedFetch: FetchLike = async (url: string | URL, init?: RequestInit) => {
    const requestHeaders = RequestContextService.getInstance().getHeaders();
    const passthroughHeaders = collectPassthroughHeaders(requestHeaders, passthroughHeaderNames);

    if (Object.keys(passthroughHeaders).length === 0) {
      return baseFetch(url, init);
    }

    const headers = init?.headers;
    const entries =
      headers instanceof Headers
        ? [...headers.entries()]
        : Array.isArray(headers)
          ? headers
          : Object.entries(headers ?? {});
    const replacedNames = new Set(
      Object.keys(passthroughHeaders).map((name) => name.toLowerCase()),
    );
    return baseFetch(url, {
      ...init,
      headers: {
        ...Object.fromEntries(entries.filter(([name]) => !replacedNames.has(name.toLowerCase()))),
        ...passthroughHeaders,
      },
    });
  };

  if (typeof baseFetch.dispose === 'function') {
    const dispose = baseFetch.dispose.bind(baseFetch);
    return Object.assign(wrappedFetch, { dispose });
  }

  return wrappedFetch;
}

const attachFetchDisposal = <T extends StreamableHTTPClientTransport | SSEClientTransport>(
  transport: T,
  fetchWithDispose: { dispose?: () => Promise<void> },
  createExchangeTransport?: () => Promise<T>,
): T => {
  if (typeof transport.close !== 'function' || typeof fetchWithDispose.dispose !== 'function') {
    return transport;
  }
  const close = transport.close.bind(transport);
  const dispose = fetchWithDispose.dispose.bind(fetchWithDispose);
  let closing: Promise<void> | undefined;
  // SDK negotiation closes the transport on an OAuth challenge. Keep the
  // provider's PKCE/discovery state, but never redeem through a disposed agent.
  if (createExchangeTransport && typeof transport.finishAuth === 'function') {
    const finish = transport.finishAuth.bind(transport);
    transport.finishAuth = async (code: string | URLSearchParams, iss?: string) => {
      const exchange = closing ? await createExchangeTransport() : undefined;
      try {
        const redeem = exchange ? exchange.finishAuth.bind(exchange) : finish;
        return await (typeof code === 'string' ? redeem(code, iss) : redeem(code));
      } finally {
        await exchange?.close();
      }
    };
  }
  transport.close = () => (closing ??= Promise.resolve().then(() => close()).finally(() => dispose()));
  return transport;
};

// Helper function to create transport based on server configuration
/**
 * Remove any Authorization header (case-insensitive) from a headers map.
 *
 * Used when an OAuth authProvider manages authentication for a transport. The
 * MCP SDK injects the OAuth Bearer token first and then spreads the configured
 * requestInit headers on top, so a leftover static Authorization value would
 * override the valid OAuth access token and produce 401 authentication loops.
 */
const stripAuthorizationHeader = (headers: Record<string, string>): Record<string, string> => {
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => key.toLowerCase() !== 'authorization'),
  );
};

const STDIO_PERMISSION_REVOKED =
  'Stdio server execution requires admin or stdio installation permission';

const hasStdioOwnerPermission = (user: IUser | null): boolean =>
  Boolean(user && !user.disabled && (user.isAdmin || user.allowStdioInstall));

const runsOwnedStdio = (conf: ServerConfig | undefined): conf is ServerConfig & { owner: string } =>
  Boolean(
    conf?.requiresStdioOwnerGrant === true &&
      conf.owner && usesStdioTransport(conf),
  );

export const createTransportFromConfig = async (
  name: string,
  conf: ServerConfig,
  principalUsername?: string,
  authorizationProvider?: OAuthClientProvider,
  credential?: RequestScopedCredential,
  canStartStdio?: () => boolean,
): Promise<any> => {
  if (isRequestScopedTarget(conf) && !credential) {
    throw new Error('Request-scoped access required');
  }
  if (credential && conf.type !== 'streamable-http') {
    throw new Error('Request-scoped transport requires streamable-http');
  }

  // Resolved before any transport branch, and only for a server that actually
  // stages: an unresolvable staging root fails this server closed. Starting the
  // child in the hub cwd instead would root an ssh/filesystem tool at /app,
  // where mcp_settings.json and the ledger live — the exact escape the staging
  // boundary exists to prevent.
  const stagingCwd = hasStagedTools(conf)
    ? await resolveStagingCwd(conf, principalUsername)
    : undefined;
  let transport;
  const env = await getServerEnvironment(conf);

  // The encryption key belongs only to the hub, never to a child process.
  delete env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;

  // SSRF guard: block URL/streamable-http transports from reaching
  // loopback / RFC1918 / link-local targets (e.g. cloud metadata service).
  // Admin-owned servers may legitimately target internal services, so they
  // skip the internal-IP blocklist. allowInternal also governs per-hop
  // redirect validation in createRedirectValidatingFetch below.
  const ownerUser = conf.owner ? await getUserDao().findByUsername(conf.owner) : null;
  const allowInternal = !!ownerUser?.isAdmin && !hasUrlCredentialSlots(conf);

  if (conf.url) {
    await assertSafeUrl(conf.url, { allowInternal, serverId: conf.id });
  }

  if (conf.type === 'streamable-http') {
    const options: StreamableHTTPClientTransportOptions = {};
    if (credential) return createRequestScopedTransport(conf, credential, allowInternal);

    let headers = conf.headers
      ? hasPersonalAuthentication(conf)
        ? conf.headers
        : replaceEnvVars(conf.headers, env)
      : {};
    // The patched HTTP transport isolates each signal through body completion.
    const baseFetch = createFetchWithProxy(getProxyConfigFromEnv(env));
    const requestAwareFetch = createRequestContextAwareFetch(
      createRedirectValidatingFetch(
        baseFetch,
        allowInternal,
        undefined,
        undefined,
        conf.id,
        getSensitivePassthroughTargetHeaders(conf.passthroughHeaders),
      ),
      conf.passthroughHeaders,
    );

    // Create OAuth provider if configured - SDK will handle authentication automatically
    const authProvider = hasCredentialTemplate(conf)
      ? undefined
      : (authorizationProvider ?? (await createOAuthProvider(name, conf)));
    if (authProvider) {
      options.authProvider = authProvider;
      // When the OAuth provider is active, strip any static Authorization
      // header before passing the configured headers to the SDK. The SDK's
      // transport builds common headers by adding the OAuth Bearer token first
      // and then spreading requestInit headers on top, so a stale static
      // Authorization value would override the valid access token and cause
      // 401 re-authorization loops.
      headers = stripAuthorizationHeader(headers);
      logger.log(`OAuth provider configured for server: ${name}`);
    }

    if (Object.keys(headers).length > 0) {
      options.requestInit = {
        headers,
      };
    }

    options.fetch = withMcpEventNameHeader(
      personalOAuthContexts.get(conf)?.wrapFetch(requestAwareFetch) || requestAwareFetch,
    );

    transport = attachFetchDisposal(
      new StreamableHTTPClientTransport(new URL(conf.url || ''), options),
      requestAwareFetch,
      authProvider
        ? () => createTransportFromConfig(name, conf, principalUsername, authProvider)
        : undefined,
    );
  } else if (conf.url) {
    // SSE transport
    const options: any = {};
    let headers = conf.headers
      ? hasPersonalAuthentication(conf)
        ? conf.headers
        : replaceEnvVars(conf.headers, env)
      : {};
    const baseFetch = createAbortIsolatingFetch(createFetchWithProxy(getProxyConfigFromEnv(env)));
    const requestAwareFetch = createRequestContextAwareFetch(
      createRedirectValidatingFetch(
        baseFetch,
        allowInternal,
        undefined,
        undefined,
        conf.id,
        getSensitivePassthroughTargetHeaders(conf.passthroughHeaders),
      ),
      conf.passthroughHeaders,
    );

    // Create OAuth provider if configured - SDK will handle authentication automatically
    const authProvider = hasCredentialTemplate(conf)
      ? undefined
      : (authorizationProvider ?? (await createOAuthProvider(name, conf)));
    if (authProvider) {
      options.authProvider = authProvider;
      // Drop static Authorization header when OAuth manages auth (see above).
      headers = stripAuthorizationHeader(headers);
      logger.log(`OAuth provider configured for server: ${name}`);
    }

    if (Object.keys(headers).length > 0) {
      options.eventSourceInit = {
        headers,
        fetch: personalOAuthContexts.get(conf)?.wrapFetch(requestAwareFetch) || requestAwareFetch,
      };
      options.requestInit = {
        headers,
      };
    } else {
      options.eventSourceInit = {
        fetch: personalOAuthContexts.get(conf)?.wrapFetch(requestAwareFetch) || requestAwareFetch,
      };
    }

    options.fetch =
      personalOAuthContexts.get(conf)?.wrapFetch(requestAwareFetch) || requestAwareFetch;

    transport = attachFetchDisposal(
      new SSEClientTransport(new URL(conf.url), options),
      requestAwareFetch,
      authProvider
        ? () => createTransportFromConfig(name, conf, principalUsername, authProvider)
        : undefined,
    );
  } else if (conf.command) {
    if (conf.requiresStdioOwnerGrant === true && !hasStdioOwnerPermission(ownerUser)) {
      throw new Error(
        `Server "${name}" requires admin or stdio installation permission for owner "${conf.owner}"`,
      );
    }

    // Stdio transport
    env['PATH'] = resolveStdioPath();

    const systemConfigDao = getSystemConfigDao();
    const systemConfig = await systemConfigDao.get();
    // Add UV_DEFAULT_INDEX and npm_config_registry if needed
    if (
      systemConfig?.install?.pythonIndexUrl &&
      (conf.command === 'uvx' || conf.command === 'uv' || conf.command === 'python')
    ) {
      env['UV_DEFAULT_INDEX'] = systemConfig.install.pythonIndexUrl;
    }

    if (
      systemConfig?.install?.npmRegistry &&
      (conf.command === 'npm' ||
        conf.command === 'npx' ||
        conf.command === 'pnpm' ||
        conf.command === 'yarn' ||
        conf.command === 'node')
    ) {
      env['npm_config_registry'] = systemConfig.install.npmRegistry;
    }

    // Apply proxychains4 wrapper if proxy is configured (Linux/macOS only)
    let resolvedArgs = replaceEnvVars(conf.args ?? [], env) as string[];

    // If this server is pending a reinstall, inject cache-busting flags (uvx only).
    // For npx, the cache directory was already cleared before reconnect.
    if (pendingReinstalls.has(name)) {
      resolvedArgs = injectRefreshFlag(conf.command, resolvedArgs);
      pendingReinstalls.delete(name);
      logger.log(`[${name}] Injected cache refresh flags for reinstall`);
    }

    const { command: finalCommand, args: finalArgs, generatedConfigPath } = wrapWithProxychains(
      name,
      conf.command,
      resolvedArgs,
      conf.proxy,
    );

    try {
      // Substitute after expansion and proxy argument cleaning so secrets stay literal.
      const resolvedStagingArgs = resolveCredentialArguments(conf, finalArgs);
      if (hasStagedTools(conf)) {
        // A credential-template args slot must not be able to inject an ssh CLI
        // option (e.g. --allowed-local-paths=/); validate the argv the child will
        // actually receive, not just the template.
        const argsValidation = validateResolvedSshArgs(resolvedStagingArgs);
        if (!argsValidation.ok) {
          throw new Error(`File staging argument rejected: ${argsValidation.reason}`);
        }
      }

      // Create STDIO transport with potentially wrapped command
      const stdio = new StdioClientTransport({
        cwd: stagingCwd ?? process.cwd(),
        command: finalCommand,
        args: resolvedStagingArgs,
        env: env,
        stderr: 'pipe',
        maxBufferSize: validateMaxBufferSize(conf.options?.maxBufferSize),
      });
      if (conf.requiresStdioOwnerGrant === true && conf.owner) {
        const grant: StdioGrantConnection = { owner: conf.owner, name, revoked: false };
        stdioGrantForTransport.set(stdio, grant);
        const start = stdio.start;
        const close = stdio.close;
        stdio.close = async () => {
          grant.release?.();
          await close.call(stdio);
        };
        const checkLaunch = async () => {
          const owner = await getUserDao().findByUsername(grant.owner);
          if (canStartStdio && !canStartStdio()) throw new QueuedConnectCancelledError();
          if (grant.revoked || !hasStdioOwnerPermission(owner)) {
            throw new Error(STDIO_PERMISSION_REVOKED);
          }
        };
        stdioLaunchChecks.set(stdio, checkLaunch);
        stdio.start = async () => {
          await checkLaunch();
          const onclose = stdio.onclose;
          stdio.onclose = () => {
            grant.release?.();
            onclose?.call(stdio);
          };
          grant.started = true;
          await start.call(stdio);
        };
      } else if (canStartStdio) {
        const start = stdio.start.bind(stdio);
        const checkLaunch = () => {
          if (!canStartStdio()) throw new QueuedConnectCancelledError();
        };
        stdioLaunchChecks.set(stdio, checkLaunch);
        stdio.start = async () => {
          checkLaunch();
          await start();
        };
      }
      transport = stdio;
      if (generatedConfigPath) {
        attachProxychainsConfigCleanup(transport, generatedConfigPath);
      }
    } catch (error) {
      if (generatedConfigPath) {
        cleanupProxychainsConfigPath(generatedConfigPath);
      }
      throw error;
    }
    if (transport.stderr && hasPersonalAuthentication(conf)) {
      transport.stderr.on('data', () => undefined); // Personal upstream diagnostics can contain raw credentials.
    } else if (transport.stderr) {
      const connection = transport;
      observeStdioStderr(connection, transport.stderr, (message: string) =>
        withServerLogContext(
          name,
          () =>
            logger.log(
              'Upstream server stderr',
              JSON.stringify({
                serverName: name,
                message,
              }),
            ),
          getRunningTool(connection),
        ),
      );
    }
  } else {
    throw new Error(`Unable to create transport for server: ${name}`);
  }

  return transport;
};

// Call arguments without the tool's hidden parameters; `toolName` is the bare upstream name.
// Looked up by the cached runtime name: findToolConfig removes one server prefix,
// so a bare name that itself starts with the prefix (server `fc`, tool
// `fc-scrape`) would otherwise resolve to the wrong entry.
const withoutHiddenArguments = <T>(serverInfo: ServerInfo, toolName: string, args: T): T => {
  const runtimeName = `${serverInfo.name}${getNameSeparator()}${toolName}`;
  const tool = serverInfo.tools?.find((candidate) => candidate.name === runtimeName);
  const toolConfig = findToolConfig(
    serverInfo.config?.tools,
    serverInfo.name,
    runtimeName,
    (serverInfo.tools ?? []).map((candidate) => candidate.name),
  );
  return removeHiddenArguments(args, tool?.inputSchema, toolConfig);
};

const failedCallRefreshes = new WeakMap<ServerInfo, Promise<void>>();
const refreshCapabilitiesAfterFailedCall = async (info: ServerInfo): Promise<void> => {
  if (!info.capabilityCache || !info.client || info.status !== 'connected') return;
  const pending = failedCallRefreshes.get(info);
  if (pending) return pending;
  const refresh = (async () => {
    try {
      const { tools } = await info.client!.listTools({}, info.options || {});
      const normalized = tools.map((tool) => normalizeToolForCache(info.name, tool));
      if (hasPersonalAuthentication(info.config)) {
        info.tools = normalized;
        recordCapabilitySnapshot(info, tools);
      } else if (!isDeepStrictEqual(info.tools, normalized)) {
        updateServerToolsCache(info, tools, { normalizedTools: normalized });
        broadcastToolListChanged();
      } else {
        info.tools = preserveListFreshness(tools, normalized);
        if (needsToolEmbeddingSyncRetry(info)) {
          trackToolEmbeddingSync(
            info,
            syncToolsAsVectorEmbeddings(info.name, info.tools, {
              reportProgress: false,
              knownRuntimeToolNames: info.tools.map((tool) => tool.name),
            }),
            '[EMBED_SYNC_ERROR] Failed to sync tool embeddings',
          );
        }
      }
      await flushCapabilitySnapshot(info);
    } catch {
      logger.warn('Unable to refresh capability snapshot after failed call');
    }
  })();
  failedCallRefreshes.set(info, refresh);
  try {
    await refresh;
  } finally {
    failedCallRefreshes.delete(info);
  }
};

// Helper function to handle client.callTool with reconnection logic
const callToolWithReconnectInner = async (
  serverInfo: ServerInfo,
  toolParams: any,
  options?: any,
  maxRetries: number = 1,
  isolated?: IsolatedClientContext,
  extra?: Pick<ServerContext, 'mcpReq'>,
  downstream?: ElicitationTarget,
): Promise<any> => {
  // A lost response does not prove a side effect failed; replica failover never replays it.
  if (isReplicaMode()) maxRetries = 0;
  // Local, reassignable refs so a reconnect can swap in the new connection for
  // the next retry attempt. For isolated calls these track the per-session
  // client/transport; otherwise they mirror the shared serverInfo connection.
  let client = isolated ? isolated.client : serverInfo.client;
  let transport = isolated ? isolated.transport : serverInfo.transport;
  // Set when an attempt fails with 401-classified evidence. A later successful
  // retry on the reconnected transport then proves the operation requires the
  // current credentials, which is what lets the badge return to authorized
  // through this real caller (#1801).
  let sawUnauthorizedAttempt = false;
  // Set only when the 401 was followed by a successful switch to a fresh
  // client. A retry that succeeds without that switch (e.g. the reconnect
  // itself failed and the original client handled the retry) does not prove
  // the new credentials were exercised, so the badge must stay unchanged
  // (#1812).
  let reconnectedAfterUnauthorized = false;
  if (!client) {
    throw new Error(`Client not found for server: ${serverInfo.name}`);
  }

  // Both MCP call paths pass through here, so hidden parameters are dropped once.
  toolParams = {
    ...toolParams,
    arguments: withoutHiddenArguments(serverInfo, toolParams.name, toolParams.arguments),
  };

  if (serverInfo.requestScoped || hasPersonalAuthentication(serverInfo.config)) {
    const ownedClient = client;
    const callOwned = () =>
      withElicitation(
        ownedClient,
        extra?.mcpReq,
        options || {},
        (callOptions) => ownedClient.callTool(toolParams, callOptions),
        downstream,
      );
    if (serverInfo.requestScoped) return callOwned();
    try {
      const result = await callOwned();
      if (result.isError) await refreshCapabilitiesAfterFailedCall(serverInfo);
      return result;
    } catch (error) {
      await refreshCapabilitiesAfterFailedCall(serverInfo);
      throw error;
    }
  }

  // Capture this before the call so a retry within the same request does not
  // become "later success" evidence unless it used a reconnected client.
  const protectedByPriorUnauthorized = hadPriorUnauthorized(serverInfo, toolParams.name);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const currentClient = client;
      const result = await withElicitation(
        currentClient,
        extra?.mcpReq,
        options || {},
        async (callOptions) => {
          // Isolated clients do not own the refreshed discovery client's tool definitions.
          const toolDefinition =
            isolated && currentClient.getProtocolEra?.() === 'modern'
              ? serverInfo.tools.find(
                  (tool) =>
                    normalizeToolNameForServer(serverInfo.name, tool.name) === toolParams.name,
                )
              : undefined;
          const result = await callWithTasks(currentClient, serverInfo.name, toolParams.name, () =>
            currentClient.callTool(
              toolParams,
              toolDefinition
                ? { ...callOptions, toolDefinition: toolDefinition as McpTool }
                : callOptions,
            ),
          );
          checkAuthError(result);
          return result;
        },
        downstream,
      );
      if (result.isError) {
        await refreshCapabilitiesAfterFailedCall(serverInfo);
      } else if (reconnectedAfterUnauthorized || protectedByPriorUnauthorized) {
        // A successful retry on a fresh client, or a later call to the exact
        // tool that previously returned 401, proves protected access (#2081).
        applyToolCallAuthorizationEvidence(serverInfo, { outcome: 'success', protected: true });
      }
      return result;
    } catch (error: any) {
      await refreshCapabilitiesAfterFailedCall(serverInfo);
      if (classifyToolCallAuthorization(error) === 'unauthorized') {
        sawUnauthorizedAttempt = true;
        if (isHttpUnauthorizedError(error)) {
          rememberUnauthorizedTool(serverInfo, toolParams.name);
        }
      }
      if (isElicitationClientClosed(client)) {
        closeIsolatedClient(serverInfo.name, client, transport);
        throw error;
      }
      // A cancelled queued call never reached the upstream. In particular, do
      // not let the generic SSE retry replace its healthy isolated connection.
      if (
        extra?.mcpReq?.signal.aborted ||
        (downstream instanceof StatelessForm && downstream.started)
      ) {
        throw error;
      }
      const isHttp40xError = isRecoverableHttp4xxError(error);
      // Only retry for StreamableHTTPClientTransport and SSE transports, and only a rejected call
      const isStreamableHttp = transport instanceof StreamableHTTPClientTransport;
      const isSSE = transport instanceof SSEClientTransport;
      if (
        attempt < maxRetries &&
        transport &&
        ((isStreamableHttp && isHttp40xError) || (isSSE && isRejectedSseCall(error)))
      ) {
        logger.warn(
          `${isHttp40xError ? 'HTTP 40x error' : 'error'} detected for ${isStreamableHttp ? 'StreamableHTTP' : 'SSE'} server ${serverInfo.name}${isolated ? ` (isolated session ${isolated.sessionId})` : ''}, attempting reconnection (attempt ${attempt + 1}/${maxRetries + 1})`,
        );

        try {
          const rawConfig = await getServerDao().findById(serverInfo.name);
          if (!rawConfig) {
            throw new Error(`Server configuration not found for: ${serverInfo.name}`, {
              cause: error,
            });
          }

          // Match initial connection expansion before URL validation and transport creation.
          const server = await expandServerConfig(rawConfig);
          let newTransport = await createTransportFromConfig(
            serverInfo.name,
            server,
            serverInfo.principalUsername,
          );
          const newClient = createUpstreamMcpClient(serverInfo.name, () => serverInfo, server);

          // Reconnect with new transport, which outlives this tool call
          await withServerLogContext(serverInfo.name, () =>
            connectClientWithDiagnostics(
              newClient,
              newTransport,
              resolveUpstreamProtocolMode(server) === 'auto'
                ? {
                    ...(serverInfo.options || {}),
                    legacyFallbackTransport: () =>
                      createTransportFromConfig(
                        serverInfo.name,
                        server,
                        serverInfo.principalUsername,
                      ),
                  }
                : serverInfo.options || {},
            ),
          );
          // A legacy retry after a failed probe connects on a fresh transport.
          newTransport = (newClient.transport as any) ?? newTransport;

          if (isolated) {
            // Isolated path: close only this session's stale connection and
            // replace its entry in the per-session map. Never touch the shared
            // serverInfo client/transport.
            try {
              client.close();
            } catch {
              /* empty */
            }
            try {
              transport.close();
            } catch {
              /* empty */
            }

            setSessionIsolatedClient(isolated.sessionId, serverInfo.name, newClient, newTransport);
          } else {
            // Shared path: tear down and replace the shared connection.
            if (serverInfo.keepAliveIntervalId) {
              clearInterval(serverInfo.keepAliveIntervalId);
              serverInfo.keepAliveIntervalId = undefined;
            }
            const replacedClient = serverInfo.client;
            if (replacedClient) replacedClient.onclose = undefined;
            await resourceSubscriptions
              .handleServerClosed(serverInfo.name, { permanent: false })
              .catch(() => undefined);
            try {
              replacedClient?.close();
            } catch {
              /* empty */
            }
            try {
              transport.close();
            } catch {
              /* empty */
            }

            serverInfo.client = newClient;
            serverInfo.transport = newTransport;
            serverInfo.status = 'connected';
            serverInfo.supportsResourceSubscribe = isHubSelfConnection(newClient)
              ? false
              : newClient.getServerCapabilities?.()?.resources?.subscribe === true;
            setupServerKeepAlive(serverInfo, server);
            void resourceSubscriptions.handleServerConnected(serverInfo);
          }

          // Point the local refs at the new connection for the next attempt.
          client = newClient;
          transport = newTransport;
          // The switch to the fresh client completed after the 401: a retry
          // that now succeeds exercises the new credentials, which is what
          // lets the badge return to authorized (#1812).
          if (sawUnauthorizedAttempt) {
            reconnectedAfterUnauthorized = true;
          }

          // Reload tools list after reconnection
          try {
            const tools = await newClient.listTools({}, serverInfo.options || {});
            updateServerToolsCache(serverInfo, tools.tools);
          } catch (listToolsError) {
            logger.warn('Failed to reload tools after reconnection', {
              serverName: serverInfo.name,
              error: summarizeErrorForLogging(listToolsError),
            });
            // Continue anyway, as the connection might still work for the current tool
          }

          logger.log(`Successfully reconnected to server: ${serverInfo.name}`);

          // Continue to next attempt, unless the tool already ran
          if (!(error instanceof ToolResultAuthError)) continue;
        } catch (reconnectError) {
          logger.error('Failed to reconnect to server', {
            serverName: serverInfo.name,
            error: summarizeErrorForLogging(reconnectError),
          });

          if (!isolated) {
            serverInfo.status = 'disconnected';
            serverInfo.error = `Failed to reconnect: ${formatErrorForLogging(reconnectError)}`;
            if (serverInfo.config) setupServerKeepAlive(serverInfo, serverInfo.config);
          }

          // If this was the last attempt, throw the original error
          if (attempt === maxRetries) {
            throw error;
          }
        }
        // The connection is ready for the next call; repeating this one could duplicate its effects.
        if (error instanceof ToolResultAuthError) throw error;
      } else {
        const status =
          error?.status ?? error?.response?.status ?? error?.code ?? getSsePostStatus(error);
        const connectionFailed =
          isUpstreamConnectionFailure(error) ||
          isUpstreamConnectionFailure(error?.cause) ||
          (error instanceof TypeError && error.message === 'fetch failed') ||
          (typeof status === 'number' && status >= 500 && status < 600);
        if (!isolated && (isStreamableHttp || isSSE) && connectionFailed) {
          serverInfo.status = 'disconnected';
          serverInfo.error = formatErrorForLogging(error);
          if (serverInfo.config) setupServerKeepAlive(serverInfo, serverInfo.config);
        }
        throw error;
      }
    }
  }

  // This should not be reached, but just in case
  throw new Error('Unexpected error in callToolWithReconnectInner');
};

/**
 * Single staging seam: every MCP upstream call (direct, nested `call_tool`,
 * and nested `describe_tool`) passes through here, so argument rewrite, output
 * leases, and finalization have exactly one implementation.
 */
const callToolWithReconnect = async (
  serverInfo: ServerInfo,
  toolParams: any,
  options?: any,
  maxRetries: number = 1,
  isolated?: IsolatedClientContext,
  extra?: Pick<ServerContext, 'mcpReq'>,
  downstream?: ElicitationTarget,
): Promise<any> =>
  withServerLogContext(
    serverInfo.name,
    async () => {
      const connection = isolated?.transport ?? serverInfo.transport;
      const endTool = connection && trackRunningTool(connection, toolParams.name);
      try {
        const result = await dispatchStagingCall(
          serverInfo,
          toolParams,
          (params) =>
            callToolWithReconnectInner(
              serverInfo,
              params,
              options,
              maxRetries,
              isolated,
              extra,
              downstream,
            ),
          stagingAskUsername(extra),
        );
        // A completed call carries no authorization evidence by itself: a
        // plain success cannot establish that the operation was protected, so
        // the existing state is kept (#1801). Failures below do carry
        // evidence.
        return result;
      } catch (error) {
        applyToolCallAuthorizationEvidence(serverInfo, {
          outcome: classifyToolCallAuthorization(error),
        });
        throw error;
      } finally {
        endTool?.();
      }
    },
    toolParams.name,
  );

const setupServerKeepAlive = (serverInfo: ServerInfo, serverConfig: ServerConfig): void => {
  const client = serverInfo.client;
  const alwaysOnStdio = isStdioServer(serverConfig) && serverConfig.startOnDemand !== true;
  if (
    client &&
    serverInfo.status === 'connected' &&
    (serverInfo.transport instanceof SSEClientTransport ||
      serverInfo.transport instanceof StreamableHTTPClientTransport ||
      alwaysOnStdio)
  ) {
    client.onclose = () => {
      const current = getServerByName(serverInfo.name);
      if (current?.client !== client || current.status !== 'connected') return;
      current.status = 'disconnected';
      current.error = 'Upstream connection closed';
      void resourceSubscriptions.handleServerClosed(current.name, { permanent: false });
      // Only arm stdio recovery after an established connection is lost.
      if (alwaysOnStdio) current.recovery ??= { attempts: 0 };
      setupServerKeepAlive(current, serverConfig);
    };
  }
  // Timers created here inherit the context, so each ping and reconnect is
  // attributed to this server.
  withServerLogContext(serverInfo.name, () =>
    setupClientKeepAlive(serverInfo, serverConfig, {
      reconnectServer,
      ...(alwaysOnStdio && serverInfo.recovery
        ? {
            recoverStdio: true,
            reconnectServer: (name: string) =>
              reconnectServer(name, {
                info: serverInfo,
                recovery: serverInfo.recovery,
                generation: serverInfo.runtimeGeneration,
                configAtLookup: serverInfo.config,
              }),
          }
        : {}),
    }).catch((error) =>
      logger.warn('Keepalive setup failed', {
        serverName: serverInfo.name,
        error: summarizeErrorForLogging(error),
      }),
    ),
  );
};

const canRecoverStdio = (conf: ServerConfig | null | undefined): conf is ServerConfig =>
  !!conf &&
  conf.enabled !== false &&
  isStdioServer(conf) &&
  !requiresRequestCredentials(conf) &&
  conf.startOnDemand !== true;

type StdioRecovery = {
  info: ServerInfo;
  recovery: ServerInfo['recovery'];
  generation: ServerInfo['runtimeGeneration'];
  configAtLookup: ServerInfo['config'];
};

const stillOwnsStdioRecovery = ({ info, recovery, generation }: StdioRecovery): boolean =>
  !!recovery &&
  getServerByName(info.name) === info &&
  info.recovery === recovery &&
  info.runtimeGeneration === generation &&
  info.status === 'disconnected' &&
  info.enabled !== false;

// Forget the logs of servers that are gone. Going by what is left rather than
// by the removed name also clears lines a removed server wrote afterwards.
const retainPublishedServerLogs = (): void =>
  logService.retainServerLogs(serverInfos.map((info) => info.name));

// Initialize MCP server clients. The pass belongs to no server even when a
// reconnect of one server starts it: it also walks every other server, and the
// per-server work inside it sets that server's log context itself.
export const initializeClientsFromSettings = (
  ...args: Parameters<typeof initializeClientsForPass>
): ReturnType<typeof initializeClientsForPass> =>
  withServerLogContext(undefined, () => initializeClientsForPass(...args));

const initializeClientsForPass = async (
  isInit: boolean,
  serverName?: string,
  options?: {
    reportEmbeddingProgress?: boolean;
    declarations?: ServerConfigWithName[];
    preserveExisting?: boolean;
    stdioRecovery?: StdioRecovery;
  },
): Promise<ServerInfo[]> => {
  const allServers: ServerConfigWithName[] =
    options?.declarations ?? (await getServerDao().findAll());
  const existingServerInfos = serverInfos;
  const nextServerInfos: ServerInfo[] = [];
  const preservedServerInfos = new Set<ServerInfo>();
  const stdioRecovery = options?.stdioRecovery;
  const generation = stdioRecovery ? initGeneration : ++initGeneration;
  const concurrency = resolveStartupConcurrency();
  const connectGate = createConnectGate(concurrency);
  // Set once this pass swaps its entries into `serverInfos`. Until then a
  // queued server cannot have been retired by anyone, because the entry that
  // `closeServer`/`toggleServerStatus` would act on is not published yet.
  let entriesPublished = false;
  if (isInit && concurrency > 0) {
    logger.log(`Connecting upstream servers with a concurrency limit of ${concurrency}`);
  }

  try {
    for (const conf of allServers) {
      const { name } = conf;

      // Names loaded from disk are not rejected (that would break existing
      // configs on upgrade), but a strict client may drop the whole tools/list
      // if the server name produces a non-conforming downstream tool name.
      if (isInit) {
        const nameValidation = validateServerName(name);
        if (!nameValidation.valid) {
          logger.warn(
            `Server name '${name}' does not match the MCP tool-name charset (${nameValidation.message}); downstream tool names may be rejected by strict clients`,
          );
        }
      }

      // Expand environment variables in all configuration values
      const expandedConf = await expandServerConfig(conf);
      if (
        stdioRecovery &&
        (!stillOwnsStdioRecovery(stdioRecovery) || !canRecoverStdio(expandedConf))
      ) {
        return serverInfos;
      }

      if (options?.preserveExisting) {
        const existing = existingServerInfos.find((info) => info.name === name);
        if (existing) {
          preservedServerInfos.add(existing);
          nextServerInfos.push(existing);
          continue;
        }
      }

      // Skip disabled servers
      if (expandedConf.enabled === false) {
        logger.log(`Skipping disabled server: ${name}`);
        nextServerInfos.push({
          name,
          owner: expandedConf.owner,
          visibility: expandedConf.visibility,
          sharedWithUserGroups: expandedConf.sharedWithUserGroups,
          sharedWithUsers: expandedConf.sharedWithUsers,
          status: 'disconnected',
          error: null,
          tools: [],
          prompts: [],
          resources: [],
          createTime: Date.now(),
          enabled: false,
        });
        continue;
      }

      if (requiresRequestCredentials(conf) || requiresRequestCredentials(expandedConf)) {
        if (hasPersonalAuthentication(expandedConf)) {
          validateCredentialTemplate(expandedConf);
        }
        nextServerInfos.push({
          name,
          owner: expandedConf.owner,
          visibility: expandedConf.visibility,
          sharedWithUserGroups: expandedConf.sharedWithUserGroups,
          sharedWithUsers: expandedConf.sharedWithUsers,
          enabled: true,
          status: 'disconnected',
          error: null,
          tools: [],
          prompts: [],
          resources: [],
          createTime: Date.now(),
          config: expandedConf,
        });
        continue;
      }

      // On-demand stdio servers: skip startup connect; spawn lazily on first
      // tool call. startOnDemand is a stdio-only optimisation - HTTP/SSE and
      // OpenAPI servers have no deferred child process, so they connect normally.
      // Preserve existing runtime state (tools/prompts populated from a previous
      // connection) so the tool list stays visible to agents even while sleeping.
      const awaitsValues =
        Boolean(serverName) &&
        serverName !== name &&
        existingServerInfos.some((info) => info.name === name && info.awaitingValues);
      if (expandedConf.startOnDemand === true && isStdioServer(expandedConf) && !awaitsValues) {
        const existingOnDemand = existingServerInfos.find((s) => s.name === name);
        const configChanged =
          JSON.stringify(withoutReadOnlyMetadata(existingOnDemand?.config)) !==
          JSON.stringify(withoutReadOnlyMetadata(expandedConf));
        // Active calls, spawn promises and idle callbacks must share the same
        // runtime object across reloads, not copies of its mutable state.
        const onDemandInfo: ServerInfo = existingOnDemand ?? {
          name,
          status: 'disconnected',
          error: null,
          tools: [],
          prompts: [],
          resources: [],
          createTime: Date.now(),
        };
        // A reconnect closes the client before rebuilding the entry. Carrying
        // `status: 'connected'` (and the closed handle) into the new entry would
        // make `ensureServerReady` return immediately and dispatch the next call
        // to a dead client. A changed config always needs a fresh spawn, and a
        // closed client is never "ready".
        const needsRespawn =
          configChanged || (onDemandInfo.status === 'connected' && !onDemandInfo.client);
        // A targeted reconnect (e.g. the user edited in the missing values) ends
        // the waiting state. Keeping the flag would permanently bypass the
        // hidden-values error masking in getServersInfo.
        const endsWaiting = serverName === name && onDemandInfo.awaitingValues === true;
        Object.assign(onDemandInfo, {
          owner: expandedConf.owner,
          visibility: expandedConf.visibility,
          sharedWithUserGroups: expandedConf.sharedWithUserGroups,
          sharedWithUsers: expandedConf.sharedWithUsers,
          enabled: true,
          config: expandedConf,
          ...(endsWaiting ? { awaitingValues: undefined, error: null } : {}),
          ...(needsRespawn
            ? {
                status: 'disconnected' as const,
                client: undefined,
                transport: undefined,
                keepAliveIntervalId: undefined,
              }
            : {}),
        });
        const cachedTools = await prepareCapabilitySnapshot(onDemandInfo, expandedConf);
        if (cachedTools !== undefined) {
          if (!existingOnDemand || configChanged || onDemandInfo.tools.length === 0)
            updateServerToolsCache(onDemandInfo, cachedTools, { restored: true });
        } else if (configChanged || onDemandInfo.capabilityCache?.state === 'stale') {
          onDemandInfo.tools = [];
        }
        nextServerInfos.push(onDemandInfo);
        logger.log(`Skipping startup connect for on-demand server: ${name}`);
        continue;
      }

      // Reuse this server's existing runtime state instead of reconnecting when:
      // - a targeted reload/reconnect (serverName) was requested for a
      //   *different* server — preserve its current state regardless of
      //   status. Reloading one server must not reconnect unrelated servers
      //   (e.g. failed/disconnected ones), which would also leak their
      //   previous stdio child processes. See #921.
      // - a general/full initialization (no serverName) — preserve this
      //   server's state if it is already connected, or if an OAuth
      //   authorization is in flight. Reconnecting during PKCE authorization
      //   would replace the pending code verifier and break the callback.
      const existingServer = existingServerInfos.find((s) => s.name === name);
      const isDifferentServer = Boolean(serverName) && serverName !== name;
      const hasInflightOAuthAuthorization =
        existingServer?.status === 'oauth_required' &&
        Boolean(expandedConf.oauth?.pendingAuthorization?.state || existingServer.oauth?.state);
      if (
        existingServer &&
        (isDifferentServer ||
          (!serverName && (existingServer.status === 'connected' || hasInflightOAuthAuthorization)))
      ) {
        // Timer callbacks must keep owning the published runtime entry.
        Object.assign(existingServer, {
          owner: expandedConf.owner,
          visibility: expandedConf.visibility,
          sharedWithUserGroups: expandedConf.sharedWithUserGroups,
          sharedWithUsers: expandedConf.sharedWithUsers,
          enabled: expandedConf.enabled === undefined ? true : expandedConf.enabled,
        });
        if (!isDifferentServer && existingServer.config) {
          existingServer.config = withServerMetadata(existingServer.config, {
            tags: expandedConf.tags,
            description: expandedConf.description,
            repositoryUrl: expandedConf.repositoryUrl,
            documentationUrl: expandedConf.documentationUrl,
          });
        }
        preservedServerInfos.add(existingServer);
        nextServerInfos.push(existingServer);
        logger.log(
          hasInflightOAuthAuthorization
            ? `Server '${name}' has an in-flight OAuth authorization; preserving existing state.`
            : `Server '${name}' is already connected.`,
        );
        continue;
      }

      if (existingServer?.keepAliveIntervalId) {
        clearInterval(existingServer.keepAliveIntervalId);
        existingServer.keepAliveIntervalId = undefined;
      }
      if (existingServer?.client) existingServer.client.onclose = undefined;

      let transport: any;
      let openApiClient;
      if (expandedConf.type === 'route') {
        const serverInfo: ServerInfo = {
          name,
          owner: expandedConf.owner,
          visibility: expandedConf.visibility,
          sharedWithUserGroups: expandedConf.sharedWithUserGroups,
          sharedWithUsers: expandedConf.sharedWithUsers,
          status: 'disconnected',
          error: null,
          tools: [],
          prompts: [],
          resources: [],
          createTime: Date.now(),
          enabled: expandedConf.enabled === undefined ? true : expandedConf.enabled,
          config: expandedConf,
        };
        nextServerInfos.push(serverInfo);
        continue;
      }
      if (expandedConf.type === 'graphql') {
        const serverInfo: ServerInfo = {
          name,
          owner: expandedConf.owner,
          visibility: expandedConf.visibility,
          sharedWithUserGroups: expandedConf.sharedWithUserGroups,
          sharedWithUsers: expandedConf.sharedWithUsers,
          status: 'connecting',
          error: null,
          tools: [],
          prompts: [],
          resources: [],
          createTime: Date.now(),
          enabled: expandedConf.enabled === undefined ? true : expandedConf.enabled,
          config: expandedConf,
        };
        nextServerInfos.push(serverInfo);

        try {
          const graphqlClient = new GraphQLClient(expandedConf, {
            persistOAuth2Token: async (oauth2) => {
              const graphqlConfig = {
                ...(expandedConf.graphql || {}),
                security: {
                  ...(expandedConf.graphql?.security || { type: 'oauth2' as const }),
                  type: 'oauth2' as const,
                  oauth2: { ...oauth2 },
                },
              };

              expandedConf.graphql = graphqlConfig;
              serverInfo.config = { ...expandedConf, graphql: graphqlConfig };

              await getServerDao().update(name, { graphql: graphqlConfig });
            },
          });

          logger.log(`Initializing GraphQL server: ${name}...`);
          await withServerLogContext(name, () => graphqlClient.initialize());

          const mcpTools: Tool[] = graphqlClient.getTools().map((tool) => ({
            name: `${name}${getNameSeparator()}${tool.name}`,
            description: tool.description,
            inputSchema: cleanInputSchema(tool.inputSchema),
          }));

          serverInfo.status = 'connected';
          serverInfo.tools = mcpTools;
          serverInfo.graphqlClient = graphqlClient;

          for (const warning of graphqlClient.getWarnings()) {
            logger.warn(`GraphQL server '${name}': ${warning}`);
          }
          logger.log(
            `Successfully initialized GraphQL server: ${name} with ${mcpTools.length} tools`,
          );

          broadcastToolListChanged();

          syncToolsAsVectorEmbeddings(name, mcpTools, {
            reportProgress: options?.reportEmbeddingProgress === true && serverName === name,
          }).catch((error) => {
            logger.warn(
              `[EMBED_SYNC_ERROR] Failed to sync GraphQL embeddings for server "${name}"`,
            );
            logger.error('Error syncing GraphQL tool embeddings', {
              serverName: name,
              error: summarizeErrorForLogging(error),
            });
          });
          continue;
        } catch (error) {
          withServerLogContext(name, () =>
            logger.error('Failed to initialize GraphQL server', {
              serverName: name,
              error: summarizeErrorForLogging(error),
            }),
          );

          serverInfo.status = 'disconnected';
          serverInfo.error = `Failed to initialize GraphQL server: ${formatErrorForLogging(error)}`;
          continue;
        }
      }
      if (expandedConf.type === 'openapi') {
        // Handle OpenAPI type servers
        if (!expandedConf.openapi?.url && !expandedConf.openapi?.schema) {
          withServerLogContext(name, () =>
            logger.warn(
              `Skipping OpenAPI server '${name}': missing OpenAPI specification URL or schema`,
            ),
          );
          nextServerInfos.push({
            name,
            owner: expandedConf.owner,
            visibility: expandedConf.visibility,
            sharedWithUserGroups: expandedConf.sharedWithUserGroups,
            sharedWithUsers: expandedConf.sharedWithUsers,
            status: 'disconnected',
            error: 'Missing OpenAPI specification URL or schema',
            tools: [],
            prompts: [],
            resources: [],
            createTime: Date.now(),
          });
          continue;
        }

        // Create server info first and keep reference to it
        const serverInfo: ServerInfo = {
          name,
          owner: expandedConf.owner,
          visibility: expandedConf.visibility,
          sharedWithUserGroups: expandedConf.sharedWithUserGroups,
          sharedWithUsers: expandedConf.sharedWithUsers,
          status: 'connecting',
          error: null,
          tools: [],
          prompts: [],
          resources: [],
          createTime: Date.now(),
          enabled: expandedConf.enabled === undefined ? true : expandedConf.enabled,
          config: expandedConf, // Store reference to expanded config for OpenAPI passthrough headers
        };
        nextServerInfos.push(serverInfo);

        try {
          // Create OpenAPI client instance
          openApiClient = new OpenAPIClient(expandedConf, {
            persistOAuth2Token: async (oauth2) => {
              const openapiConfig = {
                ...(expandedConf.openapi || {}),
                security: {
                  ...(expandedConf.openapi?.security || { type: 'oauth2' as const }),
                  type: 'oauth2' as const,
                  oauth2: { ...oauth2 },
                },
              };

              expandedConf.openapi = openapiConfig;
              serverInfo.config = {
                ...expandedConf,
                openapi: openapiConfig,
              };

              await getServerDao().update(name, {
                openapi: openapiConfig,
              });
            },
          });

          logger.log(`Initializing OpenAPI server: ${name}...`);

          // Perform async initialization
          const initializingClient = openApiClient;
          await withServerLogContext(name, () => initializingClient.initialize());

          // Convert OpenAPI tools to MCP tool format
          const openApiTools = openApiClient.getTools();
          const mcpTools: Tool[] = openApiTools.map((tool) => ({
            name: `${name}${getNameSeparator()}${tool.name}`,
            description: tool.description,
            inputSchema: cleanInputSchema(tool.inputSchema),
          }));

          // Update server info with successful initialization
          serverInfo.status = 'connected';
          serverInfo.tools = mcpTools;
          serverInfo.openApiClient = openApiClient;

          logger.log(
            `Successfully initialized OpenAPI server: ${name} with ${mcpTools.length} tools`,
          );

          // Broadcast now that tools are loaded. OpenAPI servers expose tools
          // only (no prompts/resources). See the standard-path note above.
          broadcastToolListChanged();

          // Save tools as vector embeddings for search
          syncToolsAsVectorEmbeddings(name, mcpTools, {
            reportProgress: options?.reportEmbeddingProgress === true && serverName === name,
            knownRuntimeToolNames: mcpTools.map((tool) => tool.name),
          }).catch((error) => {
            logger.warn(
              `[EMBED_SYNC_ERROR] Failed to sync OpenAPI embeddings for server "${name}"`,
            );
            logger.error('Error syncing OpenAPI tool embeddings', {
              serverName: name,
              error: summarizeErrorForLogging(error),
            });
          });
          continue;
        } catch (error) {
          withServerLogContext(name, () =>
            logger.error('Failed to initialize OpenAPI server', {
              serverName: name,
              error: summarizeErrorForLogging(error),
            }),
          );

          // Update the already pushed server info with error status
          serverInfo.status = 'disconnected';
          serverInfo.error = `Failed to initialize OpenAPI server: ${formatErrorForLogging(error)}`;
          continue;
        }
      } else {
        try {
          transport = await withServerLogContext(name, () =>
            stdioRecovery
              ? createTransportFromConfig(
                  name,
                  expandedConf,
                  undefined,
                  undefined,
                  undefined,
                  () => getServerByName(name)?.transport === transport,
                )
              : createTransportFromConfig(name, expandedConf),
          );
        } catch (error) {
          if (stdioRecovery) {
            // Keep the disconnected entry and its backoff state. The recovery
            // timer handles the rejection and schedules the next attempt.
            if (stillOwnsStdioRecovery(stdioRecovery)) throw error;
            return serverInfos;
          }
          // Fail this server only. Letting the error escape the loop hits the
          // outer catch, which restores `serverInfos` to its previous value -
          // empty at startup - so a single malformed config (an unparseable URL
          // rejected by assertSafeUrl, say) would drop every server from
          // getServersInfo and leave the whole fleet reporting 'connecting'.
          // The OpenAPI branch above already isolates its failures this way.
          withServerLogContext(name, () =>
            logger.error('Failed to create transport for server', {
              serverName: name,
              error: summarizeErrorForLogging(error),
            }),
          );
          nextServerInfos.push({
            name,
            owner: expandedConf.owner,
            visibility: expandedConf.visibility,
            sharedWithUserGroups: expandedConf.sharedWithUserGroups,
            sharedWithUsers: expandedConf.sharedWithUsers,
            status: 'disconnected',
            error: `Failed to create transport: ${formatErrorForLogging(error)}`,
            tools: [],
            prompts: [],
            resources: [],
            createTime: Date.now(),
            enabled: true,
            config: expandedConf,
          });
          continue;
        }
      }

      const serverInfoRef: { current?: ServerInfo } = {};
      const negotiationMode = resolveUpstreamProtocolMode(expandedConf);
      const client = createUpstreamMcpClient(name, () => serverInfoRef.current, expandedConf);

      // Get request options from server configuration, with fallbacks
      const serverRequestOptions = expandedConf.options || {};
      const defaultRequestTimeout = Number(process.env.DEFAULT_REQUEST_TIMEOUT) || 60000;
      const requestOptions = {
        timeout: serverRequestOptions.timeout || defaultRequestTimeout,
        resetTimeoutOnProgress: serverRequestOptions.resetTimeoutOnProgress ?? true,
        maxTotalTimeout: serverRequestOptions.maxTotalTimeout,
      };
      const initRequestOptions = isInit
        ? {
            ...requestOptions,
            timeout: Number(config.initTimeout) || 60000,
          }
        : undefined;

      // Create server info first and keep reference to it
      const serverInfo: ServerInfo = {
        name,
        owner: expandedConf.owner,
        visibility: expandedConf.visibility,
        sharedWithUserGroups: expandedConf.sharedWithUserGroups,
        sharedWithUsers: expandedConf.sharedWithUsers,
        status: 'connecting',
        recovery: existingServer?.recovery,
        error: existingServer?.recovery ? existingServer.error : null,
        tools: [],
        prompts: [],
        resources: [],
        client,
        transport,
        options: requestOptions,
        createTime: Date.now(),
        config: expandedConf, // Store reference to expanded config
      };
      serverInfoRef.current = serverInfo;

      const pendingAuth = expandedConf.oauth?.pendingAuthorization;
      if (pendingAuth) {
        serverInfo.status = 'oauth_required';
        serverInfo.recovery = undefined;
        serverInfo.error = null;
        serverInfo.oauth = {
          // An expired link would only fail at the callback after the user has
          // signed in upstream (#1682). Drop it so the dashboard asks for a
          // fresh one; the connect below normally replaces it anyway.
          authorizationUrl: isOAuthStateExpired(pendingAuth.createdAt)
            ? undefined
            : pendingAuth.authorizationUrl,
          state: pendingAuth.state,
        };
      }
      if (stdioRecovery) {
        const ownsRecovery = stillOwnsStdioRecovery(stdioRecovery);
        const configChanged = stdioRecovery.info.config !== stdioRecovery.configAtLookup;
        if (!ownsRecovery || configChanged) {
          // This transport never started, but can still own temporary files.
          try {
            await transport.close();
          } catch (error) {
            logger.warn('Error closing cancelled stdio recovery transport', {
              serverName: name,
              error,
            });
          }
          // Metadata edits can replace the configuration without replacing
          // the runtime. Retry from a fresh lookup instead of publishing stale
          // visibility or sharing settings.
          if (configChanged && stillOwnsStdioRecovery(stdioRecovery)) {
            throw new Error('Server configuration changed during stdio recovery');
          }
          return serverInfos;
        }
        // Replace only this entry against live state, before starting the
        // child. Cleanup can then find and close it during the handshake.
        serverInfos = serverInfos.map((entry) =>
          entry === stdioRecovery.info ? serverInfo : entry,
        );
        entriesPublished = true;
        closeServerRuntime(stdioRecovery.info);
      } else {
        nextServerInfos.push(serverInfo);
      }

      // Before publication this pass owns the entry. Once published, the
      // live runtime must still own the client when discovery settles.
      const liveServerInfo = (): ServerInfo | undefined => {
        if (stdioGrantForTransport.get(transport)?.revoked) return undefined;
        if (!entriesPublished && generation === initGeneration) return serverInfo;
        const current = serverInfos.find((si) => si.name === name);
        return current?.client === client && current.enabled !== false ? current : undefined;
      };

      // A queued connection has not spawned anything yet, so cancelling it is
      // free - and necessary: `closeServerRuntime` clears the client/transport
      // references that would later own the child process, so connecting after
      // a disable strands a process nothing can clean up.
      const connectStillWanted = (): boolean => {
        // Until this pass publishes its entries, nothing else can have retired
        // this server: the entry a disable would act on does not exist yet.
        if (!entriesPublished) return true;

        const current = serverInfos.find((si) => si.name === name);
        // Gone from the configuration while it waited.
        if (!current) return false;
        // Client identity, not the generation, decides whether anyone is still
        // waiting on this connect - the same rule liveServerInfo() applies to
        // the result. A later pass that *preserved* this server spreads our
        // client into its entry and relies on this very connect to complete it
        // (a scoped reload preserves every other server whatever its status,
        // see #921), so cancelling on generation alone would strand it on
        // 'connecting' for good - the failure #1150 was about. A later pass
        // that rebuilt the server carries a client of its own, and disabling
        // closes the runtime before replacing the entry, so in both of those
        // cases the published entry no longer carries our client.
        return current.client === client && current.enabled !== false;
      };

      // The gate may start this connect from another server's callback, and the
      // callbacks below are registered outside any server context, so each one
      // is bound to this server for its log entries.
      const connectPromise = connectGate
        .run(
          bindServerLogContext(name, () =>
            connectClientWithDiagnostics(
              client,
              transport,
              negotiationMode === 'auto'
                ? {
                    ...(initRequestOptions || requestOptions),
                    legacyFallbackTransport: () => createTransportFromConfig(name, expandedConf),
                  }
                : initRequestOptions || requestOptions,
            ),
          ),
          connectStillWanted,
        )
        .then(
          bindServerLogContext(name, async () => {
            // A legacy retry after a failed probe connects on a fresh transport, so
            // the runtime must point at the transport that actually connected.
            const connectedTransport = client.transport as any;
            if (connectedTransport && connectedTransport !== transport) {
              transport = connectedTransport;
              serverInfo.transport = connectedTransport;
            }
            const info = liveServerInfo();
            if (!info) {
              // Nothing will ever read this connection again, so shut it down
              // rather than leaving its stdio child process running.
              logger.log(`Discarding superseded connection result for server: ${name}`);
              if (serverInfo.client === client) closeServerRuntime(serverInfo);
              return;
            }
            logger.log(`Successfully connected client for server: ${name}`);
            const serverVersion = client.getServerVersion?.();
            info.version = serverVersion?.version;
            info.serverInfoName = serverVersion?.name;
            info.instructions = client.getInstructions?.();
            // Record the resolved npx/uvx package version backing this server.
            applyResolvedPackageVersion(info, expandedConf);
            const capabilities: ServerCapabilities | undefined = client.getServerCapabilities();
            info.supportsResourceSubscribe = capabilities?.resources?.subscribe === true;
            info.capabilitySummary = summarizeUpstreamCapabilities(capabilities);
            logger.log('Server capabilities', JSON.stringify(capabilities));

            // A self-connection only mirrors this hub's aggregate lists. Loading
            // them would duplicate every capability back into the aggregate and
            // leave resource echoes untraceable because resources have no server
            // name prefix. Treat the connection as connected but empty.
            if (isHubSelfConnection(client)) {
              info.tools = [];
              info.prompts = [];
              info.resources = [];
              info.resourceTemplates = [];
              info.supportsResourceSubscribe = false;
              info.capabilitySummary = undefined;
              info.upstreamSkills = undefined;
              info.upstreamEvents = undefined;
              info.status = 'connected';
              info.error = null;
              setupServerKeepAlive(info, expandedConf);
              logger.warn(
                `Ignoring capabilities from self-connection '${name}' to prevent a recursive list loop`,
              );
              return;
            }

            const initialCacheVersions = { ...getServerCacheVersions(info) };
            const discoveryTasks: Promise<void>[] = [];
            let fatalDiscoveryFailure: { cause: unknown } | undefined;
            let secondaryDeterministicFailure: { cause: unknown } | undefined;
            let discoveredTools: McpTool[] | undefined;
            let discoveredPrompts: McpPrompt[] | undefined;
            let discoveredResources: McpResource[] | undefined;
            let succeededCapabilities = 0;

            if (capabilities?.tools) {
              const toolsDiscovery = client
                .listTools({}, initRequestOptions || requestOptions)
                .then((tools) => {
                  if (!liveServerInfo()) return;
                  logger.log(`Successfully listed ${tools.tools.length} tools for server: ${name}`);
                  discoveredTools = tools.tools;
                  succeededCapabilities += 1;
                })
                .catch((error) => {
                  logger.error('Failed to list tools for server', {
                    serverName: name,
                    error: summarizeErrorForLogging(error),
                  });
                  fatalDiscoveryFailure ??= { cause: error };
                });
              discoveryTasks.push(toolsDiscovery);
            }

            if (capabilities?.prompts) {
              const promptsDiscovery = client
                .listPrompts({}, initRequestOptions || requestOptions)
                .then((prompts) => {
                  if (!liveServerInfo()) return;
                  logger.log(
                    `Successfully listed ${prompts.prompts.length} prompts for server: ${name}`,
                  );
                  discoveredPrompts = prompts.prompts;
                  succeededCapabilities += 1;
                })
                .catch((error) => {
                  if (isDeterministicCapabilityDiscoveryError(error)) {
                    logger.warn(
                      'Failed to list prompts for server with non-retryable protocol error',
                      {
                        serverName: name,
                        error: summarizeErrorForLogging(error),
                      },
                    );
                    secondaryDeterministicFailure ??= { cause: error };
                  } else {
                    logger.error('Failed to list prompts for server', {
                      serverName: name,
                      error: summarizeErrorForLogging(error),
                    });
                    fatalDiscoveryFailure ??= { cause: error };
                  }
                });
              discoveryTasks.push(promptsDiscovery);
            }

            if (capabilities?.resources) {
              const templateDiscovery = refreshServerResourceTemplatesCache(
                liveServerInfo,
                client,
                initRequestOptions || requestOptions,
              );
              const resourcesDiscovery = client
                .listResources({}, initRequestOptions || requestOptions)
                .then((resources) => {
                  if (!liveServerInfo()) return;
                  logger.log(
                    `Successfully listed ${resources.resources.length} resources for server: ${name}`,
                  );
                  discoveredResources = resources.resources;
                  succeededCapabilities += 1;
                })
                .catch(async (error) => {
                  if (isDeterministicCapabilityDiscoveryError(error)) {
                    // A template-only upstream may not implement resources/list.
                    if ((await templateDiscovery)?.length) {
                      succeededCapabilities += 1;
                      discoveredResources = [];
                      return;
                    }
                    logger.warn(
                      'Failed to list resources for server with non-retryable protocol error',
                      {
                        serverName: name,
                        error: summarizeErrorForLogging(error),
                      },
                    );
                    secondaryDeterministicFailure ??= { cause: error };
                  } else {
                    logger.error('Failed to list resources for server', {
                      serverName: name,
                      error: summarizeErrorForLogging(error),
                    });
                    fatalDiscoveryFailure ??= { cause: error };
                  }
                });
              discoveryTasks.push(resourcesDiscovery);
            }

            await Promise.all(discoveryTasks);
            const current = liveServerInfo();
            if (!current) {
              if (serverInfo.client === client) closeServerRuntime(serverInfo);
              return;
            }

            const discoveryFailure =
              fatalDiscoveryFailure ??
              (succeededCapabilities === 0 ? secondaryDeterministicFailure : undefined);

            if (discoveryFailure) {
              current.tools = [];
              current.prompts = [];
              current.resources = [];
              current.resourceTemplates = undefined;
              if (current.status !== 'oauth_required') {
                current.status = 'disconnected';
                current.error = `Failed to list data: ${formatErrorForLogging(discoveryFailure.cause)}`;
              }
              setupServerKeepAlive(current, expandedConf);
              return;
            }

            const currentCacheVersions = getServerCacheVersions(current);
            if (
              discoveredTools !== undefined &&
              currentCacheVersions.tools === initialCacheVersions.tools
            ) {
              updateServerToolsCache(current, discoveredTools, {
                reportEmbeddingProgress:
                  options?.reportEmbeddingProgress === true && serverName === name,
              });
            }
            if (
              discoveredPrompts !== undefined &&
              currentCacheVersions.prompts === initialCacheVersions.prompts
            ) {
              updateServerPromptsCache(current, discoveredPrompts);
            }
            if (
              discoveredResources !== undefined &&
              currentCacheVersions.resources === initialCacheVersions.resources
            ) {
              updateServerResourcesCache(current, discoveredResources);
            }

            current.status = 'connected';
            current.error = null;
            setupServerKeepAlive(current, expandedConf);
            void resourceSubscriptions.handleServerConnected(current);
            // List handlers only expose capabilities from connected servers.
            if (discoveredTools !== undefined) broadcastToolListChanged();
            if (discoveredPrompts !== undefined) broadcastPromptListChanged();
            if (discoveredResources !== undefined) broadcastResourceListChanged();
            void refreshUpstreamCapabilityCatalogs(current);
          }),
        )
        .catch(
          bindServerLogContext(name, async (error: any) => {
            if (error instanceof QueuedConnectCancelledError) {
              logger.log(
                `Cancelled queued connection for server: ${name} (disabled, removed or superseded while queued)`,
              );
              if (serverInfo.client === client) closeServerRuntime(serverInfo);
              return;
            }

            const info = liveServerInfo();
            if (!info) {
              logger.log(`Discarding superseded connection failure for server: ${name}`);
              if (serverInfo.client === client) closeServerRuntime(serverInfo);
              return;
            }

            // Check if this is an OAuth authorization / re-authorization error
            const isOAuthError = isOAuthReauthorizationError(error);

            if (isOAuthError) {
              // OAuth provider should have already set the status to 'oauth_required'
              // and stored the authorization URL in serverInfo.oauth
              logger.log(
                `OAuth authorization required for server ${name}. Status should be set to 'oauth_required'.`,
              );
              // Make sure status is set correctly
              if (info.status !== 'oauth_required') {
                info.status = 'oauth_required';
              }
              info.error = null;
              info.recovery = undefined;
            } else {
              logger.error('Failed to connect client for server', {
                serverName: name,
                error: summarizeErrorForLogging(error),
              });
              // Other connection errors
              info.status = 'disconnected';
              info.error = `Failed to connect: ${formatErrorForLogging(error)}`;
              setupServerKeepAlive(info, expandedConf);
            }
          }),
        )
        .finally(() => {
          // Only clear our own promise: a reconnect may already have published
          // an entry whose connect is the one callers should wait on.
          if (serverInfo.connectingPromise === connectPromise) {
            serverInfo.connectingPromise = undefined;
          }
        });
      serverInfo.connectingPromise = connectPromise;
      logger.log(`Initialized client for server: ${name}`);
    }
  } catch (error) {
    // An unpublished pass must not roll back a concurrent recovery.
    if (!stdioRecovery) {
      logger.error('Failed to initialize upstream clients', {
        error: summarizeErrorForLogging(error),
      });
    }
    throw error;
  }

  if (stdioRecovery) return serverInfos;
  // A recovery can replace an entry while this pass is setting up another
  // server. Preserve the live entry (or its removal), not the old snapshot.
  const liveByName = new Map(serverInfos.map((info) => [info.name, info]));
  const originalEntries = new Set(existingServerInfos);
  const displacedStdio: ServerInfo[] = [];
  serverInfos = nextServerInfos.flatMap((info) => {
    const live = liveByName.get(info.name);
    if (preservedServerInfos.has(info)) return live ? [live] : [];
    // This pass is rebuilding the entry, not preserving it. A recovery that
    // published in the meantime owns a child that the caller never closed.
    if (live && live !== info && !originalEntries.has(live) && isStdioServer(live.config)) {
      displacedStdio.push(live);
    }
    return [info];
  });
  entriesPublished = true;
  for (const info of displacedStdio) closeServerRuntime(info);
  retainPublishedServerLogs();
  await revalidateAllRouteServers();

  // Populate the tool cache for on-demand stdio servers so their tools are
  // visible to agents, then put them back to sleep. Running here (rather than
  // only at startup) also covers servers added/enabled/reloaded after startup.
  const primePromise = primeOnDemandServers(connectGate);
  // At full startup (no serverName) keep prime fire-and-forget so a slow or
  // broken on-demand server does not block init. For a targeted reload/edit
  // (serverName set), await it so the caller - and the dashboard refresh that
  // follows the HTTP response - sees the cached tools immediately instead of an
  // empty list that only fills in after the fire-and-forget prime completes and
  // the next poll picks it up. See #1032.
  if (serverName) {
    await primePromise;
  }

  return serverInfos;
};

export const reconcileReplicaServers = async (
  declarations: ServerConfigWithName[],
): Promise<void> => {
  const expanded = new Map<string, ServerConfig>();
  for (const declaration of declarations) {
    const resolved = await expandServerConfig(declaration);
    validateCredentialTemplate(resolved);
    validateMaxBufferSize(resolved.options?.maxBufferSize);
    expanded.set(declaration.name, resolved);
  }
  // Tags and the metadata links are read-time metadata, not connection
  // settings: a replica must adopt their new values without reconnecting.
  const comparable = (config: ServerConfig | undefined) =>
    stripNullishDeep(withoutReadOnlyMetadata(config));
  const deniedOwners = new Set<string>();
  const stdioOwners = new Set(
    [...expanded.values()].filter(runsOwnedStdio).map((conf) => conf.owner),
  );
  for (const owner of stdioOwners) {
    if (!hasStdioOwnerPermission(await getUserDao().findByUsername(owner))) {
      deniedOwners.add(owner);
      for (const cancel of stdioConnections.get(owner)?.values() ?? []) cancel();
    }
  }
  const changed = serverInfos.filter((info) => {
    const next = expanded.get(info.name);
    if (runsOwnedStdio(next) && deniedOwners.has(next.owner)) {
      if (info.error !== STDIO_PERMISSION_REVOKED) disconnectStdioRuntime(info);
      info.enabled = next.enabled !== false;
      return false;
    }
    return (
      info.error === STDIO_PERMISSION_REVOKED ||
      !isDeepStrictEqual(comparable(info.config), comparable(next)) ||
      (info.enabled !== false) !== (next?.enabled !== false)
    );
  });
  for (const info of serverInfos) {
    const next = expanded.get(info.name);
    if (next && !changed.includes(info)) {
      const previous = info.config;
      info.config = next;
      if (!isDeepStrictEqual(normalizeTagList(previous?.tags), normalizeTagList(next.tags))) {
        syncServerMetadataEmbedding(info.name);
      }
      if (!isDeepStrictEqual(previous?.tools, next.tools)) {
        const runtimeNames = info.tools.map((tool) => tool.name);
        for (const tool of info.tools) {
          const previousTags = normalizeTagList(
            findToolConfig(previous?.tools, info.name, tool.name, runtimeNames)?.tags,
          );
          const nextTags = normalizeTagList(
            findToolConfig(next.tools, info.name, tool.name, runtimeNames)?.tags,
          );
          if (!isDeepStrictEqual(previousTags, nextTags)) {
            void syncToolEmbedding(info.name, tool.name);
          }
        }
      }
    }
  }
  for (const info of changed) closeServer(info.name);
  serverInfos = serverInfos.filter((info) => !changed.includes(info));
  await initializeClientsFromSettings(false, undefined, { declarations, preserveExisting: true });
  broadcastToolListChanged();
  broadcastResourceListChanged();
  broadcastPromptListChanged();
};

// Register all MCP tools
export const registerAllTools = async (
  isInit: boolean,
  serverName?: string,
  options?: { reportEmbeddingProgress?: boolean },
): Promise<void> => {
  await initializeClientsFromSettings(isInit, serverName, options);
};

// Get all server information
export const getServersInfo = async (
  page?: number,
  limit?: number,
  user?: any,
  serverNames?: ReadonlySet<string>,
  options?: { preferIdleCatalog: boolean; includeResourceTemplateCount?: boolean },
): Promise<Omit<ServerInfo, 'client' | 'transport'>[]> => {
  const dataService = getDataService();
  const isNonAdminUser = Boolean(user && !user.isAdmin);

  const isPaginated = limit !== undefined && page !== undefined;
  const allServers: ServerConfigWithName[] = isPaginated
    ? (isNonAdminUser
        ? await getServerDao().findVisibleToUserPaginated(user.username, page, limit)
        : await getServerDao().findAllPaginated(page, limit)
      ).data
    : await getServerDao().findAll();

  // Ensure that servers recently added via DAO but not yet initialized in serverInfos
  // are still visible in the servers list. This avoids a race condition where
  // a POST /api/servers immediately followed by GET /api/servers would not
  // return the newly created server until background initialization completes.
  const combinedServerInfos: ServerInfo[] = [...serverInfos];
  const existingNames = new Set(combinedServerInfos.map((s) => s.name));

  // Create a set of server names we're interested in (for pagination)
  const requestedServerNames = new Set(allServers.map((s) => s.name));

  // Filter serverInfos to only include requested servers if pagination is used
  const filteredServerInfos = isPaginated
    ? combinedServerInfos.filter((s) => requestedServerNames.has(s.name))
    : combinedServerInfos;

  // Add servers from DAO that don't have runtime info yet
  for (const server of allServers) {
    if (!existingNames.has(server.name)) {
      const isEnabled = server.enabled === undefined ? true : server.enabled;
      filteredServerInfos.push({
        name: server.name,
        owner: server.owner,
        visibility: server.visibility,
        sharedWithUserGroups: server.sharedWithUserGroups,
        sharedWithUsers: server.sharedWithUsers,
        // Newly created servers that are enabled should appear as "connecting"
        // until the MCP client initialization completes. Disabled servers remain
        // in the "disconnected" state.
        status: isEnabled ? 'connecting' : 'disconnected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        enabled: isEnabled,
      });
    }
  }

  // Apply user filtering only when NOT using pagination.
  // Paginated non-admin requests are filtered at DAO level; paginated admin requests
  // should remain unfiltered as well.
  const shouldApplyUserFilter = !isPaginated;
  const filterServerInfos: ServerInfo[] =
    shouldApplyUserFilter && dataService.filterData
      ? dataService.filterData(filteredServerInfos, user)
      : filteredServerInfos;

  const principal = (user ||
    UserContextService.getInstance().getCurrentUser()) as RequestPrincipal | null;
  const scopedInfos = serverNames
    ? filterServerInfos.filter((info) => serverNames.has(info.name))
    : filterServerInfos;
  const presentInfo = async (info: ServerInfo): Promise<ServerInfo> => {
    if (
      !hasPersonalAuthentication(info.config) ||
      info.enabled === false ||
      !principal?.username ||
      principal.credentialEligible === false
    )
      return info;
    let ownOAuth: ServerInfo['oauth'];
    try {
      const personal = hasPersonalOAuth(info.config)
        ? await PersonalOAuthContext.load(
            info.name,
            principal.username,
            (await getServerDao().findById(info.name))!,
          )
        : undefined;
      ownOAuth = personal
        ? {
            identityMode: 'personal' as const,
            connected: hasUsablePersonalOAuthGrant(personal),
            authorizationUrl: personal.authorizationUrl,
          }
        : undefined;
      const lease = await principalRuntimes.acquire(
        info.name,
        principal,
        options?.preferIdleCatalog ? 'dashboard' : 'tools',
      );
      try {
        return { ...lease.info, config: info.config, ...(ownOAuth ? { oauth: ownOAuth } : {}) };
      } finally {
        lease.release();
      }
    } catch (error) {
      return {
        ...info,
        ...(ownOAuth ? { status: 'oauth_required' as const, oauth: ownOAuth } : {}),
        error:
          error instanceof CredentialBindingError || error instanceof UpstreamRequestError
            ? error.message
            : 'Unable to prepare upstream server',
      };
    }
  };
  // A route's members may be on another page, or shared by several routes.
  const presentations = new Map<string, Promise<ServerInfo>>();
  const presentOnce = (info: ServerInfo): Promise<ServerInfo> => {
    let presented = presentations.get(info.name);
    if (!presented) {
      presented = presentInfo(info);
      presentations.set(info.name, presented);
    }
    return presented;
  };

  await revalidateAllRouteServers();
  const presentedInfos = await Promise.all(
    scopedInfos.map((info) =>
      isRouteServerInfo(info)
        ? presentRouteForViewer(info, principal, presentOnce)
        : presentOnce(info),
    ),
  );
  // Project only the viewer's global-route count. Listing cards must never wake
  // upstreams or expose the unfiltered template cache (including in allServers).
  const templateCounts = new Map<string, number>();
  if (options?.includeResourceTemplateCount) {
    const policy = await getContentPolicy('');
    const { filteredServerInfos } = await getFilteredServerInfosForGroup(undefined);
    const visible = new Set(filteredServerInfos.map((info) => info.name));
    const configs = new Map(allServers.map((server) => [server.name, server]));
    await Promise.all(
      presentedInfos.map(async ({ name, status, resourceTemplates, client }) => {
        const config = configs.get(name);
        if (
          !config ||
          config.enabled === false ||
          status !== 'connected' ||
          !resourceTemplates ||
          !visible.has(name) ||
          (client && isHubSelfConnection(client)) ||
          !(await policy.authorize('resource.discover', { serverName: name }, true))
        ) {
          return;
        }
        const templates = await filterVisibleResourceTemplates(
          name,
          resourceTemplates,
          config.resources,
          policy,
        );
        templateCounts.set(name, templates.length);
      }),
    );
  }
  const infos = presentedInfos
    .filter((info) => requestedServerNames.has(info.name)) // Only include requested servers
    .map(
      ({
        name,
        version,
        serverInfoName,
        routeStatus,
        client,
        packageVersion,
        latestVersion,
        updateAvailable,
        instructions,
        owner,
        visibility,
        status,
        tools,
        prompts,
        resources,
        createTime,
        capabilityCache,
        awaitingValues,
        capabilitySummary,
        upstreamSkills: upstreamSkillCatalog,
        upstreamEvents: upstreamEventCatalog,
        error,
        recovery,
        oauth,
        config: runtimeConfig,
      }) => {
        const serverConfig = allServers.find((server) => server.name === name);
        const enabled = serverConfig ? serverConfig.enabled !== false : true;
        const hasHiddenValues = serverConfig && hasHiddenServerValues(serverConfig);
        const resolvedType = inferServerType(serverConfig);
        const oauthConnected = Boolean(
          serverConfig?.oauth?.accessToken || serverConfig?.oauth?.refreshToken,
        );
        // Authorization knowledge for the dashboard (#1801): runtime evidence
        // from tool calls wins; a shared-OAuth server without runtime evidence
        // yet reports 'unknown' so the UI can say "authorization not verified"
        // instead of implying safety. This matters most for a server connected
        // anonymously with no stored credentials — the exact case where a
        // protected tool call will need authorization (#1801). Servers with no
        // sign of OAuth still report nothing, and so do servers with shared
        // OAuth disabled: the authorization endpoint answers 409 for them, so
        // exposing a badge that invites a click would desync the card from
        // the endpoint (#1801).
        const sharedOAuthConfigured =
          Boolean(serverConfig?.oauth) &&
          serverConfig?.oauth?.enabled !== false &&
          serverConfig?.oauth?.identityMode !== 'personal';
        const authorizationState = sharedOAuthConfigured
          ? (oauth?.authorizationState ?? 'unknown')
          : undefined;

        // Add enabled status and custom description to each tool.
        // toggleTool stores under whatever key the caller passed (prefixed,
        // as the dashboard sends, or bare, as a direct API call may) with no
        // normalization — check both so the dashboard reflects a disable set
        // either way instead of always showing enabled:true for one of them.
        const runtimeNames = tools.map((tool) => tool.name);
        const toolsWithEnabled = tools.map((tool) =>
          buildToolWithDescriptionMetadata(
            tool,
            findToolConfig(serverConfig?.tools, name, tool.name, runtimeNames),
          ),
        );

        const promptRuntimeNames = prompts.map((prompt) => prompt.name);
        const promptsWithEnabled = prompts.map((prompt) => {
          const promptConfig = findToolConfig(
            serverConfig?.prompts,
            name,
            prompt.name,
            promptRuntimeNames,
          );
          return {
            ...prompt,
            description: resolveDescriptionOverride(prompt.description, promptConfig),
            enabled: promptConfig?.enabled !== false, // Default to true if not explicitly disabled
          };
        });

        const resourcesWithEnabled = resources.map((resource) => {
          const resourceConfig = serverConfig?.resources?.[resource.uri];
          return {
            ...resource,
            description: resolveDescriptionOverride(resource.description, resourceConfig),
            enabled: resourceConfig?.enabled !== false,
          };
        });

        // Catalogs are cached unfiltered at connect time; apply the current
        // resource settings here so manifest toggles show without a reconnect.
        const visibleSkillCatalog = upstreamSkillCatalog?.filter(
          (skill) => serverConfig?.resources?.[skill.uri]?.enabled !== false,
        );

        return {
          name,
          version,
          recovery: enabled ? recovery : undefined,
          protocolVersion:
            enabled &&
            status === 'connected' &&
            resolvedType !== 'openapi' &&
            resolvedType !== 'graphql' &&
            resolvedType !== 'route'
              ? client?.getNegotiatedProtocolVersion?.()
              : undefined,
          ...(serverInfoName ? { serverInfoName } : {}),
          ...(routeStatus ? { routeStatus } : {}),
          instructions,
          owner,
          visibility,
          status,
          // The note about missing values names variables but contains no values.
          error:
            error && hasHiddenValues && !awaitingValues ? 'Server connection failed' : error,
          tools: toolsWithEnabled,
          ...(capabilityCache ? { capabilityCache } : {}),
          ...(enabled && status === 'connected' && capabilitySummary ? { capabilitySummary } : {}),
          ...(enabled && status === 'connected' && visibleSkillCatalog?.length
            ? { upstreamSkills: visibleSkillCatalog }
            : {}),
          ...(enabled && status === 'connected' && upstreamEventCatalog?.length
            ? { upstreamEvents: upstreamEventCatalog }
            : {}),
          prompts: promptsWithEnabled,
          resources: resourcesWithEnabled,
          ...(templateCounts.has(name) ? { resourceTemplateCount: templateCounts.get(name) } : {}),
          createTime,
          enabled,
          ...(isRequestScopedTarget(runtimeConfig) || isRequestScopedTarget(serverConfig)
            ? { requestScoped: true }
            : {}),
          // Resolved npx/uvx package version + registry update hint (#1166).
          // Runtime state, kept at the top level like `version` so it can never
          // be round-tripped into a persisted ServerConfig.
          ...(packageVersion ? { packageVersion } : {}),
          ...(latestVersion ? { latestVersion } : {}),
          ...(updateAvailable !== undefined ? { updateAvailable } : {}),
          oauth:
            oauth || oauthConnected || authorizationState
              ? {
                  ...(oauth
                    ? {
                        ...(oauth.identityMode ? { identityMode: oauth.identityMode } : {}),
                        ...(oauth.connected ? { connected: true } : {}),
                        authorizationUrl: oauth.authorizationUrl,
                        state: oauth.state,
                        ...(oauth.clientIdConfigured ? { clientIdConfigured: true } : {}),
                        // Don't expose codeVerifier to frontend for security
                      }
                    : {}),
                  ...(oauthConnected ? { connected: true } : {}),
                  ...(authorizationState ? { authorizationState } : {}),
                }
              : undefined,
          config:
            resolvedType ||
            serverConfig?.description ||
            serverConfig?.tags?.length ||
            serverConfig?.repositoryUrl ||
            serverConfig?.documentationUrl ||
            serverConfig?.command ||
            serverConfig?.staging ||
            serverConfig?.route
              ? {
                  ...(serverConfig?.id ? { id: serverConfig.id } : {}),
                  ...(resolvedType ? { type: resolvedType } : {}),
                  ...(hasPersonalAuthentication(serverConfig)
                    ? { credentialTemplate: validateCredentialTemplate(serverConfig!) }
                    : {}),
                  ...(hasPersonalOAuth(serverConfig)
                    ? { oauth: { identityMode: 'personal' as const } }
                    : {}),
                  ...(serverConfig?.description ? { description: serverConfig.description } : {}),
                  ...(serverConfig?.tags?.length ? { tags: [...serverConfig.tags] } : {}),
                  ...(serverConfig?.repositoryUrl
                    ? { repositoryUrl: serverConfig.repositoryUrl }
                    : {}),
                  ...(serverConfig?.documentationUrl
                    ? { documentationUrl: serverConfig.documentationUrl }
                    : {}),
                  // Expose command so the frontend can determine if reinstall is
                  // supported (npx/uvx only). This is not a secret — it's the
                  // runner binary name (e.g. "npx", "uvx").
                  ...(serverConfig?.command ? { command: serverConfig.command } : {}),
                  ...(serverConfig?.staging ? { staging: { ...serverConfig.staging } } : {}),
                  ...(serverConfig?.route
                    ? {
                        route: {
                          ...serverConfig.route,
                          members: { ...serverConfig.route.members },
                        },
                      }
                    : {}),
                }
              : undefined,
        };
      },
    );
  // Sorting is now handled at DAO layer for consistent pagination results
  return infos;
};

// Get server by name
export const getServerByName = (name: string): ServerInfo | undefined => {
  return serverInfos.find((serverInfo) => serverInfo.name === name);
};

// Get server by OAuth state parameter
export const getServerByOAuthState = (state: string): ServerInfo | undefined => {
  return serverInfos.find((serverInfo) => serverInfo.oauth?.state === state);
};

// Get server by the persisted pending-authorization state (restart recovery).
// This is an exact match against a stored, server-generated state — never a
// lookup derived from attacker-controlled input (see GHSA-vc28-27px-x492).
export const getServerByPendingOAuthState = (state: string): ServerInfo | undefined => {
  return serverInfos.find(
    (serverInfo) => serverInfo.config?.oauth?.pendingAuthorization?.state === state,
  );
};

/**
 * Reconnect a server after OAuth authorization or configuration change
 * This will close the existing connection and reinitialize the server
 */
export const reconnectServer = (serverName: string, stdioRecovery?: StdioRecovery): Promise<void> =>
  withServerLogContext(serverName, () => reconnectServerInContext(serverName, stdioRecovery));

const reconnectServerInContext = async (
  serverName: string,
  stdioRecovery?: StdioRecovery,
): Promise<void> => {
  logger.log(`Reconnecting server: ${serverName}`);
  if (!stdioRecovery) principalRuntimes.invalidate({ serverName });

  if (!getServerByName(serverName)) {
    throw new Error(`Server not found: ${serverName}`);
  }

  const serverConfig = await getServerDao().findById(serverName);
  // Disabling, retiring or manually reloading a server can invalidate a timer
  // while the configuration lookup is in flight.
  if (stdioRecovery) {
    if (!stillOwnsStdioRecovery(stdioRecovery) || !canRecoverStdio(serverConfig)) return;
    await initializeClientsFromSettings(false, serverName, {
      declarations: [{ ...serverConfig, name: serverName }],
      stdioRecovery,
    });
    return;
  }
  // The configuration lookup can overlap an automatic recovery. Retire the
  // runtime that actually owns the child now, not the one seen before the await.
  const serverInfo = getServerByName(serverName);
  if (!serverInfo) return;
  if (serverInfo.enabled === false || serverConfig?.enabled === false) {
    logger.log(`Skipping reconnect for disabled server: ${serverName}`);
    return;
  }

  if (isStdioServer(serverInfo.config ?? serverConfig ?? undefined)) {
    const recovery = serverInfo.recovery;
    closeServerRuntime(serverInfo);
    // Keep the backoff history for the replacement, but invalidate callbacks
    // still owned by the previous recovery attempt.
    if (recovery) serverInfo.recovery = { ...recovery, nextAttemptAt: undefined };
  } else {
    if (serverInfo.client) {
      serverInfo.client.onclose = undefined;
      try {
        serverInfo.client.close();
      } catch (error) {
        logger.warn('Error closing client for server', { serverName, error });
      }
    }

    if (serverInfo.transport) {
      try {
        serverInfo.transport.close();
      } catch (error) {
        logger.warn('Error closing transport for server', { serverName, error });
      }
    }

    if (serverInfo.keepAliveIntervalId) {
      clearInterval(serverInfo.keepAliveIntervalId);
      serverInfo.keepAliveIntervalId = undefined;
    }
  }

  // The closed handles must not survive the reconnect: `status: 'connected'`
  // with a closed client makes an on-demand server look ready and sends the
  // next call to a dead transport. Bumping the generation also fences off a
  // cold start that was already in flight: it must not publish the old config,
  // client or status after this point.
  serverInfo.client = undefined;
  serverInfo.transport = undefined;
  serverInfo.status = 'disconnected';
  serverInfo.runtimeGeneration = (serverInfo.runtimeGeneration ?? 0) + 1;
  serverInfo.spawningPromise = undefined;

  // Reinitialize the server
  await initializeClientsFromSettings(false, serverName);

  logger.log(`Scheduled connection initialization for server: ${serverName}`);
};

/**
 * Resolve the installed package version for an npx/uvx stdio server and record
 * it on the live ServerInfo, so the dashboard can answer "what version is
 * actually running" (see #1166). Also checks the configured registry for a
 * newer version and marks updateAvailable. Fire-and-forget: best-effort
 * display data — a resolution failure must never break or delay a connection.
 *
 * On any failure the runtime fields are cleared so the UI never shows a stale
 * version or a stale "update available" hint from an earlier, healthier check.
 */
const applyResolvedPackageVersion = (
  info: ServerInfo,
  config: { command?: string; args?: string[] } | undefined,
): void => {
  const command = config?.command;
  if (!command || !supportsCacheRefresh(command)) return;
  void (async () => {
    try {
      const args = config.args ?? [];
      const version = await resolveRunnerPackageVersion(command, args);
      if (!version) {
        info.packageVersion = undefined;
        info.latestVersion = undefined;
        info.updateAvailable = undefined;
        return;
      }
      info.packageVersion = version;

      const systemConfig = await getSystemConfigDao().get();
      const update = await checkPackageUpdate(command, args, version, {
        npmRegistry: systemConfig?.install?.npmRegistry,
        pythonIndexUrl: systemConfig?.install?.pythonIndexUrl,
      });
      if (update?.latestVersion) {
        info.latestVersion = update.latestVersion;
        info.updateAvailable = update.updateAvailable;
      } else {
        // Registry unreachable or no metadata: hide the hint rather than keep
        // a stale "update available" from a previous successful check.
        info.latestVersion = undefined;
        info.updateAvailable = undefined;
      }
    } catch (error) {
      logger.warn(`Failed to resolve package update for ${info.name}`, { error });
      info.latestVersion = undefined;
      info.updateAvailable = undefined;
    }
  })();
};

// Periodically refresh the "update available" flag for npx/uvx servers (#1166).
// Each check respects the TTL cache inside checkPackageUpdate, so this only
// re-queries packages whose last registry lookup has gone stale. The timer is
// unref'd so it never keeps the process alive by itself.
//
// Note: personal-runtime servers (credential-template bindings) are not part of
// `serverInfos` and are therefore not swept here — their flags refresh when a
// new per-user connection is created in createPrincipalRuntime instead.
const PACKAGE_UPDATE_SWEEP_MS = 6 * 60 * 60 * 1000;
const packageUpdateSweepTimer = setInterval(() => {
  for (const info of serverInfos) {
    if (!info.config?.command) continue;
    applyResolvedPackageVersion(info, info.config);
  }
}, PACKAGE_UPDATE_SWEEP_MS);
packageUpdateSweepTimer.unref?.();

/** Stop the periodic package-update sweep (called on shutdown). */
export const stopPackageUpdateSweep = (): void => {
  clearInterval(packageUpdateSweepTimer);
};

// Reinstall server: clear package cache and reconnect.
// For npx: deletes ~/.npm/_npx before reconnect (--ignore-existing removed in npm 7+).
// For uvx: schedules --refresh flag injection on next spawn via pendingReinstalls Set.
export const reinstallServer = async (serverName: string): Promise<void> => {
  logger.log(`Reinstalling server: ${serverName}`);

  const serverInfo = getServerByName(serverName);
  if (!serverInfo) {
    throw new Error(`Server not found: ${serverName}`);
  }

  const serverConfig = await getServerDao().findById(serverName);
  if (!serverConfig) {
    throw new Error(`Server configuration not found: ${serverName}`);
  }

  if (serverConfig.enabled === false) {
    throw new Error(`Cannot reinstall a disabled server: ${serverName}`);
  }

  const command = serverConfig.command;
  if (!command || !supportsCacheRefresh(command)) {
    throw new Error(
      `Server "${serverName}" does not support cache refresh (command: ${command || 'none'}). Only npx and uvx servers are supported.`,
    );
  }

  // Mark server as pending reinstall (consumed by createTransportFromConfig for uvx)
  pendingReinstalls.add(serverName);

  try {
    // For npx, clear cache directory synchronously before reconnect.
    // For uvx, this is a no-op — refresh is handled via --refresh flag injection.
    // Pass the server's own arguments so the npx clear can be scoped to this
    // server's package instead of discarding every npx server's install.
    await clearRunnerCache(command, serverConfig.args || []);

    // Close and reconnect (will pick up pendingReinstalls flag for uvx)
    await reconnectServer(serverName);

    logger.log(`Successfully initiated reinstall for server: ${serverName}`);
  } catch (error) {
    // Clean up pendingReinstalls on failure to avoid stale entries
    pendingReinstalls.delete(serverName);
    throw error;
  }
};

// Filter tools by server configuration
const filterToolsByConfig = async (
  serverName: string,
  tools: Tool[],
  preloadedServerConfig?: { tools?: Record<string, ToolConfig> } | null,
  completeCatalog = false,
): Promise<Tool[]> => {
  const serverConfig =
    preloadedServerConfig !== undefined
      ? preloadedServerConfig
      : await getServerDao().findById(serverName);
  if (!serverConfig || !serverConfig.tools) {
    // If no tool configuration exists, all tools are enabled by default
    return tools;
  }

  // Prefer the complete request-scoped (personal credential) or global server inventory;
  // only fall back to `tools` when the caller explicitly passes a complete catalog.
  const serverTools = getRequestServers(serverInfos).find((info) => info.name === serverName)?.tools;
  const runtimeNames =
    serverTools && serverTools.length > 0
      ? serverTools.map((tool) => tool.name)
      : completeCatalog
        ? tools.map((tool) => tool.name)
        : [];
  return tools.filter((tool) => {
    // A disable may be stored under the runtime or the bare name — same key rule
    // as findToolOnServer's execution-time gate (findToolConfig).
    const toolConfig = findToolConfig(serverConfig.tools, serverName, tool.name, runtimeNames);
    // If tool is not in config, it's enabled by default
    return toolConfig?.enabled !== false;
  });
};

/**
 * Best-effort internal classification of why a qualified tool/prompt name was
 * unavailable, for logs/activity only. The externally visible message must not
 * vary with this result.
 */
const classifyUnavailableReason = (qualifiedName: string): string => {
  // Qualified names are `<server><separator><name>`; a bare name has no prefix.
  const serverName = qualifiedName.split(getNameSeparator())[0];
  const server = getServerByName(serverName);
  if (!server) {
    return 'server-or-name-not-found';
  }
  if (server.enabled === false) {
    return 'server-disabled';
  }
  // Server exists and is enabled: distinguish a caller-hidden server, a
  // disconnected upstream, and a tool/prompt that is missing (or group-filtered)
  // on a connected visible server.
  const visible = getVisibleServerByName(serverName);
  if (!visible) {
    return 'server-hidden-from-caller';
  }
  if (visible.status !== 'connected') {
    return 'server-disconnected';
  }
  return 'tool-or-prompt-not-found';
};

// Add new server
export const addServer = async (
  name: string,
  config: ServerConfig,
): Promise<{ success: boolean; message?: string }> => {
  validateMaxBufferSize(config.options?.maxBufferSize);
  validateCredentialTemplate(config);
  if (await findRouteGroup(name)) {
    return { success: false, message: 'Server name conflicts with a group route' };
  }
  const server: ServerConfigWithName = { ...config, name };
  const result = await getServerDao().create(server);
  if (result) {
    return { success: true, message: 'Server added successfully' };
  } else {
    return { success: false, message: 'Failed to add server' };
  }
};

/**
 * Connect servers that were just imported. Those that still need values stay
 * disconnected instead of being started with empty credentials; editing them,
 * or a restart, connects them.
 */
export const startImportedServers = async (
  imported: ReadonlyArray<{ name: string; missingEnvVars?: string[] }>,
): Promise<void> => {
  const configs = new Map((await getServerDao().findAll()).map((conf) => [conf.name, conf]));
  const ready: string[] = [];
  for (const { name, missingEnvVars } of imported) {
    const conf = configs.get(name);
    if (!conf) continue;
    // Servers with request credentials are never connected here anyway.
    if (!missingEnvVars?.length || requiresRequestCredentials(conf)) {
      ready.push(name);
    } else if (!serverInfos.some((info) => info.name === name)) {
      serverInfos = [
        ...serverInfos,
        {
          name,
          owner: conf.owner,
          visibility: conf.visibility,
          sharedWithUserGroups: conf.sharedWithUserGroups,
          sharedWithUsers: conf.sharedWithUsers,
          status: 'disconnected',
          error: `Not connected: no value for ${missingEnvVars.join(', ')}`,
          tools: [],
          prompts: [],
          resources: [],
          createTime: Date.now(),
          enabled: true,
          awaitingValues: true,
        },
      ];
    }
  }
  // One pass connects every server that has no runtime entry yet, so it covers all
  // of `ready`, and leaves alone the entries added above.
  if (ready.length > 0) await notifyToolChanged(ready[0]);
};

// Remove server
export const removeServer = async (
  name: string,
): Promise<{ success: boolean; message?: string }> => {
  const result = await getServerDao().delete(name);
  if (!result) {
    return { success: false, message: 'Failed to remove server' };
  }

  await deleteCredentialBindings({ serverName: name });

  await runAfterTransactionCommit(async () => {
    // Close the client and terminate the underlying child process tree BEFORE
    // dropping the serverInfos reference. Without this, a stdio child launched
    // via npx / npm exec outlives the request and becomes an unkillable orphan
    // that leaks memory until the container is restarted.
    closeServer(name, { permanent: true });

    try {
      await enqueueServerCleanup(name);
    } catch (error) {
      logger.warn('Failed to remove embeddings for server', { serverName: name, error });
    }

    serverInfos = serverInfos.filter((serverInfo) => serverInfo.name !== name);
    retainPublishedServerLogs();
  });
  return { success: true, message: 'Server removed successfully' };
};

// Add or update server (supports overriding existing servers for MCPB)
export const addOrUpdateServer = async (
  name: string,
  config: ServerConfig,
  allowOverride: boolean = false,
): Promise<{ success: boolean; message?: string }> => {
  try {
    validateMaxBufferSize(config.options?.maxBufferSize);
    validateCredentialTemplate(config);
    const exists = await getServerDao().exists(name);
    if (exists && !allowOverride) {
      return { success: false, message: 'Server name already exists' };
    }

    if (exists) {
      if (!(await getServerDao().update(name, config))) {
        return { success: false, message: 'Server no longer exists' };
      }
    } else {
      const result = await addServer(name, config);
      if (!result.success) return result;
    }

    // Defer closing old connections and pruning serverInfos until DB commit
    // so an audit or transaction rollback never leaves runtime disconnected.
    if (exists) {
      await runAfterTransactionCommit(() => {
        closeServer(name);
        serverInfos = serverInfos.filter((serverInfo) => serverInfo.name !== name);
      });
    }

    const action = exists ? 'updated' : 'added';
    return { success: true, message: `Server ${action} successfully` };
  } catch (error) {
    logger.error('Failed to add/update server', { serverName: name, error });
    return { success: false, message: 'Failed to add/update server' };
  }
};

// Check for authentication error in tool call result
function checkAuthError(result: any) {
  if (Array.isArray(result.content) && result.content.length > 0) {
    const text = result.content[0]?.text;
    if (typeof text === 'string') {
      let errorContent;
      try {
        errorContent = JSON.parse(text);
      } catch (e) {
        // Ignore JSON parse errors and continue
        return;
      }
      // JSON.parse can yield null or a primitive (e.g. text "null", "42",
      // "true") — only an object payload can carry an auth error code, so guard
      // the property access to avoid crashing on non-object results.
      if (errorContent && typeof errorContent === 'object' && errorContent.code === 401) {
        throw new ToolResultAuthError('Error POSTing to endpoint (HTTP 401 Unauthorized)');
      }
    }
  }
}

// Close server client and transport (keeps the entry in serverInfos; the next
// initializeClientsFromSettings rebuild drops it if it is no longer configured).
export function closeServer(name: string, options?: { permanent?: boolean }) {
  void resourceSubscriptions.handleServerClosed(name, { permanent: options?.permanent === true });
  principalRuntimes.invalidate({ serverName: name });
  const serverInfo = serverInfos.find((serverInfo) => serverInfo.name === name);
  if (serverInfo) {
    serverInfo.runtimeGeneration = (serverInfo.runtimeGeneration ?? 0) + 1;
    closeServerRuntime(serverInfo);
  }
  for (const clients of sessionIsolatedClients.values()) {
    const isolated = clients.get(name);
    if (isolated) {
      clients.delete(name);
      closeIsolatedClient(name, isolated.client, isolated.transport);
    }
  }
  for (const connections of stdioConnections.values()) {
    for (const [grant, cancel] of connections) {
      if (grant.name === name) cancel();
    }
  }
}

function disconnectStdioRuntime(info: ServerInfo): void {
  closeServer(info.name, { permanent: true });
  info.status = 'disconnected';
  info.error = STDIO_PERMISSION_REVOKED;
}

// Disconnect all running stdio servers owned by an account losing permission.
export function disconnectStdioServersForUser(username: string): void {
  let disconnectedAny = false;
  for (const serverInfo of serverInfos) {
    if (runsOwnedStdio(serverInfo.config) && serverInfo.config.owner === username) {
      disconnectStdioRuntime(serverInfo);
      disconnectedAny = true;
    }
  }
  for (const cancel of stdioConnections.get(username)?.values() ?? []) cancel();
  if (disconnectedAny) {
    broadcastToolListChanged();
    broadcastResourceListChanged();
    broadcastPromptListChanged();
  }
}

userAccessEvents.on('stdioRevoked', disconnectStdioServersForUser);

const { beginOnDemandToolCall, ensureServerReady, shutdownOnDemandServer } =
  createOnDemandLifecycle({
    createTransportFromConfig: (...args) => createTransportFromConfig(...args),
    createUpstreamMcpClient,
    connectClientWithDiagnostics: (...args) => connectClientWithDiagnostics(...args),
    applyResolvedPackageVersion,
    isHubSelfConnection,
    setupServerKeepAlive,
    updateServerToolsCache: (...args) => updateServerToolsCache(...args),
    updateServerPromptsCache,
    updateServerResourcesCache,
    refreshServerResourceTemplatesCache,
    broadcastToolListChanged: (...args) => broadcastToolListChanged(...args),
    summarizeUpstreamCapabilities,
    refreshUpstreamCapabilityCatalogs,
    onServerConnected: (info) => {
      void resourceSubscriptions.handleServerConnected(info);
    },
  });

/**
 * Connects each on-demand stdio server once to populate its tool cache, then
 * shuts the child back down (keeping the cache). Run after startup init so the
 * tools are advertised immediately and a later `tools/call` can wake the server.
 *
 * Returns a promise so a targeted reload/edit can await it (via
 * initializeClientsFromSettings) and surface the populated tool cache before
 * the HTTP response - otherwise the dashboard refresh that follows the edit
 * sees an empty list until the next poll. At full startup the caller still
 * ignores the promise (fire-and-forget) so a slow or broken on-demand server
 * does not block init. Each server is isolated so one failure does not affect
 * the others. See #1029 / #1032.
 */
const primeOnDemandServers = (gate?: ConnectGate): Promise<void> => {
  const targets = serverInfos.filter(
    (si) =>
      si.config?.startOnDemand === true &&
      !hasPersonalAuthentication(si.config) &&
      isStdioServer(si.config) &&
      si.tools.length === 0 &&
      si.capabilityCache?.state !== 'fresh' &&
      si.enabled !== false,
  );
  if (targets.length === 0) return Promise.resolve();

  logger.log(`Priming ${targets.length} on-demand server(s) for tool discovery…`);
  // Priming happens right after init, so it competes for the same machine.
  // Share the pass's concurrency limit rather than waking every sleeping server
  // at once and undoing the pacing above.
  const run = gate ? gate.run : <T>(start: () => Promise<T>) => start();
  return Promise.allSettled(
    targets.map(async (si) => {
      try {
        await run(
          () => ensureServerReady(si),
          // A reload may replace this runtime or finish its discovery while it
          // waits for a slot. Neither needs another child from the old queue.
          () =>
            serverInfos.includes(si) &&
            si.enabled !== false &&
            si.tools.length === 0 &&
            si.capabilityCache?.state !== 'fresh',
        );
        // Sleep the child unless a tool call is using it; keep the cached tool list.
        shutdownOnDemandServer(si);
        logger.log('On-demand server tool cache primed');
      } catch (error) {
        if (error instanceof QueuedConnectCancelledError) {
          logger.log('Cancelled queued on-demand discovery', { serverName: si.name });
          return;
        }
        logger.warn('Failed to prime on-demand server', {
          error: summarizeErrorForLogging(error),
        });
      }
    }),
  ).then(() => undefined);
};

export const resetServerOAuthConnection = (name: string): boolean => {
  const serverInfo = serverInfos.find((serverInfo) => serverInfo.name === name);
  if (!serverInfo) {
    return false;
  }

  closeServerRuntime(serverInfo);
  serverInfo.status = 'oauth_required';
  serverInfo.error = null;
  serverInfo.tools = [];
  serverInfo.prompts = [];
  serverInfo.resources = [];
  serverInfo.resourceTemplates = undefined;
  serverInfo.oauth = undefined;

  broadcastToolListChanged();
  broadcastPromptListChanged();
  broadcastResourceListChanged();

  return true;
};

// Toggle server enabled status
export const toggleServerStatus = async (
  name: string,
  enabled: boolean,
): Promise<{ success: boolean; message?: string }> => {
  const applyRuntimeToggle = async (targetEnabled: boolean): Promise<void> => {
    // If disabling, disconnect the server and remove from active servers
    if (!targetEnabled) {
      closeServer(name, { permanent: true });

      // Update the server info to show as disconnected and disabled
      const index = serverInfos.findIndex((s) => s.name === name);
      if (index !== -1) {
        serverInfos[index] = {
          ...serverInfos[index],
          status: 'disconnected',
          enabled: false,
        };
      }

      // Remove tool embeddings when server is disabled (for smart routing consistency)
      try {
        await enqueueServerCleanup(name);
        logger.log(`Removed tool embeddings for disabled server: ${name}`);
      } catch (embeddingError) {
        logger.warn('Failed to remove embeddings for server', {
          serverName: name,
          error: summarizeErrorForLogging(embeddingError),
        });
      }
    } else {
      // If enabling, reconnect the server to restore connection and sync tool embeddings
      try {
        await initializeClientsFromSettings(false, name);
        logger.log(`Re-enabled server ${name} and triggered tool embedding sync`);
      } catch (reconnectError) {
        logger.warn('Failed to reconnect server during enable', {
          serverName: name,
          error: summarizeErrorForLogging(reconnectError),
        });
      }
    }
  };

  // In an active DB transaction, avoid acquiring the per-server lock while holding
  // a PG connection, and re-read committed state under the lock after commit so
  // overlapping enable/disable toggles stay serialized without lock-order deadlocks.
  if (isInDatabaseTransaction()) {
    try {
      const updated = await getServerDao().setEnabled(name, enabled);
      if (updated === false) {
        return { success: false, message: 'Server not found' };
      }

      await runAfterTransactionCommit(() =>
        withKeyedLock(`server-status:${name}`, async () => {
          const latest = await getServerDao().findById(name);
          const effectiveEnabled = latest ? latest.enabled !== false : false;
          await applyRuntimeToggle(effectiveEnabled);
        }),
      );

      return { success: true, message: `Server ${enabled ? 'enabled' : 'disabled'} successfully` };
    } catch (error) {
      logger.error('Failed to toggle server status', { serverName: name, error });
      return { success: false, message: 'Failed to toggle server status' };
    }
  }

  return withKeyedLock(`server-status:${name}`, async () => {
    try {
      const updated = await getServerDao().setEnabled(name, enabled);
      if (updated === false) {
        return { success: false, message: 'Server not found' };
      }

      await applyRuntimeToggle(enabled);

      return { success: true, message: `Server ${enabled ? 'enabled' : 'disabled'} successfully` };
    } catch (error) {
      logger.error('Failed to toggle server status', { serverName: name, error });
      return { success: false, message: 'Failed to toggle server status' };
    }
  });
};

const getMcpAppsRouteContext = async (
  sessionId: string,
  group: string | undefined,
): Promise<McpAppsRouteContext> => {
  // Stateless (2026-07-28) requests have no session; capabilities arrive per request.
  const requestContext = RequestContextService.getInstance().getRequestContext();
  const clientCapabilities = requestContext?.stateless
    ? requestContext.clientCapabilities
    : sessionId
      ? servers[sessionId]?.getClientCapabilities()
      : undefined;
  if (!hasMcpAppsCapability(clientCapabilities as any)) {
    return { enabled: false };
  }

  if (isSmartRoutingGroup(group)) {
    // Only pinned tools are listed under their own descriptor, so only the servers
    // that pin something can own a widget here. Always the multi-server shape:
    // names stay qualified and calls resolve through the group, so a pin never
    // widens what the group allows.
    const pinned = await resolvePinnedSmartRoutingServers(group);
    // An idle on-demand server still advertises its cached tools, so it keeps its
    // widget link: dropping it here would hand the host a descriptor without one
    // that the next call, which wakes the server, can no longer correct.
    const eligible = (pinned?.pinnedServerInfos ?? []).filter(canServeToolRequests);
    return eligible.length > 0 ? { enabled: true, serverInfos: eligible } : { enabled: false };
  }

  const { filteredServerInfos, serverConfigsByName } = await getFilteredServerInfosForGroup(group);
  const eligibleServerInfos = filteredServerInfos.filter(
    (serverInfo) =>
      canServeToolRequests(serverInfo) &&
      (!!serverInfo.client || serverInfo.config?.startOnDemand === true),
  );

  if (eligibleServerInfos.length === 0) {
    return { enabled: false };
  }

  // Connection availability must not turn an aggregate route into a raw-name
  // route: OpenAPI uses openApiClient, and tool calls acquire only the target
  // personal runtime. Match resolveToolInGroup's configured-route ambiguity check.
  if (
    eligibleServerInfos.length === 1 &&
    filteredServerInfos.length === 1 &&
    serverConfigsByName.size <= 1
  ) {
    return {
      enabled: true,
      serverInfo: eligibleServerInfos[0],
    };
  }

  return {
    enabled: true,
    serverInfos: eligibleServerInfos,
  };
};

// ---------------------------------------------------------------------------
// Hub file staging (#1056)
//
// Virtual `mcphub_file_*` tools are dispatched before the policy/principal
// wrappers, and a staging-enabled stdio call is rewritten at exactly one seam:
// argument rewrite, output lease acquisition, and finalization all happen here.
// ---------------------------------------------------------------------------

interface StagingToolTarget {
  exposedName: string;
  inputParams: string[];
  outputParams: string[];
}

interface StagingTarget {
  serverName: string;
  exposedServerName: string;
  serverId: string;
  shared: boolean;
  tools: StagingToolTarget[];
}

const stagingAskUsername = (_extra: unknown): string | undefined => {
  const requestContext = RequestContextService.getInstance();
  // System/bearer-key callers have no per-user identity to own staged files.
  if (requestContext.getKeyKindContext() === 'system') return undefined;
  const current = UserContextService.getInstance().getCurrentUser() as
    | (IUser & { credentialEligible?: boolean })
    | null;
  if (current?.credentialEligible === false) return undefined;
  return requestContext.getUsernameContext() || current?.username || undefined;
};

/**
 * Servers that can be staged on this route. A target needs an enabled tool
 * with fileStaging, a trusted server config, and (once connected) the pinned
 * upstream version.
 */
const resolveStagingTargets = async (group: string | undefined): Promise<StagingTarget[]> => {
  const settings = await getFileStagingSettings();
  if (!settings.enabled || !isStagingRuntimeSupported()) return [];
  const lookupGroup = getGroupLookupName(group);
  const { filteredServerInfos, serverConfigsByName } =
    await getFilteredServerInfosForGroup(lookupGroup);
  const useRawNames = lookupGroup && !isSmartRoutingGroup(group) && serverConfigsByName.size === 0;
  const separator = getNameSeparator();
  const targets: StagingTarget[] = [];

  for (const serverInfo of filteredServerInfos) {
    // Cheap pre-check: most routes have no staging server and must not pay a
    // config read per server on every tools/list.
    if (!serverInfo.config?.staging && !hasStagedTools(serverInfo.config ?? {})) continue;
    const config = (await getServerDao().findById(serverInfo.name)) ?? serverInfo.config;
    if (!config || !hasStagedTools(config)) continue;
    const validation = validateSshServerConfig(config);
    if (!validation.ok) {
      logger.warn(`[staging] ${serverInfo.name} is not a staging target: ${validation.reason}`);
      continue;
    }
    if (isLegacyServerId(config.id, serverInfo.name)) {
      logger.warn(
        `[staging] ${serverInfo.name} still uses a name-derived id; save the server once to assign a stable UUID before enabling staging`,
      );
      continue;
    }
    // A credential-template server never connects globally, so its
    // `ServerInfo.version` is undefined until a per-user runtime exists. The
    // config already pins the exact package, and the actual staged call is
    // checked again against the connected runtime in dispatchStagedToolCall;
    // rejecting here would make shared staging unusable before the first call.
    // `hasCredentialTemplate` intentionally also covers private per-user
    // credential servers: they have the same missing global runtime.
    // Other servers keep the original fail-closed behavior until they report.
    if (serverInfo.version === undefined) {
      if (!hasCredentialTemplate(config)) {
        logger.warn(
          `[staging] ${serverInfo.name} has not reported a version yet; only credential-template servers resolve before their runtime connects`,
        );
        continue;
      }
      logger.debug(
        `[staging] ${serverInfo.name} has no version before its per-user runtime; deferring the pinned-version check to the staged call`,
      );
    } else if (!serverVersionMatchesPinnedProfile(serverInfo.version)) {
      logger.warn(
        `[staging] ${serverInfo.name} reports version ${serverInfo.version}; expected the pinned staging profile`,
      );
      continue;
    }
    let catalog = serverInfo.tools;
    if (catalog.length === 0 && (config.startOnDemand || hasCredentialTemplate(config))) {
      // Group selection and name projection both expect qualified tool names.
      const prefix = `${serverInfo.name}${separator}`;
      const names = new Set(
        Object.keys(config.tools ?? {}).map((name) =>
          name.startsWith(prefix) ? name : `${prefix}${name}`,
        ),
      );
      catalog = [...names].map((name) => ({ name, description: '', inputSchema: {} }));
    }

    const runtimeNames = catalog.map((tool) => tool.name);
    const groupConfig = serverConfigsByName.get(serverInfo.name);
    const visibleTools = await filterToolsByGroup(
      lookupGroup,
      serverInfo.name,
      catalog,
      groupConfig,
    );
    const staged: StagingToolTarget[] = [];
    for (const tool of visibleTools) {
      const toolConfig = findToolConfig(config.tools, serverInfo.name, tool.name, runtimeNames);
      if (toolConfig?.enabled === false || !toolConfig?.fileStaging?.enabled) continue;
      const declared = [
        ...(toolConfig.fileStaging.inputParams ?? []),
        ...(toolConfig.fileStaging.outputParams ?? []),
      ];
      if (findInvalidStagedParamInSchema(tool.inputSchema, declared)) continue;
      // Required parameters stay visible via applyHiddenParams, so keep their staging hints too.
      const hidden = new Set(getEffectiveHiddenParams(tool.inputSchema, toolConfig));
      const isVisible = (param: string) => {
        const name = param.trim();
        return !hidden.has(name) && !hidden.has(name.split('.')[0]);
      };
      staged.push({
        exposedName: useRawNames
          ? normalizeToolNameForServer(serverInfo.name, tool.name)
          : projectGroupToolName(tool.name, serverInfo.name, groupConfig, separator),
        inputParams: (toolConfig.fileStaging.inputParams ?? []).filter(isVisible),
        outputParams: (toolConfig.fileStaging.outputParams ?? []).filter(isVisible),
      });
    }
    if (staged.length === 0) continue;
    targets.push({
      serverName: serverInfo.name,
      exposedServerName: groupConfig?.alias?.trim() || serverInfo.name,
      serverId: resolveStagingServerId(config, serverInfo.name),
      shared: config.staging?.shared === true,
      tools: staged,
    });
  }
  return targets;
};

const stagingErrorText = (error: unknown): string =>
  // Only ledger errors are user-safe; an fs/DB message can carry absolute paths.
  error instanceof StagingError ? error.message : 'File staging request failed';

const withSkillTools = async (
  group: string | undefined,
  tools: Tool[],
): Promise<Tool[]> => {
  if (!(await shouldExposeSkillTools(group))) {
    return tools;
  }
  const shadowed = tools.filter((tool) => isReservedSkillToolName(tool.name));
  if (shadowed.length > 0) {
    logger.warn(
      `[skills] upstream tools shadowed by reserved hub skill tools: ${shadowed
        .map((tool) => tool.name)
        .join(', ')}`,
    );
  }
  const injected: Tool[] = SKILL_TOOL_DEFINITIONS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    annotations: { ...tool.annotations },
    inputSchema: tool.inputSchema as Tool['inputSchema'],
  }));
  return [...injected, ...tools.filter((tool) => !isReservedSkillToolName(tool.name))];
};

const handleHubSkillToolCall = async (request: any, extra: any) => {
  const name = request?.params?.name;
  if (!isSkillToolName(name)) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'Unknown hub built-in tool' }],
    };
  }
  const group = getMcpRequestGroup(extra);
  const args =
    request?.params?.arguments && typeof request.params.arguments === 'object'
      ? (request.params.arguments as Record<string, unknown>)
      : {};
  return executeSkillTool(name, args, group);
};

/** Prepend the hub's virtual tools when the route has a staging target or active skill tools. */
const withStagingTools = async (
  group: string | undefined,
  tools: ProjectedRouteTool[],
  extra: unknown,
): Promise<{ tools: Tool[]; annotateTool?: StagedToolAnnotator }> => {
  if (RequestContextService.getInstance().getRequestContext()?.serverScopedKey) {
    return { tools: tools.map(({ tool }) => tool) };
  }
  // A route with no resolvable principal (system key, anonymous, hosted
  // identity the hub cannot map) must not advertise tools it would refuse.
  const username = stagingAskUsername(extra);
  const targets = username ? await resolveStagingTargets(group) : [];
  if (!username || targets.length === 0 || !(await hasStagingPrincipal(username))) {
    return { tools: await withSkillTools(group, tools.map(({ tool }) => tool)) };
  }
  const targetsByServer = new Map(
    targets.map((target) => {
      const serverArg = resolvePreferredServerArg(targets, target);
      return [
        target.serverName,
        new Map(target.tools.map((spec) => [spec.exposedName, { ...spec, server: serverArg }])),
      ];
    }),
  );
  const annotateTool: StagedToolAnnotator = (tool, serverName) => {
    if (isReservedStagingName(tool.name) || isReservedSkillToolName(tool.name)) return tool;
    const spec = targetsByServer.get(serverName)?.get(tool.name);
    return spec ? annotateStagedToolDefinition(tool, spec) : tool;
  };
  const result = await withSkillTools(
    group,
    tools.map(({ tool, serverName }) => annotateTool(tool, serverName)),
  );
  const shadowed = result.filter((tool) => isReservedStagingName(tool.name));
  if (shadowed.length > 0) {
    // The hub name wins and fails closed, so the upstream tool is unreachable;
    // never let a member silently impersonate a hub built-in.
    logger.warn(
      `[staging] upstream tools shadowed by the reserved hub namespace: ${shadowed
        .map((tool) => tool.name)
        .join(', ')}`,
    );
  }
  // The reserved namespace always resolves to the hub definition: an upstream
  // tool of the same name is dropped, never listed with a schema that would
  // route somewhere else.
  const injected = STAGING_TOOL_DEFINITIONS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema as Tool['inputSchema'],
  }));
  return {
    tools: [...injected, ...result.filter((tool) => !isReservedStagingName(tool.name))],
    annotateTool,
  };
};

/**
 * A remote client cannot resolve the hub's localhost, so staging links require
 * the configured install base URL (design §8.1). The dashboard default is
 * localhost:3000, which no remote MCP client can reach.
 */
const requireStagingBaseUrl = async (kind: 'Downloads' | 'Uploads'): Promise<string> => {
  const systemConfig = await getSystemConfigDao().get();
  const baseUrl = resolveInstallBaseUrl(systemConfig)?.replace(/\/$/, '');
  if (!baseUrl || baseUrl === DEFAULT_INSTALL_BASE_URL) {
    throw new StagingError(
      'invalid-ref',
      `${kind} require a configured install.baseUrl (the localhost default is not reachable by clients)`,
    );
  }
  return baseUrl;
};

const handleHubStagingCall = async (request: any, extra: any) => {
  const name = request?.params?.name;
  if (!isStagingToolName(name)) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'Unknown hub built-in tool' }],
    };
  }
  const settings = await getFileStagingSettings();
  if (!settings.enabled || !isStagingRuntimeSupported()) {
    return { isError: true, content: [{ type: 'text', text: 'File staging is not enabled' }] };
  }
  const group = getMcpRequestGroup(extra);
  const username = stagingAskUsername(extra);
  let uploadBaseUrl: string | undefined;
  try {
    const principal = await resolveStagingPrincipal(username);
    const targets = await resolveStagingTargets(group);
    if (
      (name === 'mcphub_file_upload' || name === 'mcphub_file_request_upload') &&
      targets.length === 0
    ) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'This route has no staging-enabled stdio server' }],
      };
    }
    // Resolve the public base URL before minting: fail fast instead of handing
    // back a link that cannot be reached. A tokenless reservation would be
    // released at the next cleanup, but the caller would still get a dead link.
    if (name === 'mcphub_file_request_upload') {
      uploadBaseUrl = await requireStagingBaseUrl('Uploads');
    }
    const store = await getStagingStateStore();
    // Activity logging is deliberately bypassed (no base64/ref payloads); this
    // line is the audit trail for the hub's own tools.
    // Metadata only: no base64 payloads, filenames or refs in the log.
    logger.log('[staging] hub tool call', {
      tool: name,
      username: principal.username,
      group,
      hasRef: typeof request?.params?.arguments?.ref === 'string',
    });
    return await executeStagingTool(name, request?.params?.arguments ?? {}, {
      targets: targets.map((target) => ({
        serverName: target.serverName,
        exposedServerName: target.exposedServerName,
        serverId: target.serverId,
        shared: target.shared,
      })),
      principal,
      settings,
      store,
      createDownloadUrl: async (ref) => {
        // Resolve the URL before minting the token: a config read failure must
        // not leave a live download token holding the ref.
        const baseUrl = await requireStagingBaseUrl('Downloads');
        const token = await store.createDownloadToken(
          ref,
          principal.ownerHash,
          settings.downloadTtlSeconds,
        );
        return {
          downloadUrl: `${baseUrl}${config.basePath}/staging/download/${token}`,
          expiresAt: new Date(Date.now() + settings.downloadTtlSeconds * 1000).toISOString(),
        };
      },
      createUploadUrl: async (token) => {
        // The token is the only authority a browser needs, so it never has to
        // hold a hub session. Reuse the pre-mint base URL: re-reading config
        // here could fail after the link reserved quota.
        const baseUrl = uploadBaseUrl ?? (await requireStagingBaseUrl('Uploads'));
        return {
          uploadUrl: `${baseUrl}${config.basePath}/staging/upload/${token}`,
          expiresAt: new Date(Date.now() + settings.uploadTtlSeconds * 1000).toISOString(),
        };
      },
    });
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: stagingErrorText(error) }] };
  }
};

const { handleListToolsRequestImpl, handleCallToolRequestImpl, resolvePinnedSmartRoutingServers } =
  createToolHandlers({
    getVisibleServerInfos,
    getVisibleServerByName,
    getServerByName: (...args) => getServerByName(...args),
    getDownstreamServer: (sessionId) => servers[sessionId],
    getMcpAppsRouteContext,
    getFilteredServerInfosForGroup: (...args) => getFilteredServerInfosForGroup(...args),
    findRouteGroup: (...args) => findRouteGroup(...args),
    filterToolsByConfig,
    filterToolsByGroup: (...args) => filterToolsByGroup(...args),
    resolveDescriptionOverride,
    classifyUnavailableReason,
    beginOnDemandToolCall,
    ensureServerReady,
    acquireClientState,
    getOrCreateIsolatedClient,
    callToolWithReconnect,
    withoutHiddenArguments,
    withStagingTools,
    dispatchCodeModeToolCall: (request, extra) =>
      handleOriginalToolCallRequest(request, extra, extra?.policyGroupId),
    refreshRouteServer: (routeInfo: ServerInfo) =>
      evaluateRouteServerForOwner(routeInfo, getRequestServers(serverInfos)),
    canRouteOwnerUse,
  });

const { handleGetPromptRequestImpl, handleListPromptsRequestImpl } = createPromptHandlers({
  getVisibleServerInfos,
  getVisibleServerByName,
  getFilteredServerInfosForGroup: (...args) => getFilteredServerInfosForGroup(...args),
  filterPromptsByGroup: (...args) => filterPromptsByGroup(...args),
  classifyUnavailableReason,
  beginOnDemandToolCall,
  ensureServerReady,
});

const {
  filterVisibleResourceTemplates,
  handleListResourcesRequestImpl,
  handleListResourceTemplatesRequestImpl,
  handleReadResourceRequestImpl,
  resolveResourceSubscriptionTargetImpl,
} = createResourceHandlers({
  getMcpAppsRouteContext,
  getGroupLookupName,
  getFilteredServerInfosForGroup: (...args) => getFilteredServerInfosForGroup(...args),
  getGroupServerConfig: (...args) => getGroupServerConfig(...args),
  filterResourcesByGroup,
  filterResourceTemplatesByGroup,
  isHubSelfConnection,
  updateServerResourceTemplatesCache,
  refreshServerResourceTemplatesCache,
  beginOnDemandToolCall,
  ensureServerReady,
});

// Preserve credential-safe errors for personal clients in every discovery scope.
const personalClientMethods = new Set([
  'connect',
  'callTool',
  'getPrompt',
  'readResource',
  'listTools',
  'listPrompts',
  'listResources',
  'listResourceTemplates',
]);

const protectReplicaOAuthClient = <T extends object>(
  client: T,
  name: string,
  definition: ServerConfig,
): T => {
  if (!isReplicaMode() || !definition.url || !definition.oauth || definition.oauth.enabled === false)
    return client;
  return new Proxy(client, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value !== 'function') return value;
      if (!personalClientMethods.has(String(property))) return value.bind(target);
      return (...args: unknown[]) => {
        const personal = personalOAuthContexts.get(definition);
        const scope = JSON.stringify(['oauth', name, personal?.username || 'shared']);
        return withReplicaLock(scope, async () => {
          if (personal) {
            await personal.assertCurrent();
            const binding = await withLockConnection(scope, () =>
              getCredentialBindingDao().get(name, personal.username),
            );
            if (binding?.encryptedValues !== personal.version)
              throw new Error('Personal authorization changed; retry with current credentials');
          }
          return value.apply(target, args);
        });
      };
    },
  });
};
const protectPersonalClient = <T extends object>(
  client: T,
  info: ServerInfo,
  resolvedConfig: ServerConfig,
): T =>
  new Proxy(protectReplicaOAuthClient(client, info.name, resolvedConfig), {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value !== 'function') return value;
      if (!personalClientMethods.has(String(property))) return value.bind(target);
      return async (...args: unknown[]) => {
        try {
          return await value.apply(target, args);
        } catch (error) {
          if (isUpstreamConnectionFailure(error)) info.status = 'disconnected';
          const failure = createUpstreamRequestError(
            info.name,
            String(property),
            error,
            resolvedConfig,
          );
          logger.error(failure.message);
          throw failure;
        }
      };
    },
  });

// Unlike closeServerRuntime, this waits for the transport so the request-owned
// connection resources are released before the lease ends.
const closeRequestScopedRuntime = async (info: ServerInfo): Promise<void> => {
  const { client, transport } = info;
  info.client = undefined;
  info.transport = undefined;
  try {
    if (client?.transport === transport && client) await client.close();
    else await transport?.close();
  } catch {
    logger.warn('Failed to close request-scoped upstream runtime');
  }
};

const closePrincipalRuntime = async (info: ServerInfo): Promise<void> =>
  info.requestScoped ? closeRequestScopedRuntime(info) : closeServerRuntime(info);

// Personal runtimes never enter serverInfos or config exports. Their tool list
// is added to the rows under the server name, the index the reindex endpoint
// rebuilds from every binding.
const createPrincipalRuntime = async (
  name: string,
  resolvedConfig: ServerConfig,
  scope?: CapabilityScope,
  toolsOnly = false,
  credential?: RequestScopedCredential,
): Promise<ServerInfo | undefined> => {
  const info: ServerInfo = {
    name,
    requestScoped: credential !== undefined,
    principalUsername: scope?.username,
    owner: resolvedConfig.owner,
    visibility: resolvedConfig.visibility,
    sharedWithUserGroups: resolvedConfig.sharedWithUserGroups,
    sharedWithUsers: resolvedConfig.sharedWithUsers,
    enabled: true,
    config: resolvedConfig,
    options: credential
      ? { ...resolvedConfig.options, signal: credential.signal }
      : resolvedConfig.options,
    status: 'connecting',
    error: null,
    tools: [],
    prompts: [],
    resources: [],
    createTime: Date.now(),
  };
  if (credential) requestDiscoveryInfos.add(info);
  const cachedTools = info.requestScoped
    ? undefined
    : await prepareCapabilitySnapshot(info, resolvedConfig, scope);
  if (toolsOnly) {
    if (cachedTools === undefined) return undefined;
    info.tools = cachedTools.map((tool) => normalizeToolForCache(name, tool));
    trackToolEmbeddingSync(
      info,
      syncCredentialServerToolEmbeddings(name, info.tools, { partial: true }),
      '[EMBED_SYNC_ERROR] Failed to sync personal tool embeddings',
    );
    info.status = 'disconnected';
    return info;
  }
  try {
    if (credential && resolvedConfig.type !== 'streamable-http') {
      throw new CredentialBindingError('Request-scoped upstream unavailable');
    }
    if (resolvedConfig.type === 'openapi') {
      const personal = personalOAuthContexts.get(resolvedConfig);
      const provider = personal
        ? await MCPHubOAuthProvider.create(name, resolvedConfig)
        : undefined;
      const client = new OpenAPIClient(resolvedConfig, {
        getPersonalAccessToken: provider?.openApiAccessToken.bind(provider),
      });
      await client.initialize();
      info.openApiClient = protectPersonalClient(client, info, resolvedConfig);
      info.tools = client.getTools().map((tool) => ({
        ...tool,
        name: `${name}${getNameSeparator()}${tool.name}`,
        inputSchema: cleanInputSchema(tool.inputSchema),
      }));
    } else if (resolvedConfig.type === 'graphql') {
      // A credentialed GraphQL server has no MCP transport, so it must not fall
      // through to the SSE/HTTP branch below. The refreshed OAuth2 token stays
      // in this runtime instead of being written to the shared configuration.
      const client = new GraphQLClient(resolvedConfig);
      await client.initialize();
      info.graphqlClient = protectPersonalClient(client, info, resolvedConfig);
      info.tools = client.getTools().map((tool) => ({
        name: `${name}${getNameSeparator()}${tool.name}`,
        description: tool.description,
        inputSchema: cleanInputSchema(tool.inputSchema),
      }));
      for (const warning of client.getWarnings()) {
        logger.warn(`GraphQL server '${name}': ${warning}`);
      }
    } else {
      const negotiationMode = resolveUpstreamProtocolMode(resolvedConfig);
      const transport = await createTransportFromConfig(
        name,
        resolvedConfig,
        scope?.username,
        undefined,
        credential,
      );
      const client = new LegacyMcpClient(
        { name: `mcp-client-${name}`, version: '1.0.0' },
        {
          versionNegotiation: { mode: negotiationMode },
          capabilities: MCP_APPS_CAPABILITIES,
          jsonSchemaValidator: new ResilientJsonSchemaValidator(),
        },
      );
      if (negotiationMode === 'auto') enableToolCallElicitation(client);
      info.transport = transport;
      info.client = credential
        ? protectRequestScopedClient(
            client,
            name,
            resolvedConfig,
            credential,
            personalClientMethods,
          )
        : protectPersonalClient(client, info, resolvedConfig);
      info.transport = await connectUpstream(
        info.client,
        transport,
        info.options || {},
        negotiationMode === 'auto'
          ? () =>
              createTransportFromConfig(
                name,
                resolvedConfig,
                scope?.username,
                undefined,
                credential,
              )
          : undefined,
      );
      const capabilities = client.getServerCapabilities();
      info.capabilitySummary = summarizeUpstreamCapabilities(capabilities);
      let succeededPersonalCapabilities = 0;
      if (capabilities?.tools) {
        const { tools } = await info.client.listTools({}, info.options);
        info.tools = preserveListFreshness(
          tools,
          tools.map((tool) => normalizeToolForCache(name, tool)),
        );
        if (!info.requestScoped) recordCapabilitySnapshot(info, tools);
        succeededPersonalCapabilities += 1;
      } else {
        if (!info.requestScoped) recordCapabilitySnapshot(info, []);
      }
      if (!info.requestScoped) await flushCapabilitySnapshot(info);
      let personalSecondaryFailure: unknown;
      if (!info.requestScoped && capabilities?.prompts) {
        try {
          const { prompts } = await client.listPrompts({}, resolvedConfig.options);
          info.prompts = preserveListFreshness(
            prompts,
            prompts.map((prompt) => normalizePromptForCache(name, prompt)),
          );
          succeededPersonalCapabilities += 1;
        } catch (error) {
          if (isDeterministicCapabilityDiscoveryError(error)) {
            logger.warn(
              'Failed to list prompts for personal server with non-retryable protocol error',
              {
                serverName: name,
                error: summarizeErrorForLogging(error),
              },
            );
            personalSecondaryFailure ??= error;
          } else {
            throw error;
          }
        }
      }
      if (!info.requestScoped && capabilities?.resources) {
        // The raw client: the protected one holds the replica credential lock while listing.
        const templateDiscovery = refreshServerResourceTemplatesCache(
          () => info,
          client,
          resolvedConfig.options,
          info.client,
        );
        try {
          const { resources } = await client.listResources({}, resolvedConfig.options);
          info.resources = preserveListFreshness(resources, normalizeResourcesForCache(resources));
          succeededPersonalCapabilities += 1;
        } catch (error) {
          if (isDeterministicCapabilityDiscoveryError(error)) {
            logger.warn(
              'Failed to list resources for personal server with non-retryable protocol error',
              {
                serverName: name,
                error: summarizeErrorForLogging(error),
              },
            );
            if ((await templateDiscovery)?.length) {
              succeededPersonalCapabilities += 1;
            } else {
              personalSecondaryFailure ??= error;
            }
          } else {
            throw error;
          }
        }
      }
      if (personalSecondaryFailure !== undefined && succeededPersonalCapabilities === 0) {
        throw personalSecondaryFailure;
      }
      if (!info.requestScoped) {
        const serverVersion = client.getServerVersion?.();
        info.version = serverVersion?.version;
        info.serverInfoName = serverVersion?.name;
      }
      // Record the resolved npx/uvx package version backing this server.
      applyResolvedPackageVersion(info, resolvedConfig);
      client.onclose = () => {
        info.status = 'disconnected';
      };
    }
    info.status = 'connected';
    // A credential server never connects globally, so this is the only place
    // its tools are seen outside a reindex. One user's list is not the whole
    // server's, so this only adds and refreshes rows; unchanged ones are skipped.
    if (!info.requestScoped) {
      trackToolEmbeddingSync(
        info,
        syncCredentialServerToolEmbeddings(name, info.tools, { partial: true }),
        `[EMBED_SYNC_ERROR] Failed to sync tool embeddings for "${name}"`,
      );
    }
    return info;
  } catch (error) {
    await closePrincipalRuntime(info);
    if (
      hasPersonalOAuth(resolvedConfig) &&
      personalOAuthContexts.get(resolvedConfig)?.config.oauth.pendingAuthorization
    )
      throw personalAuthorizationRequired(name);
    if (credential) {
      logger.warn('Failed to initialize request-scoped upstream runtime', {
        serverName: name,
        reason: credential.signal.aborted ? 'request_aborted' : 'connect_failed',
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      throw new CredentialBindingError('Request-scoped upstream unavailable');
    }
    const failure = createUpstreamRequestError(name, 'connect', error, resolvedConfig);
    logger.error(failure.message);
    throw failure;
  }
};

const principalRuntimes = new PrincipalRuntimeService(
  async (name, config, scope, credential) =>
    (await createPrincipalRuntime(name, config, scope, false, credential))!,
  closePrincipalRuntime,
  (name, config, scope) => createPrincipalRuntime(name, config, scope, true),
);

/**
 * Resolve the tools of a personal-credential server on behalf of an explicit
 * principal, outside any request context.
 *
 * Servers that declare a credential template are never connected globally (see
 * the `hasCredentialTemplate` branch in `initializeClientsFromSettings`); their
 * runtime only exists for the principals who bound their own credentials. Any
 * caller that needs the tool list of such a server — smart routing reindex, for
 * instance — must therefore borrow one of those principals instead of relying
 * on the ambient request user, which may hold no binding at all.
 *
 * The returned list is a snapshot: the lease is released before returning.
 */
export const getServerToolsForPrincipal = async (
  serverName: string,
  principal: RequestPrincipal,
): Promise<Tool[]> => {
  const lease = await principalRuntimes.acquire(serverName, principal);
  try {
    await refreshModernServerLists(lease.info, ['tools']);
    return lease.info.tools ?? [];
  } finally {
    lease.release();
  }
};

type McpHandler = (request: any, extra: any) => Promise<any>;

const getRouteMemberForCall = (info: ServerInfo, extra: any): string | undefined => {
  const route = info.config?.route;
  const routeKey =
    extractRouteHeaderValue(
      extra?.headers?.[ROUTE_HEADER_NAME] ??
        extra?.headers?.['X-MCP-Route'] ??
        RequestContextService.getInstance().getHeader(ROUTE_HEADER_NAME),
    ) ?? route?.defaultRoute;
  return routeKey ? route?.members[routeKey] : undefined;
};

/** Add each route's primary and, for a call, the member its caller selected. */
const withRouteTargets = (
  infos: ServerInfo[],
  call: { extra: any } | undefined,
  allMembers = false,
): ServerInfo[] => {
  if (!infos.some(isRouteServerInfo)) return infos;
  const expanded = new Map(infos.map((info) => [info.name, info]));
  const visibleByName = new Map(getVisibleServerInfos().map((info) => [info.name, info]));
  for (const info of infos) {
    const route = isRouteServerInfo(info) ? info.config?.route : undefined;
    if (!route) continue;
    const names = [
      route.primary,
      ...(allMembers ? Object.values(route.members) : []),
      ...(call ? [getRouteMemberForCall(info, call.extra)] : []),
    ];
    for (const name of names) {
      const member = name ? visibleByName.get(name) : undefined;
      if (member && !expanded.has(member.name)) expanded.set(member.name, member);
    }
  }
  return [...expanded.values()];
};

const withModernLists =
  (
    handler: McpHandler,
    fields: Array<Exclude<UpstreamList, 'templates'>>,
    options?: { keepCachedOnRefreshFailure?: boolean },
  ): McpHandler =>
  async (request, extra) => {
    if (
      !getRequestServers(serverInfos).some((info) => info.client?.getProtocolEra?.() === 'modern')
    ) {
      return handler(request, extra);
    }
    // Built-in content must not depend on an unrelated upstream being healthy.
    if (fields[0] === 'prompts' && request.method === 'prompts/get' && !extra?.server) {
      const builtin = await getBuiltinPromptDao().findByName(request.params?.name);
      if (await isPublishedBuiltin(builtin, getMcpRequestGroup(extra), extra?.server)) return handler(request, extra);
    }
    if (fields[0] === 'resources' && request.method === 'resources/read') {
      const builtin = await getBuiltinResourceDao().findByUri(request.params?.uri);
      if (await isPublishedBuiltin(builtin, getMcpRequestGroup(extra), extra?.server)) return handler(request, extra);
    }
    const { filteredServerInfos, serverConfigsByName } = await getFilteredServerInfosForGroup(
      getGroupLookupName(getMcpRequestGroup(extra)),
    );
    const requestedName = ['call_tool', 'describe_tool'].includes(request?.params?.name)
      ? request.params.arguments?.toolName
      : request?.params?.name;
    let selected = filteredServerInfos;
    if (extra?.server) {
      selected = selected.filter((info) => info.name === extra.server);
    } else if (
      typeof requestedName === 'string' &&
      !(
        fields[0] === 'tools' &&
        [...serverConfigsByName.values()].some((config) => config.preserveToolNames)
      )
    ) {
      // Match the routing resolver's longest exposed prefix, including aliases.
      const targets = selected
        .map((info) => ({
          info,
          prefix: `${getExposedServerName(info.name, serverConfigsByName.get(info.name))}${getNameSeparator()}`,
        }))
        .filter(({ prefix }) => requestedName.startsWith(prefix))
        .sort((a, b) => b.prefix.length - a.prefix.length);
      if (targets.length) selected = [targets[0].info];
    }
    if (fields[0] === 'tools') {
      // A route serves its primary's tools and calls a member; neither is in its scope.
      selected = withRouteTargets(
        selected,
        typeof requestedName === 'string' ? { extra } : undefined,
      );
    }
    const scoped = createRequestServerProjection(serverInfos);
    const requestClients: Client[] = [];
    try {
      await Promise.all(
        selected.map(async (info) => {
          let isDisposableClient = false;
          try {
            let discoveryInfo = info;
            const serverConfig = info.config;
            if (
              info.status === 'connected' &&
              info.client?.getProtocolEra?.() === 'modern' &&
              !info.requestScoped &&
              serverConfig?.passthroughHeaders?.some(isSafePassthroughHeader)
            ) {
              isDisposableClient = true;
              // Reuse neither snapshots nor pending work across forwarded identities.
              // A disposable modern client also isolates SDK tool definitions and read caches.
              const transport = await createTransportFromConfig(
                info.name,
                serverConfig,
                info.principalUsername,
              );
              const client = new LegacyMcpClient(
                { name: `mcp-client-${info.name}`, version: '1.0.0' },
                {
                  versionNegotiation: {
                    mode: { pin: info.client.getNegotiatedProtocolVersion()! },
                  },
                  capabilities: MCP_APPS_CAPABILITIES,
                  jsonSchemaValidator: new ResilientJsonSchemaValidator(),
                },
              );
              // Tool calls on this route run on the disposable client too.
              enableToolCallElicitation(client);
              discoveryInfo = {
                ...info,
                client,
                transport,
                tools: [],
                prompts: [],
                resources: [],
                resourceTemplates: undefined,
              };
              if (hasPersonalAuthentication(serverConfig)) {
                discoveryInfo.client = protectPersonalClient(client, discoveryInfo, serverConfig);
              }
              requestClients.push(discoveryInfo.client!);
              requestDiscoveryInfos.add(discoveryInfo);
              scoped.set(info.name, discoveryInfo);
              await connectClientWithDiagnostics(client, transport, info.options || {});
            }
            // Template reads revalidate templates separately and do not need resources/list.
            if (!extra?.dashboardTemplates) await refreshModernServerLists(discoveryInfo, fields);
          } catch (error) {
            const keepCached =
              Boolean(options?.keepCachedOnRefreshFailure) && !isDisposableClient;
            if (!keepCached) {
              // Exclude only this upstream for this request. Keep its shared state
              // intact so later requests retry; disconnected projections force TTL zero.
              scoped.set(info.name, {
                ...info,
                status: 'disconnected',
                client: undefined,
                tools: [],
                prompts: [],
                resources: [],
              });
            }
            logger.warn('Failed to refresh upstream discovery for request', {
              serverName: info.name,
              fallbackToCachedSnapshot: keepCached,
              error: summarizeErrorForLogging(error),
            });
          }
        }),
      );
      return await withRequestServers([...scoped.values()], () => handler(request, extra));
    } finally {
      await Promise.all(
        [
          ...new Set([
            ...requestClients,
            ...[...scoped.values()]
              .filter((info) => requestDiscoveryInfos.has(info) && !info.requestScoped)
              .flatMap((info) => (info.client ? [info.client] : [])),
          ]),
        ].map((client) =>
          client.close().catch(() => {
            logger.warn('Failed to close request discovery client');
          }),
        ),
      );
    }
  };

const withPrincipalServers =
  (
    handler: McpHandler,
    operation: 'list' | 'tools-list' | 'tool' | 'prompt' | 'resource',
  ): McpHandler =>
  async (request, extra) => {
    if (!serverInfos.some((info) => requiresRequestCredentials(info.config)))
      return handler(request, extra);
    // Built-in content does not require an upstream credential.
    if (operation === 'prompt' && !extra?.server) {
      const builtin = await getBuiltinPromptDao().findByName(request.params?.name);
      if (await isPublishedBuiltin(builtin, getMcpRequestGroup(extra), extra?.server)) return handler(request, extra);
    } else if (operation === 'resource' && !extra?.dashboardTemplates) {
      const builtin = await getBuiltinResourceDao().findByUri(request.params?.uri);
      if (await isPublishedBuiltin(builtin, getMcpRequestGroup(extra), extra?.server)) return handler(request, extra);
    }
    const group = getMcpRequestGroup(extra);
    const { filteredServerInfos: candidates, serverConfigsByName } =
      await getFilteredServerInfosForGroup(getGroupLookupName(group));
    const requestedName = ['call_tool', 'describe_tool'].includes(request?.params?.name)
      ? request.params.arguments?.toolName
      : request?.params?.name;
    // An explicit REST target takes precedence over every qualified-name prefix.
    // Otherwise prefer the longest exposed prefix, including group aliases.
    let target = extra?.server ? candidates.find((info) => info.name === extra.server) : undefined;
    if (extra?.server && !target && (operation === 'tool' || operation === 'prompt')) {
      throw new ToolUnavailableError(
        `Tool not available: ${requestedName}`,
        'server-or-name-not-found',
      );
    }
    if (
      !extra?.server &&
      typeof requestedName === 'string' &&
      !(
        operation === 'tool' &&
        [...serverConfigsByName.values()].some((config) => config.preserveToolNames)
      )
    ) {
      let longestPrefix = 0;
      for (const info of candidates) {
        const exposedName = getExposedServerName(info.name, serverConfigsByName.get(info.name));
        const prefix = `${exposedName}${getNameSeparator()}`;
        if (prefix.length > longestPrefix && requestedName.startsWith(prefix)) {
          target = info;
          longestPrefix = prefix.length;
        }
      }
    }
    // A call to a known target must not spawn or keep unrelated personal children alive.
    const selected =
      target && (operation === 'tool' || operation === 'prompt') ? [target] : candidates;
    const expandedSelected = withRouteTargets(
      selected,
      operation === 'tool' ? { extra } : undefined,
      operation !== 'tool',
    );
    const templated = expandedSelected.filter((info) => requiresRequestCredentials(info.config));
    if (!templated.length) return handler(request, extra);
    const user = UserContextService.getInstance().getCurrentUser() as RequestPrincipal | null;
    const releases: Array<() => void | Promise<void>> = [];
    const scoped = createRequestServerProjection(serverInfos);
    const failures = new Map<string, Error>();
    try {
      await Promise.all(
        templated.map(async (info) => {
          try {
            if (
              !user?.username ||
              user.credentialEligible === false ||
              RequestContextService.getInstance().getKeyKindContext() === 'system'
            )
              throw hasPersonalOAuth(info.config)
                ? personalAuthorizationRequired(info.name)
                : missingCredentialError(info.name);
            const lease = isRequestScopedTarget(info.config)
              ? await principalRuntimes.acquireRequestScoped(
                  info.name,
                  user,
                  isRequestScopedOperationSupported(info.config!, operation)
                    ? RequestContextService.getInstance().getRequestContext()?.requestScopedGrants
                    : undefined,
                  extra?.mcpReq?.signal,
                  operation,
                )
              : await principalRuntimes.acquire(
                  info.name,
                  user,
                  operation === 'tools-list' ? 'tools' : 'live',
                );
            releases.push(lease.release);
            scoped.set(info.name, lease.info);
          } catch (error) {
            failures.set(
              info.name,
              error instanceof CredentialBindingError || error instanceof UpstreamRequestError
                ? error
                : new Error(`Unable to prepare upstream '${info.name}'`),
            );
          }
        }),
      );
      const requiredTarget =
        target ||
        (candidates.length === 1 &&
        operation !== 'list' &&
        operation !== 'tools-list' &&
        requestedName !== 'search_tools'
          ? candidates[0]
          : undefined);
      let failure = requiredTarget ? failures.get(requiredTarget.name) : undefined;
      if (operation === 'tool' && isRouteServerInfo(requiredTarget)) {
        // Only the route's primary and selected member were prepared for this call.
        const routeFailures = [...failures.values()];
        failure =
          routeFailures.find((error) => error instanceof PersonalAuthorizationRequiredError) ??
          routeFailures[0];
      }
      if (failure) {
        if (extra?.dashboardTemplates) {
          return operation === 'list' ? { resourceTemplates: [] } : null;
        }
        if (operation === 'resource')
          return {
            contents: [
              { uri: request.params?.uri || '', mimeType: 'text/plain', text: failure.message },
            ],
          };
        return { content: [{ type: 'text', text: failure.message }], isError: true };
      }
      // Dashboard/OpenAPI callers may address a tool by its raw name plus server.
      let resolvedRequest = request;
      if (
        operation === 'tool' &&
        extra?.server &&
        requiresRequestCredentials(scoped.get(extra.server)?.config)
      ) {
        const prefix = `${extra.server}${getNameSeparator()}`;
        if (typeof requestedName === 'string' && !requestedName.startsWith(prefix)) {
          resolvedRequest =
            request.params.name === 'call_tool'
              ? {
                  ...request,
                  params: {
                    ...request.params,
                    arguments: {
                      ...request.params.arguments,
                      toolName: `${prefix}${requestedName}`,
                    },
                  },
                }
              : { ...request, params: { ...request.params, name: `${prefix}${requestedName}` } };
        }
      }
      const assertPersonallyAuthorized = (entries: Array<[string, Error]>) => {
        const authorizationFailures = entries.filter(
          ([, error]) => error instanceof PersonalAuthorizationRequiredError,
        );
        if (authorizationFailures.length) {
          throw new ProtocolError(
            -32000,
            authorizationFailures.map(([, error]) => error.message).join(' '),
            {
              code: 'PERSONAL_AUTHORIZATION_REQUIRED',
              servers: authorizationFailures.map(([name]) => name),
            },
          );
        }
      };
      if (operation === 'tools-list' && getGroupLookupName(group) && !isSmartRoutingGroup(group)) {
        // This listing fails closed without the primary, so say what the user has to do.
        const primaries = new Set(candidates.map((info) => info.config?.route?.primary));
        const primaryFailures = [...failures].filter(([name]) => primaries.has(name));
        assertPersonallyAuthorized(primaryFailures);
        if (primaryFailures.length) throw primaryFailures[0][1];
      }
      const result = await withRequestServers([...scoped.values()], () =>
        handler(resolvedRequest, extra),
      );
      if (operation === 'tools-list' && result.tools?.length === 0) {
        assertPersonallyAuthorized([...failures]);
      }
      return result;
    } finally {
      await Promise.all(releases.map((release) => release()));
    }
  };

type ListField = 'tools' | 'prompts' | 'resources' | 'resourceTemplates';

// Re-read authoritative inputs across awaits; no projected response is cached.
const listProjectionInputs = async (group: string | undefined, field: ListField) => {
  const user = UserContextService.getInstance().getCurrentUser();
  const keyId = RequestContextService.getInstance().getBearerKeyContext().keyId;
  const liveUser = user?.username ? await getUserDao().findByUsername(user.username) : undefined;
  const key = keyId ? await getBearerKeyDao().findById(keyId) : undefined;
  if (
    (user?.username && (!liveUser || Boolean(user.isAdmin) !== Boolean(liveUser.isAdmin))) ||
    (keyId && (!key?.enabled || isBearerKeyExpired(key)))
  )
    return undefined;
  const lookupGroup = getGroupLookupName(group);
  const routeGroup = lookupGroup ? await findRouteGroup(lookupGroup) : undefined;
  return JSON.stringify([
    await getServerDao().findAll(),
    routeGroup,
    await getSystemConfigDao().get(),
    field === 'prompts' ? await getBuiltinPromptDao().findEnabled() : undefined,
    field === 'resources' ? await getBuiltinResourceDao().findEnabled() : undefined,
    liveUser,
    key,
    RequestContextService.getInstance().getRequestContext()?.clientCapabilities,
    getVisibleServerInfos().map((info) => ({
      name: info.name,
      status: info.status,
      enabled: info.enabled,
      owner: info.owner,
      visibility: info.visibility,
      sharedWithUserGroups: info.sharedWithUserGroups,
      sharedWithUsers: info.sharedWithUsers,
      config: info.config,
    })),
  ]);
};

// Lists combine cached discovery with live gateway configuration and authorization.
// Upstream freshness alone cannot guarantee freshness of the resulting projection.
const withCacheHints =
  (handler: McpHandler, passthroughTtl = false, listField?: ListField): McpHandler =>
  async (request, extra) => {
    const context = RequestContextService.getInstance().getRequestContext();
    if (!context?.stateless) return handler(request, extra);
    if (context.requestScopedGrants) {
      return { ...(await handler(request, extra)), ttlMs: 0, cacheScope: 'private' };
    }
    const startedAt = performance.now();
    const group = getMcpRequestGroup(extra);
    const inputs = listField ? await listProjectionInputs(group, listField) : undefined;
    const before = listField
      ? await getFilteredServerInfosForGroup(getGroupLookupName(group))
      : undefined;
    const snapshots =
      before && listField && listField !== 'resourceTemplates'
        ? before.filteredServerInfos.map((info) => info[listField])
        : [];
    const clients = before?.filteredServerInfos.map((info) => info.client);
    const result = await handler(request, extra);
    if (listField) {
      const after = await getFilteredServerInfosForGroup(getGroupLookupName(group));
      const stable =
        typeof inputs === 'string' &&
        inputs === (await listProjectionInputs(group, listField)) &&
        before?.filteredServerInfos.length === after.filteredServerInfos.length &&
        before.filteredServerInfos.every(
          (info, index) =>
            info === after.filteredServerInfos[index] &&
            info.client === clients?.[index] &&
            info.status === 'connected' &&
            (listField === 'resourceTemplates' || info[listField] === snapshots[index]),
        );
      const generated =
        (listField === 'tools' &&
          (isSmartRoutingGroup(group) ||
            (result as { stagingTools?: boolean }).stagingTools === true)) ||
        (listField === 'prompts' && (await getBuiltinPromptDao().findEnabled()).length > 0) ||
        (listField === 'resources' && (await getBuiltinResourceDao().findEnabled()).length > 0);
      const unknownPermissions = RequestContextService.getInstance().getHostedAuthContext();
      const dependencies =
        listField === 'resourceTemplates' ? [result.resourceTemplates] : snapshots;
      return {
        ...result,
        ttlMs:
          stable && !generated && !unknownPermissions
            ? remainingListTtl(dependencies, startedAt, performance.now())
            : 0,
        cacheScope: 'private',
      };
    }
    const upstreamTtl: unknown = result.ttlMs;
    const ttlMs =
      passthroughTtl &&
      typeof upstreamTtl === 'number' &&
      Number.isSafeInteger(upstreamTtl) &&
      upstreamTtl >= 0
        ? Math.max(0, upstreamTtl - Math.ceil(performance.now() - startedAt))
        : 0;
    // Even public upstream content is projected through caller-specific permissions
    // and capabilities. Shared caches must not reuse the gateway result across users.
    return { ...result, ttlMs, cacheScope: 'private' };
  };

// Handlers evaluate routes against the caller's own servers, so give each request
// its own copy: one caller's restrictions must not change the shared route state.
const withRouteCopies =
  (handler: McpHandler): McpHandler =>
  (request, extra) => {
    const infos = getRequestServers(serverInfos);
    if (!infos.some(isRouteServerInfo)) return handler(request, extra);
    return withRequestServers(
      infos.map((info) => (isRouteServerInfo(info) ? { ...info } : info)),
      () => handler(request, extra),
    );
  };

const listToolsWithPrincipal = withRouteCopies(
  withPrincipalServers(
    withModernLists(withCacheHints(handleListToolsRequestImpl, false, 'tools'), ['tools']),
    'tools-list',
  ),
);
const callToolWithPrincipal = withRouteCopies(
  withPrincipalServers(
    withModernLists(handleCallToolRequestImpl, ['tools'], { keepCachedOnRefreshFailure: true }),
    'tool',
  ),
);
// Run before personal-runtime acquisition: rejected targets must not resolve credentials.
const withToolPolicy = async (
  handler: McpHandler,
  request: any,
  extra: any,
  invocation: boolean,
  policyGroupId?: string,
) => {
  const group = getMcpRequestGroup(extra);
  const policy = await getToolPolicy(group, policyGroupId);
  if (!policy.active) return handler(request, extra);
  const evaluatePolicy = (
    name: string,
    tool?: string,
    potential = false,
    action?: AuthorizationAction,
  ) =>
    typeof policy.authorizeAsync === 'function'
      ? policy.authorizeAsync(name, tool, potential, action)
      : Promise.resolve(policy.authorize(name, tool, potential));
  const { filteredServerInfos: candidates, serverConfigsByName } =
    await getFilteredServerInfosForGroup(getGroupLookupName(group));
  const username = UserContextService.getInstance().getCurrentUser()?.username;
  const preflightInfo = (info: ServerInfo): ServerInfo => {
    const tools = username ? principalRuntimes.peekTools(info.name, username) : undefined;
    return tools ? { ...info, tools } : info;
  };
  const lookup = getGroupLookupName(group);
  const direct = !!lookup && !isSmartRoutingGroup(group) && !(await findRouteGroup(lookup));
  let upstreamOwnsName = false;
  if (direct) {
    for (const rawInfo of candidates) {
      const info = preflightInfo(rawInfo);
      if (info.tools.length) {
        if (
          info.tools.some(
            (tool) => normalizeToolNameForServer(info.name, tool.name) === request.params?.name,
          )
        ) {
          upstreamOwnsName = true;
          break;
        }
      } else if (requiresRequestCredentials(info.config)) {
        // Until discovery disambiguates a raw meta-name, require it to be authorized too.
        const metaDecision = await evaluatePolicy(
          info.name,
          request.params?.name,
          false,
          invocation ? 'tool.invoke' : 'tool.discover',
        );
        if (metaDecision.decision === 'deny') {
          upstreamOwnsName = true;
          break;
        }
      }
    }
  }
  const smartRoute = isSmartRoutingGroup(group);
  const isDescribeTool =
    !upstreamOwnsName && smartRoute && request.params?.name === 'describe_tool';
  const wrapper =
    !upstreamOwnsName && (request.params?.name === 'call_tool' || isDescribeTool);
  const requested = wrapper ? request.params.arguments?.toolName : request.params?.name;
  const nonTargetMetaTool =
    smartRoute &&
    ['search_tools', 'execute_code', 'execute_code_read'].includes(request.params?.name);
  const targetCall = invocation && (upstreamOwnsName || !nonTargetMetaTool);
  const toolAction: AuthorizationAction =
    targetCall && !isDescribeTool ? 'tool.invoke' : 'tool.discover';
  let denied: { server: ServerInfo; tool: string; decision: ToolPolicyAudit } | undefined;
  const eligible: ServerInfo[] = [];
  for (const info of candidates) {
    if (extra?.server && info.name !== extra.server) continue;
    const config = serverConfigsByName.get(info.name);
    const internal =
      typeof requested === 'string'
        ? config?.preserveToolNames
          ? `${info.name}${getNameSeparator()}${requested}`
          : resolveNameFromGroup(requested, info.name, config)
        : undefined;
    const known = internal
      ? findToolOnServer(
          preflightInfo(info),
          internal,
          direct || !!extra?.server || candidates.length === 1,
          direct,
        )
      : undefined;
    const prefix = `${info.name}${getNameSeparator()}`;
    const tool = known
      ? normalizeToolNameForServer(info.name, known.name)
      : internal?.startsWith(prefix)
        ? internal.slice(prefix.length)
        : direct || extra?.server || candidates.length === 1 || config?.preserveToolNames
          ? internal
          : undefined;
    if (targetCall && !tool) continue;
    let decision = await evaluatePolicy(
      info.name,
      targetCall ? tool : undefined,
      !targetCall,
      toolAction,
    );
    if (
      targetCall &&
      direct &&
      !preflightInfo(info).tools.length &&
      requiresRequestCredentials(info.config)
    ) {
      // Without a catalog, both raw and prefixed/wrapper interpretations must be allowed.
      for (const alternative of [requested, request.params?.name]) {
        const alternativeDecision = await evaluatePolicy(
          info.name,
          alternative,
          false,
          toolAction,
        );
        if (alternativeDecision.decision === 'deny') decision = alternativeDecision;
      }
    }
    if (decision.decision === 'deny') {
      denied = {
        server: info,
        tool: tool || requested || 'unknown',
        decision: { ...decision, serverId: policy.serverId(info.name), groupId: policy.groupId },
      };
      continue;
    }
    eligible.push(info);
  }
  if (targetCall && !eligible.length && denied) {
    const context = RequestContextService.getInstance();
    const { keyId, keyName } = context.getBearerKeyContext();
    const username = UserContextService.getInstance().getCurrentUser()?.username;
    logger.log('Tool policy decision', {
      username,
      callerId: keyId,
      server: denied.server.name,
      tool: denied.tool,
      ...denied.decision,
    });
    await getActivityLoggingService().logToolCall({
      server: denied.server.name,
      tool: denied.tool,
      duration: 0,
      status: 'error',
      username,
      keyId,
      keyName,
      group,
      policy: denied.decision,
      sourceIp: context.getRequestContext()?.remoteAddress,
      hasCredentialTemplate: hasPersonalAuthentication(denied.server.config),
      requestScoped: isRequestScopedTarget(denied.server.config),
    });
    return {
      content: [{ type: 'text', text: `Error: Tool not available: ${requested}` }],
      isError: true,
    };
  }
  // Every endpoint needs a route's members in scope, including global and $smart.
  const eligibleNames = new Set(eligible.map((info) => info.name));
  const visibleByName = new Map(getVisibleServerInfos().map((info) => [info.name, info]));
  for (const info of [...eligible]) {
    if (!isRouteServerInfo(info) || !info.config?.route) continue;
    const memberNames = new Set<string>(Object.values(info.config.route.members));
    if (info.config.route.primary) memberNames.add(info.config.route.primary);
    for (const memberName of memberNames) {
      if (eligibleNames.has(memberName)) continue;
      const memberInfo = visibleByName.get(memberName);
      if (!memberInfo) continue;
      const memberDecision = await evaluatePolicy(memberInfo.name, undefined, true, toolAction);
      if (memberDecision.decision !== 'deny') {
        eligibleNames.add(memberName);
        eligible.push(memberInfo);
      }
    }
  }
  return withRequestServers(eligible, () => handler(request, extra));
};

export const handleListToolsRequest = async (request: any, extra: any) => {
  const result = await withReplicaServerScope(() =>
    withToolPolicy(listToolsWithPrincipal, request, extra, false),
  );
  if ((await getSystemConfigDao().get())?.normalizeToolNames !== true) return result;
  const aliases = compatibleToolNames(result.tools);
  return {
    ...result,
    tools: result.tools.map((tool: Tool) => ({ ...tool, name: aliases.get(tool.name)! })),
  };
};

// A runtime can outlive a committed permission change until teardown finishes.
const withStdioOwnerScope = async <T>(action: () => Promise<T>): Promise<T> => {
  const infos = getRequestServers(serverInfos);
  const owners = new Set(infos.map((info) => info.config).filter(runsOwnedStdio).map((conf) => conf.owner));
  if (!owners.size) return action();
  const denied = new Set<string>();
  for (const owner of owners) {
    if (!hasStdioOwnerPermission(await getUserDao().findByUsername(owner))) denied.add(owner);
  }
  return withRequestServers(
    infos.filter((info) => !runsOwnedStdio(info.config) || !denied.has(info.config.owner)),
    action,
  );
};

// Polling refreshes connections; authorization always reads the current shared records.
const withReplicaServerScope = async <T>(action: () => Promise<T>): Promise<T> => {
  if (!isReplicaMode()) return withStdioOwnerScope(action);
  const context = UserContextService.getInstance();
  const current = context.getCurrentUser() as (IUser & RequestPrincipal) | null;
  const externalPrincipal =
    current?.credentialEligible === false ||
    RequestContextService.getInstance().getHostedAuthContext();
  const user = current
    ? externalPrincipal
      ? current
      : await getUserDao().findByUsername(current.username)
    : null;
  if (current && (!user || user.disabled || (current.id && current.id !== user.id))) {
    throw new Error('User no longer exists');
  }
  const allDefinitions = await getServerDao().findAll();
  const directDefinitions = getDataService().filterData(allDefinitions, user ?? undefined);
  const grantedNames = await resolveActiveGroupGrantedServerNames(user ?? undefined);
  const directNames = new Set(directDefinitions.map((server) => server.name));
  const definitions =
    grantedNames.size === 0
      ? directDefinitions
      : [
          ...directDefinitions,
          ...allDefinitions.filter(
            (server) => grantedNames.has(server.name) && !directNames.has(server.name),
          ),
        ];
  const byName = new Map<string, ServerConfigWithName>(
    definitions.map((server) => [server.name, server]),
  );
  const ownerPermissions = new Map<string, Promise<boolean>>();
  const visible: ServerInfo[] = [];
  for (const info of getRequestServers(serverInfos)) {
    const live = byName.get(info.name);
    if (!live || live.enabled === false) continue;
    if (hasPersonalAuthentication(live) !== hasPersonalAuthentication(info.config)) continue;
    if (
      hasRegisteredRequestScopedStrategies() &&
      (isRequestScopedTarget(await expandServerConfig(live)) !==
        isRequestScopedTarget(info.config) ||
        (isRequestScopedTarget(live) && !isRequestScopedTarget(info.config)))
    ) {
      continue;
    }
    const stdio = runsOwnedStdio(live) ? live : info.config;
    if (runsOwnedStdio(stdio)) {
      const owner = stdio.owner;
      let allowed = ownerPermissions.get(owner);
      if (!allowed) {
        allowed = getUserDao()
          .findByUsername(owner)
          .then(hasStdioOwnerPermission);
        ownerPermissions.set(owner, allowed);
      }
      if (!(await allowed)) continue;
    }
    // Project request authorization while keeping all lifecycle reads/writes on the runtime.
    visible.push(
      new Proxy(info, {
        get(target, property) {
          switch (property) {
            case 'owner':
            case 'visibility':
            case 'sharedWithUsers':
            case 'sharedWithUserGroups':
              return live[property];
            case 'config':
              return {
                ...withServerMetadata(target.config ?? ({} as ServerConfig), {
                  tags: live.tags,
                  description:
                    live.description !== undefined && target.config?.description !== undefined
                      ? target.config.description
                      : live.description,
                  repositoryUrl: live.repositoryUrl,
                  documentationUrl: live.documentationUrl,
                }),
                tools: live.tools,
                prompts: live.prompts,
                resources: live.resources,
              };
            default:
              return Reflect.get(target, property);
          }
        },
      }),
    );
  }
  return context.runWithContext(() => withRequestServers(visible, action), user ?? null);
};
const handleOriginalToolCallRequest = (request: any, extra: any, policyGroupId?: string) => {
  if (
    RequestContextService.getInstance().getRequestContext()?.serverScopedKey &&
    (isReservedStagingName(request?.params?.name) || isReservedSkillToolName(request?.params?.name))
  ) {
    return Promise.resolve({
      isError: true,
      content: [{ type: 'text', text: 'Hub built-in tools are unavailable for server-scoped keys' }],
    });
  }
  // A nested `call_tool` must not smuggle a reserved hub name past the outer
  // dispatch, and the hub namespace is never reachable from a non-MCP caller
  // (the OpenAPI controller rejects it as well). `describe_tool` is the one
  // exception: describing a hub built-in is how a $smart client learns its
  // schema, and it never executes anything.
  if (
    (isReservedStagingName(request?.params?.arguments?.toolName) ||
      isReservedSkillToolName(request?.params?.arguments?.toolName)) &&
    request?.params?.name !== 'describe_tool'
  ) {
    return Promise.resolve({
      isError: true,
      content: [{ type: 'text', text: 'Hub built-in tools cannot be called through call_tool' }],
    });
  }
  // The reserved hub namespace is dispatched before replica/policy/principal
  // wrappers: a virtual tool must never acquire a per-user runtime, refresh an
  // unrelated upstream list, or be filtered as an upstream tool.
  if (isReservedStagingName(request?.params?.name)) {
    return handleHubStagingCall(request, extra);
  }
  if (isReservedSkillToolName(request?.params?.name)) {
    return handleHubSkillToolCall(request, extra);
  }
  return observeToolCall(() =>
    withReplicaServerScope(() =>
      withToolPolicy(
        callToolWithPrincipal,
        request,
        policyGroupId === undefined ? extra : { ...extra, policyGroupId },
        true,
        policyGroupId,
      ),
    ),
  );
};
export const handleCallToolRequest = async (
  request: any,
  extra: any,
  policyGroupId?: string,
): Promise<any> =>
  withStatelessForm(request.params, extra?.mcpReq, withReplicaServerScope, (form) =>
    dispatchToolRequest(request, form ? { ...extra, form } : extra, policyGroupId),
  );

const dispatchToolRequest = async (request: any, extra: any, policyGroupId?: string) => {
  if (
    isReservedStagingName(request?.params?.name) ||
    isReservedStagingName(request?.params?.arguments?.toolName) ||
    isReservedSkillToolName(request?.params?.name) ||
    isReservedSkillToolName(request?.params?.arguments?.toolName)
  ) {
    return handleOriginalToolCallRequest(request, extra, policyGroupId);
  }
  if ((await getSystemConfigDao().get())?.normalizeToolNames === true && !extra?.server) {
    // Resolve through the caller's current catalog; never retain aliases across principals.
    const catalog = await withReplicaServerScope(() =>
      withToolPolicy(listToolsWithPrincipal, {}, extra, false),
    );
    const aliases = compatibleToolNames(catalog.tools);
    const original = [...aliases].find(([, alias]) => alias === request.params?.name)?.[0];
    if (original !== undefined) {
      request = { ...request, params: { ...request.params, name: original } };
    }
  }
  return handleOriginalToolCallRequest(request, extra, policyGroupId);
};

const withContentPolicy =
  (handler: McpHandler, action: ContentAction): McpHandler =>
  async (request, extra) => {
    const group = getMcpRequestGroup(extra);
    const policy = await getContentPolicy(group);
    if (!policy.active && !extra?.dashboardTemplates) return handler(request, extra);

    const builtin =
      action === 'prompt.get' && !extra?.server
        ? await getBuiltinPromptDao().findByName(request.params?.name)
        : action === 'resource.read' && !extra?.dashboardTemplates
          ? await getBuiltinResourceDao().findByUri(request.params?.uri)
          : undefined;
    if (builtin && (await isPublishedBuiltin(builtin, group, extra?.server))) {
      const result = await withRequestServers([], () => handler(request, extra));
      return { ...result, ttlMs: 0, cacheScope: 'private' };
    }

    const { filteredServerInfos, serverConfigsByName } = await getFilteredServerInfosForGroup(
      getGroupLookupName(group),
    );
    let candidates = extra?.server
      ? filteredServerInfos.filter((info) => info.name === extra.server)
      : filteredServerInfos;
    if (action === 'prompt.get' && !extra?.server) {
      const targets = candidates
        .map((info) => ({
          info,
          prefix: `${getExposedServerName(info.name, serverConfigsByName.get(info.name))}${getNameSeparator()}`,
        }))
        .filter(({ prefix }) => request.params?.name?.startsWith(prefix))
        .sort((a, b) => b.prefix.length - a.prefix.length);
      const advertised = candidates.filter((info) => {
        const internalName = resolveNameFromGroup(
          request.params?.name,
          info.name,
          serverConfigsByName.get(info.name),
        );
        return info.prompts.some((prompt) => prompt.name === internalName);
      });
      candidates = advertised.length ? advertised : targets.length ? [targets[0].info] : [];
    }
    const eligible: ServerInfo[] = [];
    for (const info of candidates) {
      const name =
        action === 'prompt.get'
          ? normalizeToolNameForServer(
              info.name,
              extra?.server
                ? request.params.name
                : resolveNameFromGroup(
                    request.params.name,
                    info.name,
                    serverConfigsByName.get(info.name),
                  ),
            )
          : action === 'resource.read'
            ? request.params?.uri
            : undefined;
      if (
        extra?.dashboardTemplates &&
        action === 'resource.read' &&
        (!(await policy.authorize('resource.discover', { serverName: info.name }, true)) ||
          !(await policy.authorize('resource.discover', {
            serverName: info.name,
            name: extra.uriTemplate,
          })))
      ) {
        continue;
      }
      if (await policy.authorize(action, { serverName: info.name, name }, name === undefined)) {
        eligible.push(info);
      }
    }
    // Reject before personal credentials, passthrough clients or discovery can be acquired.
    const result = await withRequestServers(eligible, () => handler(request, extra));
    if (extra?.dashboardTemplates) return result;
    // Authorization can change before upstream content expires, even on stateful transports.
    return { ...result, ttlMs: 0, cacheScope: 'private' };
  };

const getPromptWithPrincipal = withPrincipalServers(
  withModernLists(handleGetPromptRequestImpl, ['prompts'], { keepCachedOnRefreshFailure: true }),
  'prompt',
);
const listPromptsWithPrincipal = withPrincipalServers(
  withModernLists(withCacheHints(handleListPromptsRequestImpl, false, 'prompts'), ['prompts']),
  'list',
);
const listResourcesWithPrincipal = withPrincipalServers(
  withModernLists(withCacheHints(handleListResourcesRequestImpl, false, 'resources'), ['resources']),
  'list',
);
const listResourceTemplatesWithPrincipal = withPrincipalServers(
  withModernLists(
    withCacheHints(handleListResourceTemplatesRequestImpl, false, 'resourceTemplates'),
    [],
  ),
  'list',
);
const readResourceWithPrincipal = withPrincipalServers(
  withModernLists(withCacheHints(handleReadResourceRequestImpl, true), ['resources']),
  'resource',
);

const listPromptsAuthorized = withContentPolicy(listPromptsWithPrincipal, 'prompt.discover');
const listResourcesAuthorized = withContentPolicy(listResourcesWithPrincipal, 'resource.discover');
const listResourceTemplatesAuthorized = withContentPolicy(
  listResourceTemplatesWithPrincipal,
  'resource.discover',
);
const getPromptAuthorized = withContentPolicy(getPromptWithPrincipal, 'prompt.get');
const readResourceAuthorized = withContentPolicy(readResourceWithPrincipal, 'resource.read');

export const handleListPromptsRequest: McpHandler = (request, extra) =>
  withReplicaServerScope(() => listPromptsAuthorized(request, extra));
export const handleListResourcesRequest: McpHandler = (request, extra) =>
  withReplicaServerScope(() => listResourcesAuthorized(request, extra));
export const handleListResourceTemplatesRequest: McpHandler = (request, extra) =>
  withReplicaServerScope(() => listResourceTemplatesAuthorized(request, extra));
export const handleGetPromptRequest: McpHandler = (request, extra) =>
  withReplicaServerScope(() => getPromptAuthorized(request, extra));
export const handleReadResourceRequest: McpHandler = (request, extra) =>
  withReplicaServerScope(() => readResourceAuthorized(request, extra));

export const resourceSubscriptions = new ResourceSubscriptionManager((name) =>
  getServerByName(name),
);

const downstreamServerSessionIds = new WeakMap<Server, string>();

const getDownstreamSessionId = (server: Server | undefined, sessionId?: string): string => {
  if (sessionId) return sessionId;
  if (!server) return '';
  let assigned = downstreamServerSessionIds.get(server);
  if (!assigned) {
    assigned = `server:${randomUUID()}`;
    downstreamServerSessionIds.set(server, assigned);
  }
  return assigned;
};

export interface SubscribeResourceOptions {
  uri: string;
  extra?: any;
  sessionId?: string;
  protocol: SubscriptionProtocol;
  /** Pin a derived event to the same server as the authorized resource read. */
  eventTarget?: { name: string; id: string; authorized: () => Promise<boolean> };
  downstreamSubscriptionId?: string | number;
  signal?: AbortSignal;
  deliver: (event: ResourceUpdateDelivery) => Promise<void> | void;
  onRevoked?: () => void;
}

export const subscribeResourceForClient = async (
  options: SubscribeResourceOptions,
): Promise<ResourceSubscriptionHandle> => {
  const { uri, protocol, downstreamSubscriptionId, signal, deliver, onRevoked } = options;
  const extra = options.extra ?? {};
  const sessionId = options.sessionId || extra.sessionId || '';
  const group = getMcpRequestGroup(extra);
  const lookupGroup = getGroupLookupName(group);
  const userContextService = UserContextService.getInstance();
  const requestContextService = RequestContextService.getInstance();
  const capturedUser = userContextService.getCurrentUser();
  const capturedRequestContext = requestContextService.getRequestContext();
  const subscriptionAuthRecheck = capturedRequestContext?.subscriptionAuthRecheck;
  const userExistedAtSubscribe = capturedUser?.username
    ? Boolean(await getUserDao().findByUsername(capturedUser.username))
    : false;
  const baseRequestContext = capturedRequestContext
    ? {
        ...capturedRequestContext,
        headers: {},
        authorizationMemo: undefined,
      }
    : undefined;

  const withFreshScope = async <T>(
    action: (liveUser: IUser | null) => Promise<T>,
  ): Promise<T | null> => {
    let recheckedUser = capturedUser;
    let allowedServerIds: readonly string[] | undefined;
    let allowedServerNames: readonly string[] | undefined;
    let freshRequestContext = baseRequestContext;

    if (subscriptionAuthRecheck) {
      const auth = await subscriptionAuthRecheck();
      if (!auth.valid) {
        return null;
      }
      recheckedUser = auth.user ?? null;
      allowedServerIds = auth.allowedServerIds;
      allowedServerNames = auth.allowedServerNames;
      if (freshRequestContext) {
        freshRequestContext = {
          ...freshRequestContext,
          username: auth.user?.username,
          keyId: auth.keyId,
          keyName: auth.keyName,
          keyKind: auth.kind,
          excludedServers: auth.excludedServerNames,
          hostedAuth: auth.hostedAuth,
          authMethod: auth.authMethod,
          verifiedActor: auth.verifiedActor,
          authorizationMemo: undefined,
        };
      }
    }

    let liveUser: IUser | null = recheckedUser ?? null;
    const authMethod = freshRequestContext?.authMethod;
    const shouldCheckLocalUser =
      liveUser?.username &&
      authMethod !== 'hosted_key' &&
      authMethod !== 'forward_auth' &&
      (liveUser as RequestPrincipal).credentialEligible !== false;
    if (shouldCheckLocalUser && liveUser) {
      const storedUser = await getUserDao().findByUsername(liveUser.username);
      if (storedUser) {
        if (storedUser.disabled) return null;
        liveUser = storedUser;
      } else if (
        userExistedAtSubscribe ||
        authMethod === 'dashboard_jwt' ||
        authMethod === 'better_auth' ||
        authMethod === 'oauth_server' ||
        authMethod === 'bearer_key_user'
      ) {
        return null;
      }
    }

    const execute = () =>
      withReplicaServerScope(async () => {
        if (lookupGroup) {
          const liveGroup = await findRouteGroup(lookupGroup);
          if (liveGroup && !canAccessGroupRoute(liveGroup, liveUser ?? undefined)) {
            return null;
          }
        }
        return action(liveUser);
      });

    const withKey = () => {
      if (allowedServerIds) {
        return withPersonalKeyServers(allowedServerIds, execute);
      }
      if (allowedServerNames) {
        return withKeyAllowedServers(allowedServerNames, execute, {
          suppressHubBuiltins: !group,
        });
      }
      return execute();
    };

    const withReq = () =>
      freshRequestContext
        ? requestContextService.runWithCustomRequestContext(freshRequestContext, withKey)
        : withKey();

    return userContextService.runWithContext(withReq, liveUser);
  };

  const resolveWithModernRefresh = withModernLists(
    async (_request, requestExtra) => resolveResourceSubscriptionTargetImpl(uri, requestExtra),
    ['resources'],
  );

  return withReplicaServerScope(async () => {
    const { filteredServerInfos: candidateServers } =
      await getFilteredServerInfosForGroup(lookupGroup);
    const personalCandidates = candidateServers.filter((info) =>
      hasPersonalAuthentication(info.config),
    );
    const leases = new Map<string, { info: ServerInfo; release: () => void | Promise<void> }>();
    let transferredLeaseName: string | undefined;
    let releaseWakeHold: (() => void) | undefined;
    let releaseLease: (() => void | Promise<void>) | undefined;

    try {
      if (personalCandidates.length > 0) {
        const user = userContextService.getCurrentUser() as RequestPrincipal | null;
        if (
          user?.username &&
          user.credentialEligible !== false &&
          requestContextService.getKeyKindContext() !== 'system'
        ) {
          await Promise.all(
            personalCandidates.map(async (info) => {
              try {
                const lease = await principalRuntimes.acquire(info.name, user, 'live');
                leases.set(info.name, lease);
              } catch {
                // Skip unconfigured or unauthorized personal servers so other
                // servers in the same group remain subscribable.
              }
            }),
          );
        }
      }

      const scoped = createRequestServerProjection(serverInfos);
      for (const [name, lease] of leases) {
        scoped.set(name, lease.info);
      }

      return await withRequestServers([...scoped.values()], async () => {
        const resolved = await resolveWithModernRefresh(
          { method: 'resources/subscribe', params: { uri } },
          extra,
        );
        if (resolved.status === 'not_found') {
          throw new ProtocolError(-32002, `Resource not found: ${uri}`, { uri });
        }
        if (resolved.status === 'unsupported') {
          throw new ProtocolError(
            -32601,
            `Resource subscriptions are not supported for resource: ${uri}`,
          );
        }

        const targetName = resolved.serverInfo.name;
        // withModernLists may resolve against a disposable passthrough discovery client;
        // always bind subscriptions to the canonical live runtime instead.
        const canonicalInfo =
          leases.get(targetName)?.info ??
          getRequestServers(serverInfos).find((info) => info.name === targetName) ??
          resolved.serverInfo;
        if (isRequestScopedTarget(canonicalInfo.config)) {
          throw new ProtocolError(
            -32601,
            `Resource subscriptions are not supported for resource: ${uri}`,
          );
        }

        const targetDefinition = await getServerDao().findById(targetName);
        const targetServerId = targetDefinition?.id;
        const eventTarget = options.eventTarget;
        if (eventTarget && (eventTarget.name !== targetName || eventTarget.id !== targetServerId)) {
          throw new ProtocolError(-32002, 'Resource not found');
        }
        let activeInfo = canonicalInfo;
        let isPersonalRuntime = false;

        if (hasPersonalAuthentication(activeInfo.config)) {
          const lease = leases.get(targetName);
          if (!lease) {
            throw new ProtocolError(-32002, `Resource not found: ${uri}`, { uri });
          }
          activeInfo = lease.info;
          releaseLease = lease.release;
          transferredLeaseName = targetName;
          isPersonalRuntime = true;
        } else if (activeInfo.config?.startOnDemand && !activeInfo.client) {
          releaseWakeHold = beginOnDemandToolCall(activeInfo);
          await ensureServerReady(activeInfo);
          activeInfo.lastUsedAt = Date.now();
        }

        if (!activeInfo.client?.getServerCapabilities?.()?.resources?.subscribe) {
          throw new ProtocolError(
            -32601,
            `Resource subscriptions are not supported for resource: ${uri}`,
          );
        }

        const authorizeDelivery = async (): Promise<boolean> => {
          const allowed = await withFreshScope(async (liveUser) => {
            const liveDefinition = await getServerDao().findById(targetName);
            if (liveDefinition) {
              if (liveDefinition.enabled === false) return false;
              if (targetServerId && liveDefinition.id && liveDefinition.id !== targetServerId) {
                return false;
              }
              const directAllowed =
                getDataService().filterData([liveDefinition], liveUser ?? undefined).length > 0;
              if (
                !directAllowed &&
                !(await authorizationService.canAccessServer(
                  'server.invoke',
                  liveDefinition,
                  liveUser ?? undefined,
                ))
              ) {
                return false;
              }
            } else if (targetServerId) {
              return false;
            }

            if (isPersonalRuntime) {
              const principal = liveUser as RequestPrincipal | null;
              if (
                !principal?.username ||
                principal.credentialEligible === false ||
                requestContextService.getKeyKindContext() === 'system'
              ) {
                return false;
              }
              let checkLease: { info: ServerInfo; release: () => void | Promise<void> } | undefined;
              try {
                checkLease = await principalRuntimes.acquire(targetName, principal, 'live');
              } catch {
                return false;
              }
              try {
                const checkScoped = createRequestServerProjection(serverInfos);
                checkScoped.set(targetName, checkLease.info);
                const check = await withRequestServers([...checkScoped.values()], () =>
                  resolveResourceSubscriptionTargetImpl(uri, extra),
                );
                return (
                  check.status === 'ok' &&
                  check.serverInfo.name === targetName &&
                  check.upstreamUri === resolved.upstreamUri &&
                  check.serverInfo.status === 'connected'
                );
              } finally {
                await checkLease.release();
              }
            }

            const check = await resolveResourceSubscriptionTargetImpl(uri, extra);
            return (
              check.status === 'ok' &&
              check.serverInfo.name === targetName &&
              check.upstreamUri === resolved.upstreamUri &&
              check.serverInfo.status === 'connected'
            );
          });
          return allowed === true;
        };

        const authorize = eventTarget
          ? async () => (await eventTarget.authorized()) && (await authorizeDelivery())
          : authorizeDelivery;
        if (eventTarget && (!(await authorize()) || signal?.aborted)) {
          throw new ProtocolError(-32002, 'Resource not found');
        }
        const leaseToTransfer = releaseLease;
        releaseLease = undefined;
        return await resourceSubscriptions.subscribe({
          id: randomUUID(),
          sessionId,
          serverName: targetName,
          serverInfo: activeInfo,
          downstreamUri: resolved.downstreamUri,
          upstreamUri: resolved.upstreamUri,
          protocol,
          downstreamSubscriptionId,
          isPersonalRuntime,
          acquireOnDemandHold: isPersonalRuntime ? undefined : beginOnDemandToolCall,
          releaseLease: leaseToTransfer,
          requestOptions: activeInfo.options,
          signal,
          authorizeDelivery: authorize,
          deliver,
          onRevoked,
        });
      });
    } catch (error) {
      await releaseLease?.();
      if (error instanceof ResourceSubscriptionUnsupportedError) {
        throw new ProtocolError(-32601, error.message);
      }
      throw error;
    } finally {
      releaseWakeHold?.();
      await Promise.all(
        [...leases.entries()]
          .filter(([name]) => name !== transferredLeaseName)
          .map(([, lease]) => Promise.resolve().then(() => lease.release())),
      );
    }
  });
};

export const handleSubscribeResourceRequest = async (
  request: any,
  extra: any,
  server?: Server,
) => {
  const uri = request?.params?.uri;
  if (typeof uri !== 'string' || !uri) {
    throw new ProtocolError(-32602, 'Invalid params: uri is required');
  }
  const sessionId = getDownstreamSessionId(server, extra?.sessionId);
  await subscribeResourceForClient({
    uri,
    extra,
    sessionId,
    protocol: 'legacy',
    signal: extra?.signal,
    deliver: async (event) => {
      if (!server) {
        throw new Error('Downstream MCP server is unavailable');
      }
      await server.sendResourceUpdated({
        uri: event.downstreamUri,
        ...(event.meta ? { _meta: event.meta } : {}),
      });
    },
  });
  return {};
};

export const handleUnsubscribeResourceRequest = async (
  request: any,
  extra: any,
  server?: Server,
) => {
  const uri = request?.params?.uri;
  if (typeof uri !== 'string' || !uri) {
    throw new ProtocolError(-32602, 'Invalid params: uri is required');
  }
  const sessionId = getDownstreamSessionId(server, extra?.sessionId);
  await resourceSubscriptions.unsubscribeBySessionAndUri(sessionId, uri);
  return {};
};

// Create McpServer instance
type CreateMcpServerOptions = {
  group?: string;
  instructions?: string;
  appendGroupSuffix?: boolean;
  skillsDelivery?: SkillsDeliveryMode;
  upstreamSkills?: UpstreamSkills;
  groupSkills?: GroupUpstreamSkills;
  resourcesSubscribe?: boolean;
};

export const createMcpServer = (
  name: string,
  version: string,
  options?: string | CreateMcpServerOptions,
): Server => {
  const normalizedOptions = typeof options === 'string' ? { group: options } : (options ?? {});
  // Determine server name based on routing type
  let serverName = name;

  if (normalizedOptions.group && normalizedOptions.appendGroupSuffix !== false) {
    // For createMcpServer we use sync approach since it's called synchronously
    // The actual group validation happens at request time
    serverName = `${name}_${normalizedOptions.group}_group`;
  }
  // If no group, use default name (global routing)

  const server = new Server(
    { name: serverName, version },
    {
      supportedProtocolVersions: LEGACY_PROTOCOL_VERSIONS,
      capabilities: {
        tools: { listChanged: true },
        prompts: { listChanged: true },
        resources: {
          listChanged: true,
          ...(normalizedOptions.resourcesSubscribe ? { subscribe: true } : {}),
        },
        ...MCP_APPS_CAPABILITIES,
        experimental: {
          ...MCP_APPS_CAPABILITIES.experimental,
          ...MCPHUB_INSTANCE_CAPABILITIES.experimental,
        },
      },
      ...(normalizedOptions.instructions !== undefined
        ? { instructions: normalizedOptions.instructions }
        : {}),
    },
  );
  server.setRequestHandler('tools/list', handleListToolsRequest);
  server.setRequestHandler('tools/call', handleCallToolRequest);
  server.setRequestHandler('prompts/get', handleGetPromptRequest);
  server.setRequestHandler('prompts/list', handleListPromptsRequest);
  server.setRequestHandler('resources/list', handleListResourcesRequest);
  server.setRequestHandler('resources/templates/list', handleListResourceTemplatesRequest);
  server.setRequestHandler('resources/subscribe', (request, extra) =>
    handleSubscribeResourceRequest(request, extra, server),
  );
  server.setRequestHandler('resources/unsubscribe', (request, extra) =>
    handleUnsubscribeResourceRequest(request, extra, server),
  );
  const previousOnClose = server.onclose;
  server.onclose = () => {
    void resourceSubscriptions.unsubscribeSession(getDownstreamSessionId(server));
    previousOnClose?.();
  };
  const { upstreamSkills: source, groupSkills } = normalizedOptions;
  const readWithUpstreamSkills =
    (
      read: (
        uri: string,
        readOrdinary: (scope?: OrdinaryReadScope) => Promise<any>,
      ) => Promise<any>,
    ): McpHandler =>
    async (request, extra) => {
      const { uri } = request.params;
      const readOrdinary = (scope?: OrdinaryReadScope) => {
        const readResource = () => handleReadResourceRequest(request, extra);
        if (!scope || (!scope.excluded.size && !scope.preferred)) return readResource();
        const { excluded, preferred } = scope;
        const allowed = getRequestServers(serverInfos).filter(({ name }) => !excluded.has(name));
        // The first server that lists the resource answers.
        return withRequestServers(
          [
            ...allowed.filter(({ name }) => name === preferred),
            ...allowed.filter(({ name }) => name !== preferred),
          ],
          readResource,
        );
      };
      const builtin = await getBuiltinResourceDao().findByUri(uri);
      if (builtin && (await isPublishedBuiltin(builtin, getMcpRequestGroup(extra))))
        return readOrdinary();
      return read(uri, readOrdinary);
    };
  if (source) {
    registerUpstreamSkillHandlers(server, source);
    server.setRequestHandler(
      'resources/read',
      readWithUpstreamSkills(async (uri, readOrdinary) => (await source.read(uri)) ?? readOrdinary()),
    );
  } else if (groupSkills || canServeNativeSkills(normalizedOptions.skillsDelivery)) {
    registerSkillHandlers(server, groupSkills);
    const readOther = groupSkills
      ? readWithUpstreamSkills(groupSkills.read)
      : handleReadResourceRequest;
    server.setRequestHandler('resources/read', (request, extra) =>
      isHostedSkillUri(request.params.uri)
        ? readHostedSkillResource(request.params.uri, groupSkills)
        : readOther(request, extra),
    );
  } else {
    server.setRequestHandler('resources/read', handleReadResourceRequest);
  }
  return server;
};

export const getFilteredServerInfosForGroup = async (
  group: string | undefined,
  options?: { requireClient?: boolean },
): Promise<FilteredGroupServersResult> => {
  // Resolve raw groups so legacy routing remains compatible, then enforce explicit visibility.
  let matchedGroup = false;
  let serverConfigs: IGroupServerConfig[] = [];
  let grantedServerNames: ReadonlySet<string> = new Set();
  if (group) {
    const foundGroup = await findRouteGroup(group);
    if (foundGroup) {
      matchedGroup = true;
      if (!canAccessGroupRoute(foundGroup)) {
        return { filteredServerInfos: [], serverConfigsByName: new Map() };
      }
      serverConfigs = normalizeGroupServers(foundGroup.servers || []);
      // A group grant is route-scoped. Dashboard previews and management APIs keep
      // their direct-visibility view.
      if (isActiveGroupRouteForGroup(foundGroup)) {
        grantedServerNames = await resolveGroupGrantedServerNames(foundGroup);
      }
    }
  }

  const serverNamesInGroup = new Set(serverConfigs.map((serverConfig) => serverConfig.name));
  const serverConfigsByName = new Map(
    serverConfigs.map((serverConfig) => [serverConfig.name, serverConfig] as const),
  );

  const directVisible = getVisibleServerInfos();
  const directVisibleNames = new Set(directVisible.map((serverInfo) => serverInfo.name));
  const candidates =
    matchedGroup && grantedServerNames.size > 0 ? getRequestServerPool() : directVisible;
  const filteredServerInfos: ServerInfo[] = [];
  for (const serverInfo of candidates) {
    if (serverInfo.enabled === false) continue;
    if (options?.requireClient && !serverInfo.client) continue;

    if (!group) {
      if (directVisibleNames.has(serverInfo.name)) filteredServerInfos.push(serverInfo);
      continue;
    }

    if (!matchedGroup) {
      if (directVisibleNames.has(serverInfo.name) && serverInfo.name === group) {
        filteredServerInfos.push(serverInfo);
      }
      continue;
    }

    if (
      serverNamesInGroup.has(serverInfo.name) &&
      (directVisibleNames.has(serverInfo.name) || grantedServerNames.has(serverInfo.name))
    ) {
      filteredServerInfos.push(serverInfo);
    }
  }

  return { filteredServerInfos, serverConfigsByName };
};

const getGroupServerConfig = async (
  group: string | undefined,
  serverName: string,
  serverConfig?: IGroupServerConfig,
) => {
  if (!group) {
    return undefined;
  }

  return serverConfig ?? getServerConfigInGroup(group, serverName, { raw: true });
};

// Filter tools based on group configuration
async function filterToolsByGroup(
  group: string | undefined,
  serverName: string,
  tools: Tool[],
  serverConfig?: IGroupServerConfig,
  options?: { skipPolicy?: boolean },
) {
  if (group) {
    const resolvedServerConfig = await getGroupServerConfig(group, serverName, serverConfig);
    if (
      resolvedServerConfig &&
      resolvedServerConfig.tools !== 'all' &&
      Array.isArray(resolvedServerConfig.tools)
    ) {
      // Filter tools based on group configuration
      const allowedToolNames = resolvedServerConfig.tools.map(
        (toolName: string) => `${serverName}${getNameSeparator()}${toolName}`,
      );
      tools = tools.filter((tool) => allowedToolNames.includes(tool.name));
    }
  }

  const hostedAuth = RequestContextService.getInstance().getHostedAuthContext();
  const hostedFiltered = filterHostedTools(hostedAuth, serverName, tools, getNameSeparator());
  if (options?.skipPolicy === true) {
    return hostedFiltered;
  }
  const policy = await getToolPolicy(getMcpRequestGroup() || group);
  return typeof policy.filterToolsAsync === 'function'
    ? policy.filterToolsAsync(serverName, hostedFiltered)
    : policy.filterTools(serverName, hostedFiltered);
}

const normalizePromptNameForGroup = (serverName: string, promptName: string) => {
  const prefix = `${serverName}${getNameSeparator()}`;
  return promptName.startsWith(prefix) ? promptName.substring(prefix.length) : promptName;
};

export async function filterPromptsByGroup(
  group: string | undefined,
  serverName: string,
  prompts: Array<{ name: string }>,
  serverConfig?: IGroupServerConfig,
) {
  if (group) {
    const resolvedServerConfig = await getGroupServerConfig(group, serverName, serverConfig);
    if (
      resolvedServerConfig &&
      resolvedServerConfig.prompts !== 'all' &&
      Array.isArray(resolvedServerConfig.prompts)
    ) {
      const allowedPromptNames = new Set(resolvedServerConfig.prompts);
      return prompts.filter((prompt) =>
        allowedPromptNames.has(normalizePromptNameForGroup(serverName, prompt.name)),
      );
    }
  }

  return prompts;
}

export async function filterResourcesByGroup(
  group: string | undefined,
  serverName: string,
  resources: Array<{ uri: string }>,
  serverConfig?: IGroupServerConfig,
) {
  if (group) {
    const resolvedServerConfig = await getGroupServerConfig(group, serverName, serverConfig);
    if (
      resolvedServerConfig &&
      resolvedServerConfig.resources !== 'all' &&
      Array.isArray(resolvedServerConfig.resources)
    ) {
      const allowedResources = new Set(resolvedServerConfig.resources);
      return resources.filter((resource) => allowedResources.has(resource.uri));
    }
  }

  return resources;
}

const resourceTemplateMatchesSelection = (uriTemplate: string, allowedResources: Set<string>) => {
  if (allowedResources.has(uriTemplate)) {
    return true;
  }

  const dynamicSegmentIndex = uriTemplate.search(/[{*]/);
  if (dynamicSegmentIndex === -1) {
    return false;
  }

  const staticPrefix = uriTemplate.slice(0, dynamicSegmentIndex);
  if (!staticPrefix) {
    return false;
  }

  for (const resourceUri of allowedResources) {
    if (resourceUri.startsWith(staticPrefix)) {
      return true;
    }
  }

  return false;
};

export async function filterResourceTemplatesByGroup<
  T extends { uriTemplate?: string; _meta?: Record<string, unknown> },
>(
  group: string | undefined,
  serverName: string,
  resourceTemplates: T[],
  serverConfig?: IGroupServerConfig,
): Promise<T[]> {
  if (group) {
    const resolvedServerConfig = await getGroupServerConfig(group, serverName, serverConfig);
    if (
      resolvedServerConfig &&
      resolvedServerConfig.resources !== 'all' &&
      Array.isArray(resolvedServerConfig.resources)
    ) {
      if (resolvedServerConfig.resources.length === 0) {
        return [];
      }

      const allowedResources = new Set(resolvedServerConfig.resources);
      return resourceTemplates.filter((resourceTemplate) => {
        if (typeof resourceTemplate.uriTemplate !== 'string') {
          return false;
        }

        return resourceTemplateMatchesSelection(resourceTemplate.uriTemplate, allowedResources);
      });
    }
  }

  return resourceTemplates;
}

/**
 * Wait (bounded) for a server's in-flight connect to settle.
 *
 * `reconnectServer` resolves as soon as the entry is published and the
 * handshake is fired; a caller that reports "restarted" must not treat that
 * as success. Returns whether the connect settled within the budget; the
 * caller still reads `status`/`error` to learn the outcome.
 */
export const waitForServerConnect = async (
  serverName: string,
  timeoutMs = 5000,
): Promise<boolean> => {
  const pending = getServerByName(serverName)?.connectingPromise;
  if (!pending) return true;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  const settled = pending.then(
    () => true,
    () => true,
  );
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};
