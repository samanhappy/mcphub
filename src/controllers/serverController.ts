import { getCredentialBindingDao } from '../dao/DaoFactory.js';
import { resolveBetterAuthRuntimeConfig } from '../services/betterAuthConfig.js';
import {
  getEnabledSsoProviderIds,
  isPasswordLoginLockArmed,
} from '../services/passwordLoginLock.js';
import { hasUsableSsoAdmin } from '../services/ssoAdminGuard.js';
import { parseEmailDomainList } from '../services/ssoEmailDomain.js';
import { UserAdminConflict, withUserAdminLock } from '../services/userService.js';

import { normalizeEmbeddingProvider } from '../utils/embeddingProvider.js';
import { withServerConfigLock } from '../services/serverConfigLock.js';
import { listAvailableUserGroupNames } from '../services/userGroupService.js';
import { presentServerValues, applyServerValueUpdates } from '../utils/serverValueVisibility.js';
import { validateToolPolicies } from '../utils/toolPolicy.js';
import {
  assertStagingConfigConsistent,
  normalizeFileStagingSettings,
  normalizeServerStaging,
  normalizeToolFileStaging,
  resolveFileStagingSettings,
} from '../utils/fileStagingConfig.js';
import { hasPersonalAuthentication } from '../utils/credentialTemplate.js';
import { matchesNamePattern } from '../utils/namePattern.js';
import { validateAllowedCidrs, validateFakeIpExceptions } from '../utils/ssrf.js';
import {
  credentialBindingEvents,
  copyCredentialBindings,
  deleteCredentialBindings,
} from '../services/credentialBindingService.js';
import { StdioOptionsError } from '../utils/stdioOptions.js';
import { CredentialBindingError } from '../utils/credentialTemplate.js';
import { isDeepStrictEqual } from 'node:util';
import { Request, Response } from 'express';
import { evaluateManagementPermission } from '../middlewares/managementPermission.js';
import { withDashboardContentContext } from './dashboardContentContext.js';
import {
  ApiResponse,
  BatchToggleToolsRequest,
  BatchToggleToolsResponse,
  AddServerRequest,
  McpSettings,
  BatchCreateServersRequest,
  BatchCreateServersResponse,
  BatchServerResult,
  ServerConfig,
  ServerInfo,
} from '../types/index.js';
import {
  getServersInfo,
  getServerToolsForPrincipal,
  addServer,
  addOrUpdateServer,
  removeServer,
  closeServer,
  getServerByName,
  notifyToolChanged,
  broadcastToolListChanged,
  broadcastPromptListChanged,
  broadcastResourceListChanged,
  syncToolEmbedding,
  toggleServerStatus,
  reconnectServer,
  waitForServerConnect,
  reinstallServer,
  updateServerInfoVisibility,
  updateServerInfoMetadata,
  updateServerInfoRoute,
  syncServerMetadataEmbedding,
  recheckRouteServer,
} from '../services/mcpService.js';
import { clearAllCaches } from '../utils/cacheUtils.js';
import { getRouteReferenceError, routesLast } from '../services/routeReferences.js';
import { enqueueServerCleanup, requestFullResync } from '../services/embeddingSyncScheduler.js';
import { createSafeJSON } from '../utils/serialization.js';
import appConfig, { expandEnvVars, getNameSeparator } from '../config/index.js';
import { pluginTokenHeader } from '../services/plugins/auth.js';
import { cloneDefaultOAuthServerConfig } from '../constants/oauthServerDefaults.js';
import {
  getBearerKeyDao,
  getGroupDao,
  getServerDao,
  getSystemConfigDao,
  getUserDao,
} from '../dao/DaoFactory.js';
import { migrateLegacySmartRoutingConfig } from '../dao/SystemConfigDao.js';
import { UserContextService } from '../services/userContextService.js';
import { authorizationService } from '../services/authorizationService.js';
import {
  presentServerForPrincipal,
  presentServerInfoForPrincipal,
} from '../services/serverConfigPresenter.js';
import { disconnectUpstreamOAuth } from '../services/upstreamOAuthDisconnectService.js';
import type { UpstreamOAuthDisconnectScope } from '../services/upstreamOAuthDisconnectService.js';
import {
  getOrStartSharedOAuthAuthorization,
  refreshSharedOAuthAfterReload,
} from '../services/sharedOAuthFlowService.js';
import { hasPersonalOAuth } from '../services/personalOAuthService.js';
import { getServerEnvironment } from '../services/serverConfigEnvironment.js';
import {
  applyStoredMetadataDocumentMarker,
  normalizeServerConfigForPersistence,
  normalizeServerTags,
  normalizeToolConfig,
  normalizeTagList,
} from '../utils/serverConfigPersistence.js';
import {
  hasConnectionRelevantChange,
  type ServerRecord,
} from '../utils/connectionRelevantConfig.js';
import {
  getPrivilegedServerConfigError,
  hasAdminOnlyServerConfig,
  isStdioServerConfig,
  ServerConfigValidationError,
} from '../utils/serverConfigValidation.js';
import { findRouteGroup } from '../utils/routeGroup.js';
import { validateServerName } from '../utils/serverNameValidation.js';
import { isSkillImportProxy } from '../services/proxy.js';
import {
  DEFAULT_BINARY_PAYLOAD_MAX_TOKENS,
  normalizeExcludedServers,
} from '../services/toolResultCompressionService.js';
import { normalizeOidcLogoutRedirectUrl } from '../utils/oidcLogoutRedirect.js';
import { runAfterTransactionCommit, withDatabaseSavepoint } from '../db/transactionContext.js';
import { respondAfterConfigurationCommit } from '../middlewares/replicaConfig.js';
import { normalizeAuditRetentionDays, recordAuditEvent } from '../services/auditService.js';

const NO_USABLE_SSO_ADMIN_MESSAGE =
  'This change would leave no administrator who can sign in with SSO while password login is disabled';

const SERVER_AUDIT_FIELDS = new Set([
  'name',
  'type',
  'url',
  'command',
  'args',
  'env',
  'headers',
  'passthroughHeaders',
  'enabled',
  'description',
  'tags',
  'repositoryUrl',
  'documentationUrl',
  'options',
  'oauth',
  'openapi',
  'graphql',
  'route',
  'proxy',
  'credentialTemplate',
  'proxySkills',
  'protocolNegotiation',
  'enableKeepAlive',
  'keepAliveInterval',
  'startOnDemand',
  'idleTimeoutMs',
  'perSessionClient',
  'visibility',
  'sharedWithUsers',
  'sharedWithUserGroups',
  'allowGroupGrants',
  'staging',
  'tools',
  'prompts',
  'resources',
]);

const SYSTEM_CONFIG_AUDIT_FIELDS = new Set([
  'dashboardName',
  'normalizeToolNames',
  'nameSeparator',
  'enableSessionRebuild',
  'routing',
  'install',
  'smartRouting',
  'toolResultCompression',
  'oauth',
  'oauthServer',
  'auth',
  'discovery',
  'activityLog',
  'audit.retentionDays',
  'fileStaging',
  'network',
  'toolPolicies',
  'adminMcp',
]);
import { setCachedSystemConfig } from '../utils/systemConfigCache.js';
import { resolveAdminMcpSettings } from '../services/adminMcp/settings.js';
import {
  getDefaultInstallBaseUrl,
  resolveInstallBaseUrl,
  withResolvedInstallBaseUrl,
} from '../utils/installBaseUrl.js';
import {
  getSmartRoutingConfig,
  parseBooleanEnvVar,
  parseFullSchemaTopN,
  parseSimilarityThreshold,
  parseToolDefinitionFields,
} from '../utils/smartRouting.js';
import { TOOL_DEFINITION_FIELDS } from '../constants/smartRoutingDefaults.js';
import {
  CODE_MODE_LIMIT_BOUNDS,
  normalizeCodeModeConfig,
  parseCodeModeInteger,
  type CodeModeNumericField,
} from '../services/codeMode/types.js';
import { previewOpenApiToolStats } from '../services/openApiToolStatsService.js';
import { previewGraphQLToolStats } from '../services/graphqlToolStatsService.js';
import { logger } from '../utils/logger.js';
import { isValidJsonBodyLimit } from '../utils/bearerAuth.js';
import { maskBearerKey } from '../utils/bearerKeyToken.js';
import { findToolConfig, findToolConfigKey, resolveRuntimeToolName } from '../utils/toolConfig.js';

// Runtime names of a connected server's tools, to resolve which tool a request means
const liveToolNames = (serverName: string): string[] =>
  (getServerByName(serverName)?.tools ?? []).map((tool) => tool.name);

type DescribableConfig = Record<
  string,
  { enabled: boolean; description?: string; hiddenParams?: string[] }
>;

type RequestUser = {
  username: string;
  isAdmin?: boolean;
  allowStdioInstall?: boolean;
};

const getRequestUser = (req: Request): RequestUser | null => {
  return ((req as any).user as RequestUser | undefined) || null;
};

const canAccessServer = (user: RequestUser | null, server: ServerRecord): boolean => {
  if (!user) {
    return false;
  }

  if (user.isAdmin) {
    return true;
  }

  return server.owner === user.username;
};

const loadAuthorizedServer = async (
  req: Request,
  res: Response,
  serverName: string,
): Promise<ServerRecord | null> => {
  const serverDao = getServerDao();
  const server = await serverDao.findById(serverName);

  if (!server) {
    res.status(404).json({
      success: false,
      message: 'Server not found',
    });
    return null;
  }

  if (!canAccessServer(getRequestUser(req), server)) {
    res.status(403).json({
      success: false,
      message: 'Forbidden',
    });
    return null;
  }

  return server;
};

// Tool, prompt and resource settings change what is exposed, not how upstream
// servers connect, so their handlers only broadcast. The unscoped
// notifyToolChanged() would re-initialize every enabled server that is not
// connected and re-spawn its stdio process. See #938 and #1426.
const broadcastPromptSettingsChanged = (): void => {
  broadcastToolListChanged();
  broadcastPromptListChanged();
};

const broadcastResourceSettingsChanged = (): void => {
  broadcastToolListChanged();
  broadcastResourceListChanged();
};

const ensureNonAdminCanManageConfig = (
  req: Request,
  res: Response,
  config: ServerConfig,
): boolean => {
  const currentUser = getRequestUser(req);
  const denialMessage = getPrivilegedServerConfigError(config, currentUser, 'manage');
  if (denialMessage) {
    res.status(403).json({
      success: false,
      message: denialMessage,
    });
    return false;
  }

  return true;
};

const assignServerOwner = (req: Request, config: ServerConfig, existing?: ServerConfig): void => {
  const currentUser = getRequestUser(req);
  delete config.requiresStdioOwnerGrant;
  if (isStdioServerConfig(config) || existing?.requiresStdioOwnerGrant === true) {
    config.requiresStdioOwnerGrant =
      isStdioServerConfig(config) && Boolean(currentUser && !currentUser.isAdmin);
  }
  if (!currentUser) {
    return;
  }

  if (currentUser.isAdmin) {
    config.owner = config.owner || existing?.owner || currentUser.username;
    return;
  }

  config.owner = currentUser.username;
};

const clearDescriptionOverride = (
  items: DescribableConfig,
  itemName: string,
): DescribableConfig => {
  const nextItems = { ...items };
  const itemConfig = nextItems[itemName];

  if (!itemConfig) {
    return nextItems;
  }

  const { description: _description, ...remainingConfig } = itemConfig;

  // Keep the entry while it still says something: a disable or hidden parameters.
  if (
    remainingConfig.enabled === false ||
    Object.keys(remainingConfig).some((key) => key !== 'enabled')
  ) {
    nextItems[itemName] = remainingConfig;
  } else {
    delete nextItems[itemName];
  }

  return nextItems;
};

/**
 * Parse an optional pagination query value. Missing or empty values keep the
 * fallback. A provided value must be a positive safe integer string so inputs
 * like `2abc`, `1.5`, `0`, or repeated query arrays are rejected with 400.
 */
const parsePaginationQuery = (raw: unknown, fallback: number | undefined): number | null | undefined => {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return null;
  }
  return parsed;
};

export const getAllServers = async (req: Request, res: Response): Promise<void> => {
  try {
    // Parse pagination parameters from query string
    const page = parsePaginationQuery(req.query.page, 1);
    const limit = parsePaginationQuery(req.query.limit, undefined);

    // Validate pagination parameters
    if (page === null || page === undefined) {
      res.status(400).json({
        success: false,
        message: 'Page number must be greater than 0',
      });
      return;
    }

    if (limit !== undefined && (limit === null || limit > 1000)) {
      res.status(400).json({
        success: false,
        message: 'Limit must be between 1 and 1000',
      });
      return;
    }

    // Get current user for filtering
    const currentUser = UserContextService.getInstance().getCurrentUser();
    const isAdmin = !currentUser || currentUser.isAdmin;
    const canListResources = await evaluateManagementPermission(req, 'resource.list');
    const listServers = (page?: number, limit?: number) =>
      canListResources
        ? withDashboardContentContext(req, () =>
            getServersInfo(page, limit, currentUser, undefined, {
              preferIdleCatalog: true,
              includeResourceTemplateCount: true,
            }),
          )
        : getServersInfo(page, limit, currentUser, undefined, { preferIdleCatalog: true });

    // Get servers info with pagination if limit is specified
    let serversInfo: Omit<ServerInfo, 'client' | 'transport'>[];
    let allServers: Omit<ServerInfo, 'client' | 'transport'>[] | undefined;
    let pagination = undefined;

    if (limit !== undefined) {
      // Use DAO layer pagination with proper filtering
      const serverDao = getServerDao();
      const paginatedResult = isAdmin
        ? await serverDao.findAllPaginated(page, limit)
        : await serverDao.findVisibleToUserPaginated(currentUser!.username, page, limit);

      // Get runtime info for paginated servers
      serversInfo = await listServers(page, limit);
      allServers = await listServers();

      pagination = {
        page: paginatedResult.page,
        limit: paginatedResult.limit,
        total: paginatedResult.total,
        totalPages: paginatedResult.totalPages,
        hasNextPage: paginatedResult.page < paginatedResult.totalPages,
        hasPrevPage: paginatedResult.page > 1,
      };
    } else {
      // No pagination, get all servers (will be filtered by mcpService)
      serversInfo = await listServers();
    }

    // #1036 Phase 1: withhold OAuth session-recovery fields from principals
    // who may not read the full server configuration (defense in depth; the
    // config block on list entries is already narrowed to safe metadata).
    const presentedServersInfo = serversInfo.map((info) =>
      presentServerInfoForPrincipal(info, currentUser),
    );
    const presentedAllServers = allServers?.map((info) =>
      presentServerInfoForPrincipal(info, currentUser),
    );

    const response: ApiResponse & {
      pagination?: typeof pagination;
      allServers?: Omit<ServerInfo, 'client' | 'transport'>[];
    } = {
      success: true,
      data: createSafeJSON(presentedServersInfo),
      ...(presentedAllServers && { allServers: createSafeJSON(presentedAllServers) }),
      ...(pagination && { pagination }),
    };
    res.json(response);
  } catch (error) {
    logger.error('Failed to get servers information:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get servers information',
    });
  }
};

export const getServerShareCandidates = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.params;
    const server = await loadAuthorizedServer(req, res, name);
    if (!server) {
      return;
    }

    const users = await getUserDao().findAll();
    // Treat a missing/empty owner as 'admin' so the candidate list is
    // consistent before and after the first edit (which assigns the owner).
    const effectiveOwner = server.owner?.trim() || 'admin';
    const usernames = users
      .map((user) => user.username)
      .filter((username) => username !== effectiveOwner)
      .sort((left, right) => left.localeCompare(right));

    const userGroups = await listAvailableUserGroupNames();
    res.json({
      success: true,
      data: usernames,
      userGroups,
    });
  } catch (error) {
    logger.error('Failed to get server share candidates:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get server share candidates',
    });
  }
};

export const getAllSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    // Issue #1769: this endpoint used to ship password hashes, OAuth client
    // secrets, raw OAuth tokens and per-user configs to any admin browser tab,
    // extension or proxy. None of them has a dashboard consumer — oauthClients
    // has none at all, and /users already serves the password-free projection —
    // so they are not read here anymore instead of being masked downstream.
    const [servers, users, groups, systemConfigResult, bearerKeys] = await Promise.all([
      getServerDao().findAll(),
      getUserDao().findAll(),
      getGroupDao().findAll(),
      getSystemConfigDao().get(),
      getBearerKeyDao().findAll(),
    ]);

    // Convert servers array to mcpServers map format
    const mcpServers: McpSettings['mcpServers'] = {};
    for (const server of servers) {
      const { name, ...config } = server;
      mcpServers[name] = presentServerValues(config);
    }

    const systemConfig = systemConfigResult || {};

    // Ensure smart routing config has DB URL set if environment variable is present
    const dbUrlEnv = process.env.DB_URL || '';
    // Runtime enablement (getSmartRoutingConfig) always lets SMART_ROUTING_ENABLED /
    // ENABLE_SMART_ROUTING override the stored setting — the dashboard must reflect
    // that same precedence, or an env-only deployment (our own Docker quick start)
    // shows "Inactive" here while smart routing is actually live end-to-end.
    // Mirrors getConfigValue's own precedence: try each var in order, skipping
    // unset/blank ones — an empty string must fall through to the next
    // candidate (and ultimately the DB value) rather than being parsed as
    // "false", or SMART_ROUTING_ENABLED="" would silently override a DB `true`.
    const smartRoutingEnabledRaw = [
      process.env.SMART_ROUTING_ENABLED,
      process.env.ENABLE_SMART_ROUTING,
    ].find((raw) => raw !== undefined && raw.trim() !== '');
    const smartRoutingEnabledFromEnv =
      smartRoutingEnabledRaw !== undefined ? parseBooleanEnvVar(smartRoutingEnabledRaw) : undefined;
    if (!systemConfig.smartRouting) {
      systemConfig.smartRouting = {
        enabled: smartRoutingEnabledFromEnv ?? false,
        dbUrl: dbUrlEnv ? '${DB_URL}' : '',
        llmProviderBaseUrl: '',
        llmProviderApiKey: '',
        embeddingModel: '',
      };
    } else {
      if (smartRoutingEnabledFromEnv !== undefined) {
        systemConfig.smartRouting.enabled = smartRoutingEnabledFromEnv;
      }
      if (!systemConfig.smartRouting.dbUrl) {
        systemConfig.smartRouting.dbUrl = dbUrlEnv ? '${DB_URL}' : '';
      }
    }

    // Same idea one level down (issue #642): an env var silently outranks the
    // value the user typed into the dashboard — e.g. a stale OPENAI_API_KEY in
    // .env shadows a freshly pasted valid key, and embeddings fail with 401 while
    // the form happily shows the new key. Reuse getSmartRoutingConfig() so the
    // field→env-var mapping lives in exactly one place instead of being repeated
    // here; this endpoint is admin-only and low-traffic, so the extra DAO read is
    // not worth optimising away.
    const effectiveSmartRoutingConfig = await getSmartRoutingConfig();
    const smartRoutingEnvOverriddenFields = effectiveSmartRoutingConfig.envOverriddenFields ?? [];

    if (!systemConfig.toolResultCompression) {
      systemConfig.toolResultCompression = {
        enabled: false,
        minTokens: 2000,
        maxOutputTokens: 1200,
        strategy: 'auto',
        binaryPayloadMaxTokens: DEFAULT_BINARY_PAYLOAD_MAX_TOKENS,
        excludedServers: [],
      };
    }

    const baseUrlConfigured = Boolean(resolveInstallBaseUrl(systemConfig));
    const systemConfigWithFallback = withResolvedInstallBaseUrl(
      {
        ...systemConfig,
        // Response-only copy: `envOverriddenFields` is display metadata, not part
        // of the persisted schema. The file-backed DAO returns its cached settings
        // object by reference, so attaching the field to systemConfig.smartRouting
        // directly would leak it into mcp_settings.json on the next write.
        ...(systemConfig.smartRouting
          ? {
              smartRouting: {
                ...systemConfig.smartRouting,
                ...(smartRoutingEnvOverriddenFields.some(
                  ({ field }) => field === 'embeddingProvider',
                )
                  ? { embeddingProvider: effectiveSmartRoutingConfig.embeddingProvider }
                  : {}),
                ...(smartRoutingEnvOverriddenFields.some(({ field }) => field === 'embeddingModel')
                  ? { embeddingModel: effectiveSmartRoutingConfig.embeddingModel }
                  : {}),
                googleCloudProject: effectiveSmartRoutingConfig.googleCloudProject,
                googleCloudLocation: effectiveSmartRoutingConfig.googleCloudLocation,
                codeMode: normalizeCodeModeConfig(
                  systemConfig.smartRouting.codeMode ?? effectiveSmartRoutingConfig.codeMode,
                ),
                envOverriddenFields: smartRoutingEnvOverriddenFields,
              },
            }
          : {}),
      },
      getDefaultInstallBaseUrl({
        requestOrigin: req.get?.('host') ? `${req.protocol}://${req.get('host')}` : undefined,
        basePath: appConfig.basePath,
      }),
    );
    const systemConfigForResponse = {
      ...systemConfigWithFallback,
      install: {
        ...systemConfigWithFallback.install,
        baseUrlConfigured,
      },
    };

    const settings: McpSettings = {
      // McpSettings.users is the persisted shape (password required); this
      // response never carries it. ponytail: local cast — split the response
      // type out of McpSettings if another caller needs the distinction.
      users: users.map(({ password: _password, ...user }) => user) as McpSettings['users'],
      mcpServers,
      groups,
      systemConfig: {
        ...systemConfigForResponse,
        // Effective values: the dashboard shows what the endpoint does, including
        // an environment override or hosted mode.
        adminMcp: resolveAdminMcpSettings(systemConfig),
      },
      bearerKeys: bearerKeys.map(({ tokenHash, tokenPrefix, ...key }) => ({
        ...key,
        kind: key.kind ?? 'system',
        token: maskBearerKey({ token: key.token, tokenPrefix }),
      })),
    };

    const response: ApiResponse = {
      success: true,
      data: createSafeJSON(
        (req as any).user?.isAdmin
          ? settings
          : {
              mcpServers: {},
              systemConfig: {
                install: {
                  baseUrl: systemConfigForResponse.install?.baseUrl,
                  marketplaceOAuth: pluginTokenHeader(systemConfig) === undefined,
                  baseUrlConfigured: systemConfigForResponse.install?.baseUrlConfigured === true,
                  allowUserSkillImport:
                    systemConfigForResponse.install?.allowUserSkillImport === true,
                },
              },
              bearerKeys: settings.bearerKeys?.filter(
                (key) => key.kind === 'user' && key.owner === getRequestUser(req)?.username,
              ),
            },
      ),
    };
    res.json(response);
  } catch (error) {
    logger.error('Failed to get server settings:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get server settings',
    });
  }
};

/**
 * Preview the tool list an OpenAPI import would generate, without persisting
 * anything (#1082). Large specs can silently produce a tools/list that does
 * not fit in a model's context window; this endpoint lets the form surface
 * the numbers at the point of confirming the import.
 */
export const previewOpenApiToolStatsHandler = async (
  req: Request,
  res: Response,
): Promise<void> => {
  let usedSavedValues = false;
  try {
    const { config, serverName } = req.body as AddServerRequest & { serverName?: string };
    if (!config || typeof config !== 'object') {
      res.status(400).json({
        success: false,
        message: 'Server configuration is required',
      });
      return;
    }

    let input = config;
    if (serverName && typeof serverName === 'string' && config.openapi?.url) {
      const stored = await loadAuthorizedServer(req, res, serverName);
      if (!stored || !ensureNonAdminCanManageConfig(req, res, stored)) return;
      // Saved headers may be used to preview the existing spec URL. A new URL
      // receives only values explicitly supplied for that preview.
      if (stored.openapi?.url === config.openapi.url) {
        usedSavedValues = true;
        input = applyServerValueUpdates(config, stored);
      }
    }
    const normalizedConfig = normalizeServerConfigForPersistence(input);

    if (!normalizedConfig.openapi?.url && !normalizedConfig.openapi?.schema) {
      res.status(400).json({
        success: false,
        message: 'OpenAPI specification URL or schema is required',
      });
      return;
    }

    // Assign the requesting user as owner so initialize()'s admin check (and
    // therefore the internal-network SSRF allowance) matches what a real
    // add-server request would produce for the same caller.
    assignServerOwner(req, normalizedConfig);

    const stats = await previewOpenApiToolStats(normalizedConfig);
    res.json({ success: true, data: stats });
  } catch (error) {
    if (!usedSavedValues) logger.warn('Failed to preview OpenAPI tool stats:', error);
    res.status(400).json({
      success: false,
      message:
        !usedSavedValues && error instanceof Error
          ? error.message
          : 'Failed to analyze OpenAPI specification',
    });
  }
};

/**
 * Preview the tool list a GraphQL import would generate, without persisting
 * anything (#1657). The schema and every operation are validated here, so a
 * mutation, a subscription or an operation that does not match the schema is
 * reported before the server is saved.
 */
export const previewGraphQLToolStatsHandler = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { config } = req.body as AddServerRequest;
    if (!config || typeof config !== 'object') {
      res.status(400).json({
        success: false,
        message: 'Server configuration is required',
      });
      return;
    }

    const normalizedConfig = normalizeServerConfigForPersistence(config);

    if (!normalizedConfig.graphql) {
      res.status(400).json({
        success: false,
        message: 'GraphQL configuration is required',
      });
      return;
    }

    // Assign the requesting user as owner so initialize()'s admin check (and
    // therefore local-file access and the internal-network SSRF allowance)
    // matches what a real add-server request would produce for the same caller.
    assignServerOwner(req, normalizedConfig);

    const stats = await previewGraphQLToolStats(normalizedConfig);
    res.json({ success: true, data: stats });
  } catch (error) {
    logger.warn('Failed to preview GraphQL tool stats:', error);
    res.status(400).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to analyze GraphQL operations',
    });
  }
};

export const createServer = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, config } = req.body as AddServerRequest;
    const nameValidation = validateServerName(name);
    if (!nameValidation.valid) {
      res.status(400).json({
        success: false,
        message: nameValidation.message,
      });
      return;
    }
    const serverName = nameValidation.normalized as string;

    if (!config || typeof config !== 'object') {
      res.status(400).json({
        success: false,
        message: 'Server configuration is required',
      });
      return;
    }

    const normalizedConfig = normalizeServerConfigForPersistence(config);

    if (
      !normalizedConfig.url &&
      !normalizedConfig.openapi?.url &&
      !normalizedConfig.openapi?.schema &&
      !normalizedConfig.graphql &&
      !normalizedConfig.route &&
      !normalizedConfig.command
    ) {
      res.status(400).json({
        success: false,
        message:
          'Server configuration must include either a URL, OpenAPI specification URL or schema, GraphQL configuration, route configuration, or command',
      });
      return;
    }

    // Validate the server type if specified
    if (
      normalizedConfig.type &&
      !['stdio', 'sse', 'streamable-http', 'openapi', 'graphql', 'route'].includes(
        normalizedConfig.type,
      )
    ) {
      res.status(400).json({
        success: false,
        message: 'Server type must be one of: stdio, sse, streamable-http, openapi, graphql, route',
      });
      return;
    }

    if (normalizedConfig.type === 'route') {
      const routeRefError = await validateRouteServerReferences(
        name,
        normalizedConfig,
        getRequestUser(req),
      );
      if (routeRefError) {
        res.status(400).json({
          success: false,
          message: routeRefError,
        });
        return;
      }
    }

    // Validate that URL is provided for sse, streamable-http and graphql types
    if (
      (normalizedConfig.type === 'sse' ||
        normalizedConfig.type === 'streamable-http' ||
        normalizedConfig.type === 'graphql') &&
      !normalizedConfig.url
    ) {
      res.status(400).json({
        success: false,
        message: `URL is required for ${normalizedConfig.type} server type`,
      });
      return;
    }

    // Validate that OpenAPI specification URL or schema is provided for openapi type
    if (
      normalizedConfig.type === 'openapi' &&
      !normalizedConfig.openapi?.url &&
      !normalizedConfig.openapi?.schema
    ) {
      res.status(400).json({
        success: false,
        message: 'OpenAPI specification URL or schema is required for openapi server type',
      });
      return;
    }

    // Validate headers if provided
    if (normalizedConfig.headers && typeof normalizedConfig.headers !== 'object') {
      res.status(400).json({
        success: false,
        message: 'Headers must be an object',
      });
      return;
    }

    // Validate that headers are only used with sse, streamable-http, and openapi types
    if (normalizedConfig.headers && normalizedConfig.type === 'stdio') {
      res.status(400).json({
        success: false,
        message: 'Headers are not supported for stdio server type',
      });
      return;
    }

    if (!ensureNonAdminCanManageConfig(req, res, normalizedConfig)) {
      return;
    }

    // Set default keep-alive interval for SSE servers if not specified
    if (
      (normalizedConfig.type === 'sse' || (!normalizedConfig.type && normalizedConfig.url)) &&
      !normalizedConfig.keepAliveInterval
    ) {
      normalizedConfig.keepAliveInterval = 60000; // Default 60 seconds for SSE servers
    }

    assignServerOwner(req, normalizedConfig);

    const result = await addServer(serverName, normalizedConfig);
    if (result.success) {
      await recordAuditEvent(req, {
        action: 'server.create',
        targetType: 'server',
        targetId: serverName,
        changedFields: Object.keys(config),
        changedFieldAllowlist: SERVER_AUDIT_FIELDS,
      });
      await runAfterTransactionCommit(() => {
        notifyToolChanged(serverName, { reportEmbeddingProgress: true }).catch((error) => {
          logger.error('Failed to trigger embedding sync for created server:', error);
        });
      });
      res.json({
        success: true,
        message: 'Server added successfully',
      });
    } else {
      res.status(400).json({
        success: false,
        message: result.message || 'Failed to add server',
      });
    }
  } catch (error) {
    res
      .status(
        error instanceof CredentialBindingError ||
          error instanceof StdioOptionsError ||
          error instanceof ServerConfigValidationError
          ? 400
          : 500,
      )
      .json({
        success: false,
        message:
          error instanceof CredentialBindingError ||
          error instanceof StdioOptionsError ||
          error instanceof ServerConfigValidationError
            ? error.message
            : 'Internal server error',
      });
  }
};

// Batch create servers - validates and creates multiple servers in one request
export const batchCreateServers = async (req: Request, res: Response): Promise<void> => {
  try {
    const { servers } = req.body as BatchCreateServersRequest;

    // Validate request body
    if (!servers || !Array.isArray(servers)) {
      res.status(400).json({
        success: false,
        message: 'Request body must contain a "servers" array',
      });
      return;
    }

    if (servers.length === 0) {
      res.status(400).json({
        success: false,
        message: 'Servers array cannot be empty',
      });
      return;
    }

    // Helper function to validate a single server configuration
    const validateServerConfig = (
      name: string,
      config: ServerConfig,
    ): { valid: boolean; message?: string; normalizedName?: string } => {
      const nameValidation = validateServerName(name);
      if (!nameValidation.valid) {
        return { valid: false, message: nameValidation.message };
      }

      if (!config || typeof config !== 'object') {
        return { valid: false, message: 'Server configuration is required and must be an object' };
      }

      const normalizedConfig = normalizeServerConfigForPersistence(config);

      if (
        !normalizedConfig.url &&
        !normalizedConfig.openapi?.url &&
        !normalizedConfig.openapi?.schema &&
        !normalizedConfig.graphql &&
        !normalizedConfig.route &&
        !normalizedConfig.command
      ) {
        return {
          valid: false,
          message:
            'Server configuration must include either a URL, OpenAPI specification URL or schema, GraphQL configuration, route configuration, or command',
        };
      }

      // Validate server type if specified
      if (
        normalizedConfig.type &&
        !['stdio', 'sse', 'streamable-http', 'openapi', 'graphql', 'route'].includes(
          normalizedConfig.type,
        )
      ) {
        return {
          valid: false,
          message: 'Server type must be one of: stdio, sse, streamable-http, openapi, graphql, route',
        };
      }

      // Validate URL is provided for sse, streamable-http and graphql types
      if (
        (normalizedConfig.type === 'sse' ||
          normalizedConfig.type === 'streamable-http' ||
          normalizedConfig.type === 'graphql') &&
        !normalizedConfig.url
      ) {
        return {
          valid: false,
          message: `URL is required for ${normalizedConfig.type} server type`,
        };
      }

      // Validate OpenAPI specification URL or schema is provided for openapi type
      if (
        normalizedConfig.type === 'openapi' &&
        !normalizedConfig.openapi?.url &&
        !normalizedConfig.openapi?.schema
      ) {
        return {
          valid: false,
          message: 'OpenAPI specification URL or schema is required for openapi server type',
        };
      }

      // Validate headers if provided
      if (normalizedConfig.headers && typeof normalizedConfig.headers !== 'object') {
        return { valid: false, message: 'Headers must be an object' };
      }

      // Validate that headers are only used with sse, streamable-http, and openapi types
      if (normalizedConfig.headers && normalizedConfig.type === 'stdio') {
        return { valid: false, message: 'Headers are not supported for stdio server type' };
      }

      return { valid: true, normalizedName: nameValidation.normalized };
    };

    // Process each server
    const results: BatchServerResult[] = [];
    let successCount = 0;
    let failureCount = 0;

    // Get current user for owner field
    const currentUser = getRequestUser(req);
    const defaultOwner = currentUser?.username || 'admin';

    // Each entry yields one result, reported in the order of the request below.
    const entries = routesLast(
      (servers as unknown[]).map((server, index) => ({ server, index })),
      ({ server }) => (server as AddServerRequest | null)?.config,
    );
    for (const { server } of entries) {
      // Report a null or non-object entry as a failed item instead of throwing,
      // which would answer 500 for the whole batch.
      if (!server || typeof server !== 'object' || Array.isArray(server)) {
        results.push({
          name: 'unknown',
          success: false,
          message: 'Server entry must be an object',
        });
        failureCount++;
        continue;
      }
      const { name, config } = server as AddServerRequest;

      // Validate server configuration
      let validation: ReturnType<typeof validateServerConfig>;
      try {
        validation = validateServerConfig(name, config);
      } catch (error) {
        if (
          !(error instanceof StdioOptionsError) &&
          !(error instanceof ServerConfigValidationError)
        )
          throw error;
        validation = { valid: false, message: error.message };
      }
      if (!validation.valid) {
        results.push({
          name: name || 'unknown',
          success: false,
          message: validation.message,
        });
        failureCount++;
        continue;
      }

      const serverName = validation.normalizedName ?? name;

      try {
        // Set default keep-alive interval for SSE servers if not specified
        const normalizedConfig = normalizeServerConfigForPersistence(config);

        if (
          (normalizedConfig.type === 'sse' || (!normalizedConfig.type && normalizedConfig.url)) &&
          !normalizedConfig.keepAliveInterval
        ) {
          normalizedConfig.keepAliveInterval = 60000; // Default 60 seconds for SSE servers
        }

        const privilegeError = getPrivilegedServerConfigError(
          normalizedConfig,
          currentUser,
          'manage',
        );
        if (privilegeError) {
          results.push({
            name: serverName,
            success: false,
            message: privilegeError,
          });
          failureCount++;
          continue;
        }

        if (normalizedConfig.type === 'route') {
          const routeRefError = await validateRouteServerReferences(
            serverName,
            normalizedConfig,
            currentUser,
          );
          if (routeRefError) {
            results.push({
              name: serverName,
              success: false,
              message: routeRefError,
            });
            failureCount++;
            continue;
          }
        }

        assignServerOwner(req, normalizedConfig);
        normalizedConfig.owner ??= defaultOwner;

        // Attempt to add server
        const result = await withDatabaseSavepoint(() => addServer(serverName, normalizedConfig));
        if (result.success) {
          results.push({
            name: serverName,
            success: true,
          });
          successCount++;
        } else {
          results.push({
            name: serverName,
            success: false,
            message: result.message || 'Failed to add server',
          });
          failureCount++;
        }
      } catch (error) {
        results.push({
          name: serverName,
          success: false,
          message: error instanceof Error ? error.message : 'Internal server error',
        });
        failureCount++;
      }
    }

    // Prepare response
    const response: ApiResponse<BatchCreateServersResponse> = {
      success: successCount > 0, // Success if at least one server was created
      data: {
        success: successCount > 0,
        successCount,
        failureCount,
        results: entries
          .map(({ index }, position) => ({ index, result: results[position] }))
          .sort((a, b) => a.index - b.index)
          .map(({ result }) => result),
      },
    };

    const successfulServerNames = results
      .filter(
        (result): result is BatchServerResult & { name: string; success: true } => result.success,
      )
      .map((result) => result.name);

    if (successfulServerNames.length > 0) {
      await recordAuditEvent(req, {
        action: 'server.batch_create',
        targetType: 'server',
        targetId: 'batch',
        detail: {
          count: successfulServerNames.length,
          targetIds: successfulServerNames,
          skippedCount: failureCount,
        },
      });
      await runAfterTransactionCommit(() => {
        Promise.all(
          successfulServerNames.map((serverName) =>
            notifyToolChanged(serverName, { reportEmbeddingProgress: true }),
          ),
        ).catch((error) => {
          logger.error('Failed to trigger embedding sync for batch-created servers:', error);
        });
      });
    }

    // Return 207 Multi-Status if there were partial failures, 200 if all succeeded, 400 if all failed
    const statusCode = failureCount === 0 ? 200 : successCount === 0 ? 400 : 207;
    res.status(statusCode).json(response);
  } catch (error) {
    logger.error('Batch create servers error:', error);
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

export const deleteServer = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.params;
    if (!name) {
      res.status(400).json({
        success: false,
        message: 'Server name is required',
      });
      return;
    }

    const existingServer = await loadAuthorizedServer(req, res, name);
    if (!existingServer) {
      return;
    }

    const result = await removeServer(existingServer.name);
    if (result.success) {
      await recordAuditEvent(req, {
        action: 'server.delete',
        targetType: 'server',
        targetId: existingServer.name,
      });
      await runAfterTransactionCommit(() => {
        // removeServer already closed the server and dropped it from serverInfos.
        // Only broadcast: a full re-init would reconnect every other server that
        // is not connected (see #938).
        broadcastToolListChanged();
        broadcastPromptListChanged();
        broadcastResourceListChanged();
      });
      res.json({
        success: true,
        message: 'Server removed successfully',
      });
    } else {
      res.status(404).json({
        success: false,
        message: result.message || 'Server not found or failed to remove',
      });
    }
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

/**
 * Move the keys of a server's `tools` or `prompts` map from the old name's
 * prefix to the new one. The dashboard stores toggles and description
 * overrides under the prefixed item name (`<server><separator><item>`), so
 * after a rename the old keys match nothing: a tool disabled under them comes
 * back enabled and callable, and its description override is lost. Keys
 * without the old prefix are left as they are; if both prefixes are present,
 * the old one wins, since it is the one that was in effect.
 *
 * With the default `-` separator a key such as `notes-delete_note` can also be
 * the bare name of an upstream tool called `notes-delete_note`, which tool
 * toggles accept as well. `keepOldKey` says which old-prefix keys to keep next
 * to their moved copy, so that meaning survives the rename too.
 */
const movePrefixedItemKeys = <T>(
  entries: Record<string, T> | undefined,
  oldName: string,
  newName: string,
  keepOldKey: (key: string) => boolean = () => false,
): Record<string, T> | undefined => {
  if (!entries) {
    return entries;
  }

  const separator = getNameSeparator();
  const oldPrefix = `${oldName}${separator}`;
  const newPrefix = `${newName}${separator}`;
  const moved = Object.fromEntries(
    Object.entries(entries).filter(([key]) => !key.startsWith(oldPrefix)),
  ) as Record<string, T>;
  for (const [key, value] of Object.entries(entries)) {
    if (key.startsWith(oldPrefix)) {
      moved[`${newPrefix}${key.substring(oldPrefix.length)}`] = value;
      if (keepOldKey(key)) {
        moved[key] = value;
      }
    }
  }
  return moved;
};

/**
 * Whether an old-prefix `tools` key may be a bare upstream tool name. Tool
 * toggles accept the bare name as well as the prefixed one, so `notes-x` on
 * server `notes` applies both to tool `x` and to a tool literally named
 * `notes-x`. The cached tool list says which bare names exist; without one
 * (server not connected yet) every such key is kept, which is harmless when
 * no such tool exists.
 */
const bareToolNameCheck = (serverName: string): ((key: string) => boolean) => {
  const prefix = `${serverName}${getNameSeparator()}`;
  const cachedTools = getServerByName(serverName)?.tools ?? [];
  if (cachedTools.length === 0) {
    return () => true;
  }
  const bareNames = new Set(
    cachedTools.map((tool) =>
      tool.name.startsWith(prefix) ? tool.name.substring(prefix.length) : tool.name,
    ),
  );
  return (key) => bareNames.has(key);
};

const sameStringList = (left?: string[], right?: string[]): boolean =>
  isDeepStrictEqual([...(left ?? [])].sort(), [...(right ?? [])].sort());

/**
 * Whether an edit can change which existing group routes are granted access
 * to this server. Grants require the opt-in and direct visibility to the group
 * owner, so visibility, sharing, and owner edits matter while enabled.
 */
const groupGrantExposureChanged = (
  existing: ServerRecord,
  next: ServerConfig,
): boolean => {
  const wasEnabled = existing.allowGroupGrants === true;
  const isEnabled = next.allowGroupGrants === true;
  if (wasEnabled !== isEnabled) return true;
  if (!isEnabled) return false;
  return (
    (existing.visibility ?? 'private') !== (next.visibility ?? 'private') ||
    !sameStringList(existing.sharedWithUsers, next.sharedWithUsers) ||
    !sameStringList(existing.sharedWithUserGroups, next.sharedWithUserGroups) ||
    (existing.owner?.trim() || 'admin') !== (next.owner?.trim() || 'admin')
  );
};

const updateServerConfig = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.params;
    const { config, newName } = req.body;
    if (!name) {
      res.status(400).json({
        success: false,
        message: 'Server name is required',
      });
      return;
    }

    if (!config || typeof config !== 'object') {
      res.status(400).json({
        success: false,
        message: 'Server configuration is required',
      });
      return;
    }

    const existingServer = await loadAuthorizedServer(req, res, name);
    if (!existingServer) {
      return;
    }

    const explicitlyClearingStaging =
      Object.prototype.hasOwnProperty.call(config, 'staging') && config.staging === null;

    const normalizedConfig = applyStoredMetadataDocumentMarker(
      normalizeServerConfigForPersistence(
        applyServerValueUpdates(
          {
            ...config,
            visibleValues: config.visibleValues ?? (existingServer.visibleValues ? {} : undefined),
          },
          existingServer,
        ),
      ),
      existingServer,
    );

    if (explicitlyClearingStaging) {
      // Check against existing tools too when the caller omits `tools` while clearing `staging`.
      assertStagingConfigConsistent({
        ...existingServer,
        ...normalizedConfig,
        staging: undefined,
      });
      // Keep an explicit own-key `staging: undefined` so both DB (`assignNullable`)
      // and JSON DAO shallow-merge updates clear the stored staging declaration.
      normalizedConfig.staging = undefined;
    }

    if (
      !normalizedConfig.url &&
      !normalizedConfig.openapi?.url &&
      !normalizedConfig.openapi?.schema &&
      !normalizedConfig.graphql &&
      !normalizedConfig.route &&
      !normalizedConfig.command
    ) {
      res.status(400).json({
        success: false,
        message:
          'Server configuration must include either a URL, OpenAPI specification URL or schema, GraphQL configuration, route configuration, or command',
      });
      return;
    }

    // Validate the server type if specified
    if (
      normalizedConfig.type &&
      !['stdio', 'sse', 'streamable-http', 'openapi', 'graphql', 'route'].includes(
        normalizedConfig.type,
      )
    ) {
      res.status(400).json({
        success: false,
        message: 'Server type must be one of: stdio, sse, streamable-http, openapi, graphql, route',
      });
      return;
    }

    if (normalizedConfig.type === 'route') {
      const routeRefError = await validateRouteServerReferences(
        name,
        normalizedConfig,
        getRequestUser(req),
      );
      if (routeRefError) {
        res.status(400).json({
          success: false,
          message: routeRefError,
        });
        return;
      }
    }

    // Validate that URL is provided for sse, streamable-http and graphql types
    if (
      (normalizedConfig.type === 'sse' ||
        normalizedConfig.type === 'streamable-http' ||
        normalizedConfig.type === 'graphql') &&
      !normalizedConfig.url
    ) {
      res.status(400).json({
        success: false,
        message: `URL is required for ${normalizedConfig.type} server type`,
      });
      return;
    }

    // Validate that OpenAPI specification URL or schema is provided for openapi type
    if (
      normalizedConfig.type === 'openapi' &&
      !normalizedConfig.openapi?.url &&
      !normalizedConfig.openapi?.schema
    ) {
      res.status(400).json({
        success: false,
        message: 'OpenAPI specification URL or schema is required for openapi server type',
      });
      return;
    }

    // Validate headers if provided
    if (normalizedConfig.headers && typeof normalizedConfig.headers !== 'object') {
      res.status(400).json({
        success: false,
        message: 'Headers must be an object',
      });
      return;
    }

    // Validate that headers are only used with sse, streamable-http, and openapi types
    if (normalizedConfig.headers && normalizedConfig.type === 'stdio') {
      res.status(400).json({
        success: false,
        message: 'Headers are not supported for stdio server type',
      });
      return;
    }

    if (
      (hasAdminOnlyServerConfig(existingServer) &&
        !ensureNonAdminCanManageConfig(req, res, existingServer)) ||
      !ensureNonAdminCanManageConfig(req, res, normalizedConfig)
    ) {
      return;
    }

    // Set default keep-alive interval for SSE servers if not specified
    if (
      (normalizedConfig.type === 'sse' || (!normalizedConfig.type && normalizedConfig.url)) &&
      !normalizedConfig.keepAliveInterval
    ) {
      normalizedConfig.keepAliveInterval = 60000; // Default 60 seconds for SSE servers
    }

    // Set owner property if not provided - use current user's username, default to 'admin'
    assignServerOwner(req, normalizedConfig, existingServer);
    const grantExposureChanged = groupGrantExposureChanged(existingServer, normalizedConfig);

    // Check if server name is being changed
    const isRenaming = newName && newName !== name;

    // Final server name used for the rest of the update flow (the new name when
    // renaming, otherwise the original name).
    let finalName = name;

    // If renaming, validate the new name and update references
    if (isRenaming) {
      const serverDao = getServerDao();
      const nameValidation = validateServerName(newName);
      if (!nameValidation.valid) {
        res.status(400).json({
          success: false,
          message: nameValidation.message,
        });
        return;
      }
      const targetName = nameValidation.normalized as string;
      finalName = targetName;

      // Check if new name already exists
      if (await serverDao.exists(targetName)) {
        res.status(400).json({
          success: false,
          message: `Server name '${targetName}' already exists`,
        });
        return;
      }

      if (await findRouteGroup(targetName)) {
        res.status(400).json({ success: false, message: 'Server name conflicts with a group route' });
        return;
      }

      // Read the cached tool list before the runtime under the old name is closed
      const isBareToolName = bareToolNameCheck(name);

      // Personal credential bindings follow a plain rename. A rename that also
      // changes the connection (target, headers, credential slots, ...) drops
      // them, so users bind again against the new definition. They are copied
      // before the definition moves, so a binding that cannot be copied fails
      // the request with the server, its references and every binding unchanged.
      const keepBindings = !hasConnectionRelevantChange(existingServer, normalizedConfig);
      if (keepBindings) {
        await copyCredentialBindings(name, targetName);
      }

      // Rename the server
      let renamed: boolean;
      try {
        renamed = await serverDao.rename(name, targetName);
      } catch (error) {
        if (keepBindings) await deleteCredentialBindings({ serverName: targetName });
        throw error;
      }
      if (!renamed) {
        if (keepBindings) await deleteCredentialBindings({ serverName: targetName });
        res.status(404).json({
          success: false,
          message: 'Server not found',
        });
        return;
      }

      // Close the runtime still keyed by the OLD name after DB commit.
      await runAfterTransactionCommit(() => {
        closeServer(name);
      });

      // Kept bindings now have their copies under the new name.
      await deleteCredentialBindings({ serverName: name });

      // Update references in groups
      const groupDao = getGroupDao();
      await groupDao.updateServerName(name, targetName);

      // Update references in bearer keys
      const bearerKeyDao = getBearerKeyDao();
      await bearerKeyDao.updateServerName(name, targetName);

      // Update references in route servers
      await renameRouteReferences(name, targetName);

      // Move tool and prompt toggles to the new prefix. A request without the
      // map would keep the stored one through the update merge, old keys and
      // all, so the stored map is moved in that case. Prompt lookups use the
      // prefixed name only, so prompt keys are always moved.
      const tools = movePrefixedItemKeys(
        normalizedConfig.tools ?? existingServer.tools,
        name,
        targetName,
        isBareToolName,
      );
      if (tools) {
        normalizedConfig.tools = tools;
      }
      const prompts = movePrefixedItemKeys(
        normalizedConfig.prompts ?? existingServer.prompts,
        name,
        targetName,
      );
      if (prompts) {
        normalizedConfig.prompts = prompts;
      }

      // Drop embeddings stored under the old name so search_tools does not
      // advertise phantom tools; addOrUpdateServer below regenerates them
      // under the new name. A credential server never connects globally, so
      // its rows come back on the first per-user connect under the new name
      // (with a moved binding, or after a user binds again), or on a reindex.
      // A failure here must not abort the rename.
      await runAfterTransactionCommit(async () => {
        try {
          await enqueueServerCleanup(name);
        } catch (error) {
          logger.warn('Failed to remove embeddings for renamed server', {
            serverName: name,
            error,
          });
        }
      });
    }

    // Fast path: if no connection-relevant field changed, persist and update
    // in-memory access metadata without tearing down the runtime. This covers
    // visibility/sharedWithUsers edits, description-only edits, owner changes,
    // and no-op edits alike - none of them need a reconnect.
    const updatedFields = [...Object.keys(config), ...(isRenaming ? ['name'] : [])];

    if (!isRenaming && !hasConnectionRelevantChange(existingServer, normalizedConfig)) {
      const serverDao = getServerDao();
      const updatedServer = await serverDao.update(name, normalizedConfig);

      if (!updatedServer) {
        res.status(404).json({
          success: false,
          message: 'Server not found or failed to update',
        });
        return;
      }

      await recordAuditEvent(req, {
        action: 'server.update',
        targetType: 'server',
        targetId: finalName,
        changedFields: updatedFields,
        changedFieldAllowlist: SERVER_AUDIT_FIELDS,
      });

      await runAfterTransactionCommit(async () => {
        updateServerInfoVisibility(
          finalName,
          normalizedConfig.visibility ?? 'private',
          normalizedConfig.sharedWithUsers,
          normalizedConfig.sharedWithUserGroups,
          normalizedConfig.allowGroupGrants === true,
        );
        // The DAO merges, so a key absent from the request keeps its stored value;
        // tags are always present (normalized to undefined when cleared).
        const pick = <K extends 'description' | 'repositoryUrl' | 'documentationUrl'>(key: K) =>
          key in normalizedConfig ? normalizedConfig[key] : updatedServer[key];
        const nextDescription = pick('description');
        const runtimeDescription = getServerByName(finalName)?.config?.description;
        const descriptionChanged =
          (existingServer.description ?? '').trim() !== (nextDescription ?? '').trim();
        const expandedNextDescription =
          descriptionChanged && typeof nextDescription === 'string'
            ? expandEnvVars(
                nextDescription,
                await getServerEnvironment({ ...existingServer, ...updatedServer }),
              )
            : nextDescription;
        const metadata = {
          tags: normalizedConfig.tags,
          // Preserve an env-expanded runtime description when description was not edited so replica reconciliation stays identical.
          description:
            !descriptionChanged && nextDescription !== undefined && runtimeDescription !== undefined
              ? runtimeDescription
              : expandedNextDescription,
          repositoryUrl: pick('repositoryUrl'),
          documentationUrl: pick('documentationUrl'),
        };
        updateServerInfoMetadata(finalName, metadata);
        if (
          !isDeepStrictEqual(
            normalizeTagList(existingServer.tags),
            normalizeTagList(metadata.tags),
          ) ||
          descriptionChanged
        ) {
          syncServerMetadataEmbedding(finalName);
        }
        if (grantExposureChanged) {
          broadcastPromptListChanged();
          broadcastResourceListChanged();
        }
        broadcastToolListChanged();
      });

      res.json({
        success: true,
        message: 'Server updated successfully',
      });
      return;
    }

    const invalidateBindings =
      !isRenaming &&
      existingServer.credentialTemplate?.length &&
      (normalizedConfig.url !== existingServer.url ||
        normalizedConfig.openapi?.url !== existingServer.openapi?.url ||
        normalizedConfig.type !== existingServer.type ||
        !isDeepStrictEqual(normalizedConfig.credentialTemplate, existingServer.credentialTemplate));

    // File mode must hide bindings before publishing a new destination. Restore
    // only if a failed write actually left the original definition in place.
    const restore = invalidateBindings
      ? getCredentialBindingDao().suspendForUpdate?.(name)
      : undefined;
    let result;
    try {
      if (invalidateBindings && !restore) await deleteCredentialBindings({ serverName: name });
      result = await addOrUpdateServer(finalName, normalizedConfig, true);
    } finally {
      if (restore) {
        if (
          !result?.success &&
          isDeepStrictEqual(await getServerDao().findById(name), existingServer)
        ) {
          restore();
        } else {
          credentialBindingEvents.emit('invalidate', { serverName: name });
        }
      }
    }
    if (result.success) {
      await recordAuditEvent(req, {
        action: 'server.update',
        targetType: 'server',
        targetId: finalName,
        changedFields: updatedFields,
        changedFieldAllowlist: SERVER_AUDIT_FIELDS,
        ...(isRenaming ? { detail: { serverName: name } } : {}),
      });
      await runAfterTransactionCommit(async () => {
        if (normalizedConfig.startOnDemand === true) {
          await notifyToolChanged(finalName);
        } else {
          notifyToolChanged(finalName);
        }
        if (grantExposureChanged) {
          broadcastPromptListChanged();
          broadcastResourceListChanged();
        }
      });
      res.json({
        success: true,
        message: isRenaming
          ? `Server renamed and updated successfully`
          : 'Server updated successfully',
      });
    } else {
      res.status(404).json({
        success: false,
        message: result.message || 'Server not found or failed to update',
      });
    }
  } catch (error) {
    res
      .status(
        error instanceof CredentialBindingError ||
          error instanceof StdioOptionsError ||
          error instanceof ServerConfigValidationError
          ? 400
          : 500,
      )
      .json({
        success: false,
        message:
          error instanceof CredentialBindingError ||
          error instanceof StdioOptionsError ||
          error instanceof ServerConfigValidationError
            ? error.message
            : 'Internal server error',
      });
  }
};

export const updateServer = (req: Request, res: Response): Promise<void> =>
  withServerConfigLock(req.params.name ?? '', req.body?.newName, () =>
    updateServerConfig(req, res),
  );

export const getServerConfig = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.params;

    const serverDao = getServerDao();
    const serverRecord = await serverDao.findById(name);
    if (!serverRecord) {
      res.status(404).json({
        success: false,
        message: 'Server not found',
      });
      return;
    }

    // #1036 Phase 1: config read and server use are separate decisions.
    // Owner/admin get the full configuration; visibility-admitted shared users
    // (public / group members) get a safe view without secret-bearing fields;
    // everyone else is rejected exactly as before.
    const principal = getRequestUser(req);
    const canReadFullConfig = authorizationService.can(
      'server.config.read',
      serverRecord,
      principal,
    );
    if (!canReadFullConfig && !authorizationService.can('server.invoke', serverRecord, principal)) {
      res.status(403).json({
        success: false,
        message: 'Forbidden',
      });
      return;
    }

    // Get runtime info (status, tools) from getServersInfo
    const allServers = await getServersInfo();
    const serverInfo = allServers.find((s) => s.name === name);

    // Extract config without the name field
    const { name: serverName, ...config } = serverRecord;
    const presented = presentServerForPrincipal(config, principal);

    // OpenAPI tools can carry circular $ref cycles left by SwaggerParser.dereference
    // (recursive schemas), which would make res.json throw. Mirror the list endpoint
    // and sanitize via createSafeJSON. See #959.
    const response: ApiResponse = {
      success: true,
      data: createSafeJSON({
        name: serverName,
        status: serverInfo?.status || 'disconnected',
        tools: serverInfo?.tools || [],
        ...(serverInfo?.capabilityCache ? { capabilityCache: serverInfo.capabilityCache } : {}),
        config: presented.data,
      }),
    };

    res.json(response);
  } catch (error) {
    logger.error('Failed to get server configuration:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get server configuration',
    });
  }
};

export const toggleServer = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.params;
    const { enabled } = req.body;
    if (!name) {
      res.status(400).json({
        success: false,
        message: 'Server name is required',
      });
      return;
    }

    if (typeof enabled !== 'boolean') {
      res.status(400).json({
        success: false,
        message: 'Enabled status must be a boolean',
      });
      return;
    }

    const existingServer = await loadAuthorizedServer(req, res, name);
    if (!existingServer) {
      return;
    }

    const result = await toggleServerStatus(existingServer.name, enabled);
    if (result.success) {
      await recordAuditEvent(req, {
        action: 'server.toggle',
        targetType: 'server',
        targetId: existingServer.name,
        changedFields: ['enabled'],
        detail: { enabled },
      });
      // On disable, toggleServerStatus closes the server and updates serverInfos
      // after commit, so we broadcast the now-removed tools/prompts/resources here.
      if (!enabled) {
        await runAfterTransactionCommit(() => {
          broadcastToolListChanged();
          broadcastPromptListChanged();
          broadcastResourceListChanged();
        });
      }
      res.json({
        success: true,
        message: result.message || `Server ${enabled ? 'enabled' : 'disabled'} successfully`,
      });
    } else {
      res.status(404).json({
        success: false,
        message: result.message || 'Server not found or failed to toggle status',
      });
    }
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

const renameRouteReferences = async (oldName: string, newName: string): Promise<void> => {
  const serverDao = getServerDao();
  for (const { name, route } of await serverDao.findAll()) {
    if (!route) continue;
    const entries = Object.entries(route.members ?? {});
    if (route.primary !== oldName && !entries.some(([, member]) => member === oldName)) continue;
    const updated = {
      ...route,
      primary: route.primary === oldName ? newName : route.primary,
      members: Object.fromEntries(
        entries.map(([synonym, member]) => [synonym, member === oldName ? newName : member]),
      ),
    };
    await serverDao.update(name, { route: updated });
    await runAfterTransactionCommit(() => updateServerInfoRoute(name, updated));
  }
};

const validateRouteServerReferences = async (
  serverName: string,
  config: ServerConfig,
  principal?: RequestUser | null,
): Promise<string | null> => {
  return getRouteReferenceError(serverName, config, await getServerDao().findAll(), principal);
};

export const recheckRouteServerHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.params;
    if (!name) {
      res.status(400).json({
        success: false,
        message: 'Server name is required',
      });
      return;
    }

    const existingServer = await loadAuthorizedServer(req, res, name);
    if (!existingServer) {
      return;
    }

    if (existingServer.type !== 'route' && !existingServer.route) {
      res.status(400).json({
        success: false,
        message: `Server '${name}' is not a route server`,
      });
      return;
    }

    const routeStatus = await recheckRouteServer(existingServer.name, getRequestUser(req));
    if (!routeStatus) {
      res.status(404).json({
        success: false,
        message: `Route server '${name}' is not active`,
      });
      return;
    }

    res.json({
      success: true,
      data: routeStatus,
      message: `Route server ${name} re-checked successfully`,
    });
  } catch (error) {
    logger.error('Failed to re-check route server:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to re-check route server',
    });
  }
};

export const reloadServer = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.params;
    if (!name) {
      res.status(400).json({
        success: false,
        message: 'Server name is required',
      });
      return;
    }

    const existingServer = await loadAuthorizedServer(req, res, name);
    if (!existingServer) {
      return;
    }

    await reconnectServer(existingServer.name);
    await refreshSharedOAuthAfterReload(existingServer.name, existingServer);

    res.json({
      success: true,
      message: `Server ${name} reloaded successfully`,
    });
  } catch (error) {
    logger.error('Failed to reload server:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to reload server',
    });
  }
};

/**
 * Hand the dashboard a shared upstream OAuth authorization URL the callback
 * will still accept, starting a new authorization when the stored one is
 * expired or about to expire (#1682).
 */
export const authorizeServerOAuth = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.params;
    if (!name) {
      res.status(400).json({ success: false, message: 'Server name is required' });
      return;
    }

    const existingServer = await loadAuthorizedServer(req, res, name);
    if (!existingServer) {
      return;
    }

    if (hasPersonalOAuth(existingServer)) {
      res.status(400).json({
        success: false,
        message: 'This server uses personal OAuth; connect it from the personal OAuth controls',
      });
      return;
    }

    if (existingServer.enabled === false) {
      res.status(409).json({ success: false, message: `Server ${name} is disabled` });
      return;
    }

    const result = await getOrStartSharedOAuthAuthorization(existingServer.name);
    if (result.status === 'not_required') {
      res.status(409).json({
        success: false,
        message: `Server ${name} is not waiting for OAuth authorization`,
        data: result,
      });
      return;
    }
    if (result.status === 'unavailable') {
      res.status(502).json({
        success: false,
        message: `Could not start OAuth authorization for server ${name}`,
        data: result,
      });
      return;
    }

    res.json({ success: true, data: result });
  } catch (error) {
    logger.error('Failed to start shared OAuth authorization:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to start OAuth authorization',
    });
  }
};

const parseOAuthDisconnectScope = (scope: unknown): UpstreamOAuthDisconnectScope | null => {
  if (scope === undefined) {
    return 'tokens';
  }

  if (scope === 'tokens' || scope === 'all') {
    return scope;
  }

  return null;
};

export const disconnectServerOAuth = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.params;
    if (!name) {
      res.status(400).json({
        success: false,
        message: 'Server name is required',
      });
      return;
    }

    const scope = parseOAuthDisconnectScope(req.body?.scope);
    if (!scope) {
      res.status(400).json({
        success: false,
        message: 'OAuth disconnect scope must be "tokens" or "all"',
      });
      return;
    }

    const existingServer = await loadAuthorizedServer(req, res, name);
    if (!existingServer) {
      return;
    }

    const result = await disconnectUpstreamOAuth(existingServer.name, { scope });
    const { success: _success, ...data } = result;

    res.json({
      success: true,
      message: `Server ${name} OAuth disconnected successfully`,
      data,
    });
  } catch (error) {
    logger.error('Failed to disconnect server OAuth:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to disconnect server OAuth',
    });
  }
};

// Reinstall server: clear package cache and reconnect
export const reinstallServerHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.params;
    if (!name) {
      res.status(400).json({
        success: false,
        message: 'Server name is required',
      });
      return;
    }

    const existingServer = await loadAuthorizedServer(req, res, name);
    if (!existingServer) {
      return;
    }

    await reinstallServer(existingServer.name);

    res.json({
      success: true,
      message: `Server ${name} reinstall initiated`,
    });
  } catch (error) {
    logger.error('Failed to reinstall server:', error);
    const message = error instanceof Error ? error.message : 'Failed to reinstall server';
    // Validation errors (unsupported command, disabled server) → 400
    if (message.includes('does not support cache refresh') || message.includes('disabled server')) {
      res.status(400).json({ success: false, message });
    } else {
      res.status(500).json({ success: false, message: 'Failed to reinstall server' });
    }
  }
};

// Clear all runner caches (npm + uv). Admin-only.
export const clearCache = async (req: Request, res: Response): Promise<void> => {
  try {
    const user = (req as any).user;
    if (!user?.isAdmin) {
      res.status(403).json({
        success: false,
        message: 'Only admins can clear runner caches',
      });
      return;
    }

    const results = await clearAllCaches();

    res.json({
      success: true,
      message: 'Cache clear completed',
      results,
    });
  } catch (error) {
    logger.error('Failed to clear cache:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to clear cache',
    });
  }
};

// Set the status of currently discovered tools in one update.
export const batchToggleTools = async (req: Request, res: Response): Promise<void> => {
  try {
    const serverName = req.params.serverName;
    const { enabled, tools: patterns } = (req.body ?? {}) as Partial<BatchToggleToolsRequest>;
    if (
      typeof enabled !== 'boolean' ||
      !Array.isArray(patterns) ||
      patterns.length === 0 ||
      patterns.length > 100 ||
      patterns.some(
        (pattern) => typeof pattern !== 'string' || !pattern.trim() || pattern.length > 256,
      )
    ) {
      res.status(400).json({
        success: false,
        message:
          'Provide enabled (boolean) and 1–100 non-empty tool names or patterns (up to 256 characters each)',
      });
      return;
    }
    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) return;
    const liveServer = getServerByName(serverName);
    let inventory = liveServer?.tools;
    if (hasPersonalAuthentication(server)) {
      const principal = getRequestUser(req);
      // Never borrow another user's inventory or fall back to the global placeholder.
      if (!principal) {
        res.status(403).json({ success: false, message: 'Forbidden' });
        return;
      }
      try {
        inventory = await getServerToolsForPrincipal(serverName, principal);
      } catch {
        res.status(409).json({
          success: false,
          message:
            'Personal tool inventory is unavailable; connect with your personal authentication first',
        });
        return;
      }
    }
    if (!inventory) {
      res.status(409).json({
        success: false,
        message: 'Server tool inventory is unavailable; connect the server first',
      });
      return;
    }
    const runtimeNames = inventory.map((tool) => tool.name);
    const prefix = `${serverName}${getNameSeparator()}`;
    const matchedTools = runtimeNames.filter((name) =>
      patterns.some((pattern) => {
        // Exact names follow the same runtime-first resolution as the single-tool API.
        if (!pattern.includes('*') && !pattern.includes('?')) {
          return resolveRuntimeToolName(serverName, pattern, runtimeNames) === name;
        }
        const bareName = name.startsWith(prefix) ? name.slice(prefix.length) : name;
        return matchesNamePattern(name, pattern) || matchesNamePattern(bareName, pattern);
      }),
    );
    if (matchedTools.length) {
      const tools = { ...server.tools };
      for (const name of matchedTools) {
        const key = findToolConfigKey(tools, serverName, name, runtimeNames);
        tools[key] = { ...tools[key], enabled };
      }
      if (!(await getServerDao().updateTools(serverName, tools))) {
        res.status(500).json({ success: false, message: 'Failed to save settings' });
        return;
      }
      await recordAuditEvent(req, {
        action: 'server.tools.toggle',
        targetType: 'server',
        targetId: serverName,
        changedFields: ['tools.enabled'],
        detail: { enabled, count: matchedTools.length },
      });
      await runAfterTransactionCommit(() => {
        if (liveServer?.config) liveServer.config = { ...liveServer.config, tools };
        broadcastToolListChanged();
      });
    }
    const data: BatchToggleToolsResponse = { matchedTools, enabled };
    res.json({ success: true, data });
  } catch {
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// Toggle tool status for a specific server
export const toggleTool = async (req: Request, res: Response): Promise<void> => {
  try {
    // Express already decodes route params once; preserve literal `%` sequences.
    const serverName = req.params.serverName;
    const toolName = req.params.toolName;
    const { enabled } = req.body;

    if (!serverName || !toolName || ['__proto__', 'constructor', 'prototype'].includes(toolName)) {
      res.status(400).json({
        success: false,
        message: 'Server name and tool name are required',
      });
      return;
    }

    if (typeof enabled !== 'boolean') {
      res.status(400).json({
        success: false,
        message: 'Enabled status must be a boolean',
      });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) {
      return;
    }

    const serverDao = getServerDao();

    // Initialize tools config if it doesn't exist
    const tools = server.tools || {};

    // Set the tool's enabled state in its existing entry (keeps description and hidden parameters)
    const configKey = findToolConfigKey(tools, serverName, toolName, liveToolNames(serverName));
    tools[configKey] = { ...tools[configKey], enabled };

    // Update via DAO (supports both file and database modes)
    const result = await serverDao.updateTools(serverName, tools);

    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to save settings',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.tool.toggle',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['tools.enabled'],
      detail: { toolName, enabled },
    });

    await runAfterTransactionCommit(() => {
      const liveServer = getServerByName(serverName);
      if (liveServer?.config) {
        liveServer.config = { ...liveServer.config, tools };
      }

      broadcastToolListChanged();
    });

    res.json({
      success: true,
      message: `Tool ${toolName} ${enabled ? 'enabled' : 'disabled'} successfully`,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

/**
 * Per-tool file staging opt-in (#1056, design §9.5, R13).
 *
 * PATCH /api/servers/:name/file-staging with
 * `{ tool, enabled, inputParams?, outputParams? }`.
 *
 * Owner-or-admin, the same permission `toggleTool` uses. Omitted parameter
 * lists keep their stored value, so disabling a tool (or re-enabling it) never
 * loses the declaration. The updated config is validated as a whole so an
 * enabled tool still requires `staging.adapter` (and a stdio server).
 */

/**
 * A staging edit is only live once the child has been rebuilt in the new cwd.
 * `initializeClientsFromSettings` publishes the entry and fires the handshake,
 * so a resolved reconnect is not proof of success: wait (bounded) for the
 * connect to settle. An on-demand server spawns on the next call.
 */
const restartFailureOf = async (serverName: string): Promise<boolean> => {
  const runtime = getServerByName(serverName);
  if (!runtime || runtime.config?.startOnDemand === true || runtime.enabled === false) return false;
  const settled = await waitForServerConnect(serverName);
  const after = getServerByName(serverName);
  if (!after || after.enabled === false) return false;
  return !settled || (after.status === 'disconnected' && Boolean(after.error));
};

const respondToStagingUpdate = (
  res: Response,
  serverName: string,
  config: Pick<ServerConfig, 'staging' | 'tools'>,
  data: unknown,
): Promise<void> =>
  respondAfterConfigurationCommit(res, async () => {
    try {
      // Stop the old child before advertising settings that can change its staging cwd.
      await reconnectServer(serverName);
      const liveServer = getServerByName(serverName);
      if (liveServer?.config) {
        liveServer.config = { ...liveServer.config, ...config };
      }
      broadcastToolListChanged();

      if (await restartFailureOf(serverName)) {
        res.status(500).json({
          success: false,
          message: 'Saved, but the server did not start with the new staging setting',
        });
        return;
      }
    } catch (error) {
      logger.error(`[staging] failed to restart ${serverName} after a staging change`, error);
      res.status(500).json({
        success: false,
        message: 'Saved, but the server could not be restarted with the new staging setting',
      });
      return;
    }
    res.json({ success: true, data });
  });

/**
 * Per-tool file staging opt-in (#1056, design §9.5, R13).
 *
 * PATCH /api/servers/:name/file-staging with
 * `{ tool, enabled, inputParams?, outputParams? }`.
 *
 * Owner-or-admin, the same permission `toggleTool` uses. Omitted parameter
 * lists keep their stored value, so disabling a tool (or re-enabling it) never
 * loses the declaration. The updated config is validated as a whole so an
 * enabled tool still requires `staging.adapter` (and a stdio server).
 */
export const updateToolFileStaging = async (req: Request, res: Response): Promise<void> => {
  try {
    const serverName = req.params.name;
    const { tool, enabled, inputParams, outputParams } = (req.body ?? {}) as {
      tool?: unknown;
      enabled?: unknown;
      inputParams?: unknown;
      outputParams?: unknown;
    };

    if (typeof tool !== 'string' || tool.trim().length === 0) {
      res.status(400).json({ success: false, message: 'Tool name is required' });
      return;
    }
    if (['__proto__', 'constructor', 'prototype'].includes(tool)) {
      res.status(400).json({ success: false, message: 'Invalid tool name' });
      return;
    }
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ success: false, message: 'Enabled status must be a boolean' });
      return;
    }
    if (inputParams !== undefined && inputParams !== null && !Array.isArray(inputParams)) {
      res
        .status(400)
        .json({ success: false, message: 'inputParams must be an array of parameter names' });
      return;
    }
    if (outputParams !== undefined && outputParams !== null && !Array.isArray(outputParams)) {
      res
        .status(400)
        .json({ success: false, message: 'outputParams must be an array of parameter names' });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) return;

    const tools = { ...(server.tools ?? {}) };
    const configKey = findToolConfigKey(tools, serverName, tool, liveToolNames(serverName));
    const existing = tools[configKey];
    const existingFileStaging = existing?.fileStaging;
    // Only the supplied lists change; a bare enable/disable keeps the stored
    // declaration (R33: disabling must not drop params). Passing null clears
    // that direction explicitly, while [] remains a 400 validation error.
    const fileStaging = normalizeToolFileStaging(
      {
        enabled,
        inputParams:
          inputParams === undefined
            ? existingFileStaging?.inputParams
            : inputParams === null
              ? undefined
              : inputParams,
        outputParams:
          outputParams === undefined
            ? existingFileStaging?.outputParams
            : outputParams === null
              ? undefined
              : outputParams,
      },
      configKey,
    );
    const nextTools = {
      ...tools,
      [configKey]: normalizeToolConfig(configKey, {
        ...existing,
        enabled: existing?.enabled ?? true,
        fileStaging,
      }),
    };
    assertStagingConfigConsistent({ ...server, tools: nextTools });

    if (!(await getServerDao().updateTools(serverName, nextTools))) {
      res.status(500).json({ success: false, message: 'Failed to save settings' });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.tool.file_staging.update',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['tools.fileStaging'],
      detail: { toolName: tool, enabled },
    });

    await respondToStagingUpdate(res, serverName, { tools: nextTools }, nextTools[configKey]);
  } catch (error) {
    if (error instanceof ServerConfigValidationError) {
      res.status(400).json({ success: false, message: error.message });
      return;
    }
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

/**
 * Server staging declaration (#1056, design §9.5, R13).
 *
 * PATCH /api/servers/:name/staging with `{ shared?, adapter? }`. An owner may
 * declare the adapter on their own private server; changing the `shared` trust
 * flag is admin-only. Omitted fields keep their stored value.
 */
export const updateServerStaging = async (req: Request, res: Response): Promise<void> => {
  try {
    const serverName = req.params.name;
    const body = req.body as unknown;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ success: false, message: 'Request body must be an object' });
      return;
    }
    const { shared, adapter } = body as Record<string, unknown>;
    if (shared === undefined && adapter === undefined) {
      res
        .status(400)
        .json({ success: false, message: 'Provide at least one of shared or adapter' });
      return;
    }
    if (shared !== undefined && typeof shared !== 'boolean') {
      res.status(400).json({ success: false, message: 'shared must be a boolean' });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) return;
    // See updateToolFileStaging: only `shared` is a trust change.
    // `shared` is a trust grant: only an admin may add or remove it. An owner
    // keeps control of the adapter for their own private server.
    if (shared !== undefined && getRequestUser(req)?.isAdmin !== true) {
      res
        .status(403)
        .json({ success: false, message: 'Only admins can change shared file staging' });
      return;
    }

    const existing = server.staging ?? {};
    const staging = normalizeServerStaging({
      shared: shared !== undefined ? shared : existing.shared,
      adapter: adapter === undefined ? existing.adapter : adapter === null ? undefined : adapter,
    });
    assertStagingConfigConsistent({ ...server, staging });

    if (!(await getServerDao().update(serverName, { staging }))) {
      res.status(500).json({ success: false, message: 'Failed to save settings' });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.staging.update',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['staging'],
      ...(shared !== undefined ? { detail: { enabled: shared } } : {}),
    });

    await respondToStagingUpdate(res, serverName, { staging }, staging ?? null);
  } catch (error) {
    if (error instanceof ServerConfigValidationError) {
      res.status(400).json({ success: false, message: error.message });
      return;
    }
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// Update tool description for a specific server
export const updateToolDescription = async (req: Request, res: Response): Promise<void> => {
  try {
    // Express already decodes route params once; preserve literal `%` sequences.
    const serverName = req.params.serverName;
    const toolName = req.params.toolName;
    const { description } = req.body;

    if (!serverName || !toolName || ['__proto__', 'constructor', 'prototype'].includes(toolName)) {
      res.status(400).json({
        success: false,
        message: 'Server name and tool name are required',
      });
      return;
    }

    if (typeof description !== 'string') {
      res.status(400).json({
        success: false,
        message: 'Description must be a string',
      });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) {
      return;
    }

    const serverDao = getServerDao();

    // Initialize tools config if it doesn't exist
    const tools = server.tools || {};

    // Set the tool's description
    const configKey = findToolConfigKey(tools, serverName, toolName, liveToolNames(serverName));
    if (!tools[configKey]) {
      tools[configKey] = { enabled: true };
    }
    tools[configKey].description = description;

    // Update via DAO (supports both file and database modes)
    const result = await serverDao.updateTools(serverName, tools);

    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to save settings',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.tool.description.update',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['tools.description'],
      detail: { toolName },
    });

    await runAfterTransactionCommit(() => {
      const liveServerForDescription = getServerByName(serverName);
      if (liveServerForDescription?.config) {
        liveServerForDescription.config = { ...liveServerForDescription.config, tools };
      }

      broadcastToolListChanged();
      syncToolEmbedding(serverName, toolName);
    });

    res.json({
      success: true,
      message: `Tool ${toolName} description updated successfully`,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

export const updateToolResultCompression = async (req: Request, res: Response): Promise<void> => {
  try {
    const serverName = req.params.serverName;
    const toolName = req.params.toolName;
    const disableResultCompression: unknown = req.body?.disableResultCompression;

    if (!serverName || !toolName || ['__proto__', 'constructor', 'prototype'].includes(toolName)) {
      res.status(400).json({ success: false, message: 'Server name and tool name are required' });
      return;
    }
    if (typeof disableResultCompression !== 'boolean') {
      res
        .status(400)
        .json({ success: false, message: 'disableResultCompression must be a boolean' });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) return;

    const tools = { ...server.tools };
    const configKey = findToolConfigKey(tools, serverName, toolName, liveToolNames(serverName));
    tools[configKey] = normalizeToolConfig(configKey, {
      ...(tools[configKey] ?? { enabled: true }),
      disableResultCompression,
    });

    if (!(await getServerDao().updateTools(serverName, tools))) {
      res.status(500).json({ success: false, message: 'Failed to save settings' });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.tool.result_compression.update',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['tools.resultCompression'],
      detail: { toolName, enabled: !disableResultCompression },
    });

    await runAfterTransactionCommit(() => {
      const liveServer = getServerByName(serverName);
      if (liveServer?.config) {
        liveServer.config = { ...liveServer.config, tools };
      }
    });
    res.json({ success: true, data: { disableResultCompression } });
  } catch (error) {
    if (error instanceof ServerConfigValidationError) {
      res.status(400).json({ success: false, message: error.message });
      return;
    }
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// Set the top-level input parameters of a tool that models do not see. An
// empty list removes the setting.
export const updateToolHiddenParams = async (req: Request, res: Response): Promise<void> => {
  try {
    const serverName = req.params.serverName;
    const toolName = req.params.toolName;
    const { hiddenParams } = req.body;

    if (!serverName || !toolName || ['__proto__', 'constructor', 'prototype'].includes(toolName)) {
      res.status(400).json({
        success: false,
        message: 'Server name and tool name are required',
      });
      return;
    }

    if (
      !Array.isArray(hiddenParams) ||
      !hiddenParams.every((name) => typeof name === 'string' && name.length > 0)
    ) {
      res.status(400).json({
        success: false,
        message: 'hiddenParams must be an array of parameter names',
      });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) {
      return;
    }

    // Checked against the live schema when the tool is known; a disconnected
    // server's settings are stored as given, and required ones are never hidden.
    // The dashboard sends the runtime (prefixed) name, a direct caller may send
    // the bare one.
    const runtimeName = resolveRuntimeToolName(serverName, toolName, liveToolNames(serverName));
    const liveTool = getServerByName(serverName)?.tools?.find((tool) => tool.name === runtimeName);
    if (liveTool) {
      const schema = liveTool.inputSchema as { properties?: object; required?: unknown };
      const required = Array.isArray(schema.required) ? schema.required : [];
      const properties = schema.properties ?? {};
      const invalid = hiddenParams.find(
        (name: string) =>
          required.includes(name) || !Object.prototype.hasOwnProperty.call(properties, name),
      );
      if (invalid) {
        res.status(400).json({
          success: false,
          message: required.includes(invalid)
            ? `Parameter '${invalid}' is required and cannot be hidden`
            : `Tool ${toolName} has no parameter '${invalid}'`,
        });
        return;
      }
    }

    // Write into the entry that already exists under either name, so a bare-name
    // description and a prefixed-name hiddenParams never shadow each other.
    const tools: DescribableConfig = { ...(server.tools || {}) };
    const configKey = findToolConfigKey(tools, serverName, toolName, liveToolNames(serverName));
    const { hiddenParams: _previous, ...toolConfig } = tools[configKey] ?? { enabled: true };
    const nextConfig = normalizeToolConfig(
      configKey,
      hiddenParams.length
        ? { ...toolConfig, hiddenParams: [...new Set<string>(hiddenParams)] }
        : toolConfig,
    );
    if (nextConfig.enabled !== false && Object.keys(nextConfig).every((key) => key === 'enabled')) {
      delete tools[configKey];
    } else {
      tools[configKey] = nextConfig;
    }

    const result = await getServerDao().updateTools(serverName, tools);
    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to save settings',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.tool.hidden_params.update',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['tools.hiddenParams'],
      detail: { toolName, count: hiddenParams.length },
    });

    await runAfterTransactionCommit(() => {
      const liveServer = getServerByName(serverName);
      if (liveServer?.config) {
        liveServer.config = { ...liveServer.config, tools };
      }

      broadcastToolListChanged();
      syncToolEmbedding(serverName, toolName);
    });

    res.json({
      success: true,
      data: { hiddenParams: tools[configKey]?.hiddenParams ?? [] },
      message: `Tool ${toolName} hidden parameters updated successfully`,
    });
  } catch (error) {
    if (error instanceof ServerConfigValidationError) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
      return;
    }
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Update tool-level tags for a specific server tool. An empty list removes tool-own tags.
export const updateToolTags = async (req: Request, res: Response): Promise<void> => {
  try {
    const serverName = req.params.serverName;
    const toolName = req.params.toolName;
    const rawTags: unknown = req.body?.tags;

    if (!serverName || !toolName || ['__proto__', 'constructor', 'prototype'].includes(toolName)) {
      res.status(400).json({
        success: false,
        message: 'Server name and tool name are required',
      });
      return;
    }

    if (!Array.isArray(rawTags)) {
      res.status(400).json({
        success: false,
        message: 'tags must be an array of strings',
      });
      return;
    }

    const normalizedTags = normalizeServerTags(rawTags);

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) {
      return;
    }

    const runtimeNames = liveToolNames(serverName);
    const tools: NonNullable<ServerConfig['tools']> = { ...(server.tools || {}) };
    const configKey = findToolConfigKey(tools, serverName, toolName, runtimeNames);
    const { tags: _previous, ...toolConfig } = tools[configKey] ?? { enabled: true };
    const nextConfig = normalizeToolConfig(
      configKey,
      normalizedTags ? { ...toolConfig, tags: normalizedTags } : toolConfig,
    );
    const isDefaultOnly =
      nextConfig.enabled !== false && Object.keys(nextConfig).every((key) => key === 'enabled');
    if (isDefaultOnly) {
      delete tools[configKey];
      const resolvedName = resolveRuntimeToolName(serverName, toolName, runtimeNames) ?? toolName;
      if (findToolConfig(tools, serverName, resolvedName, runtimeNames) !== undefined) {
        // Keep an explicit enabled entry so removing tags never unmasks a bare fallback config.
        tools[configKey] = { enabled: true };
      }
    } else {
      tools[configKey] = nextConfig;
    }

    const result = await getServerDao().updateTools(serverName, tools);
    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to save settings',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.tool.tags.update',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['tools.tags'],
      detail: { toolName, count: normalizedTags?.length ?? 0 },
    });

    await runAfterTransactionCommit(() => {
      const liveServer = getServerByName(serverName);
      if (liveServer?.config) {
        liveServer.config = { ...liveServer.config, tools };
      }

      broadcastToolListChanged();
      void syncToolEmbedding(serverName, toolName);
    });

    res.json({
      success: true,
      data: { tags: tools[configKey]?.tags ?? [] },
      message: `Tool ${toolName} tags updated successfully`,
    });
  } catch (error) {
    if (error instanceof ServerConfigValidationError) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
      return;
    }
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Reset tool description override for a specific server back to the upstream default
export const resetToolDescription = async (req: Request, res: Response): Promise<void> => {
  try {
    const serverName = req.params.serverName;
    const toolName = req.params.toolName;

    if (!serverName || !toolName || ['__proto__', 'constructor', 'prototype'].includes(toolName)) {
      res.status(400).json({
        success: false,
        message: 'Server name and tool name are required',
      });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) {
      return;
    }

    const serverDao = getServerDao();

    const tools = clearDescriptionOverride(
      server.tools || {},
      findToolConfigKey(server.tools, serverName, toolName, liveToolNames(serverName)),
    );

    const result = await serverDao.updateTools(serverName, tools);

    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to save settings',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.tool.description.reset',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['tools.description'],
      detail: { toolName },
    });

    await runAfterTransactionCommit(() => {
      broadcastToolListChanged();
      syncToolEmbedding(serverName, toolName);
    });

    const defaultDescription =
      getServerByName(serverName)?.tools.find((tool) => tool.name === toolName)?.description || '';

    res.json({
      success: true,
      message: `Tool ${toolName} description reset successfully`,
      data: {
        description: defaultDescription,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

export const updateSystemConfig = async (req: Request, res: Response): Promise<void> => {
  const user = getRequestUser(req);
  if (!user?.isAdmin) {
    res.status(403).json({
      success: false,
      message: 'Admin privileges required',
    });
    return;
  }

  try {
    const {
      routing,
      install,
      smartRouting: requestSmartRouting,
      toolResultCompression,
      nameSeparator,
      normalizeToolNames,
      dashboardName,
      enableSessionRebuild,
      oauthServer,
      auth,
      activityLog,
      audit,
      fileStaging: requestFileStaging,
      network,
      toolPolicies,
      adminMcp,
    } = req.body;
    if (
      oauthServer?.approvalLifetime !== undefined &&
      (!Number.isSafeInteger(oauthServer.approvalLifetime) ||
        oauthServer.approvalLifetime <= 0 ||
        oauthServer.approvalLifetime > 31536000)
    ) {
      res.status(400).json({
        success: false,
        message: 'approvalLifetime must be between 1 and 31536000 seconds',
      });
      return;
    }
    if (toolPolicies !== undefined) {
      try {
        validateToolPolicies(toolPolicies);
      } catch (error) {
        res.status(400).json({ success: false, message: (error as Error).message });
        return;
      }
    }
    if (
      dashboardName !== undefined &&
      (typeof dashboardName !== 'string' || dashboardName.trim().length > 100)
    ) {
      res.status(400).json({
        success: false,
        message: 'dashboardName must be a string of at most 100 characters',
      });
      return;
    }
    if (
      routing?.globalRouteInstructions !== undefined &&
      typeof routing.globalRouteInstructions !== 'string'
    ) {
      res.status(400).json({
        success: false,
        message: 'routing.globalRouteInstructions must be a string',
      });
      return;
    }
    if (
      routing?.allowAuthorizationPassthrough !== undefined &&
      typeof routing.allowAuthorizationPassthrough !== 'boolean'
    ) {
      res.status(400).json({
        success: false,
        message: 'routing.allowAuthorizationPassthrough must be a boolean',
      });
      return;
    }
    if (
      typeof routing?.jsonBodyLimit === 'string' &&
      routing.jsonBodyLimit.trim() &&
      !isValidJsonBodyLimit(routing.jsonBodyLimit)
    ) {
      res.status(400).json({
        success: false,
        message: 'routing.jsonBodyLimit must be a size from 1kb to 100mb, such as 1mb or 512kb',
      });
      return;
    }
    const hasNetworkUpdate = network !== undefined;
    if (
      hasNetworkUpdate &&
      (!network ||
        (network.allowedCidrs === undefined && network.fakeIpExceptions === undefined) ||
        (network.allowedCidrs !== undefined && !validateAllowedCidrs(network.allowedCidrs)) ||
        (network.fakeIpExceptions !== undefined &&
          !validateFakeIpExceptions(network.fakeIpExceptions)))
    ) {
      res.status(400).json({
        success: false,
        message: 'Invalid network allowedCidrs or fakeIpExceptions',
      });
      return;
    }
    const rawSkillImportProxy: unknown = install?.skillImportProxy;
    const skillImportProxy: unknown =
      typeof rawSkillImportProxy === 'string' ? rawSkillImportProxy.trim() : rawSkillImportProxy;
    if (skillImportProxy !== undefined && !isSkillImportProxy(skillImportProxy)) {
      res.status(400).json({ success: false, message: 'Enter a valid HTTP or HTTPS proxy URL' });
      return;
    }
    const rawGitMarketplaceProxy: unknown = install?.gitMarketplaceProxy;
    const gitMarketplaceProxy: unknown =
      typeof rawGitMarketplaceProxy === 'string'
        ? rawGitMarketplaceProxy.trim()
        : rawGitMarketplaceProxy;
    if (gitMarketplaceProxy !== undefined && !isSkillImportProxy(gitMarketplaceProxy)) {
      res.status(400).json({ success: false, message: 'Enter a valid HTTP or HTTPS proxy URL' });
      return;
    }
    const oidcEmailClaim: unknown = auth?.betterAuth?.providers?.oidc?.emailClaim;
    if (oidcEmailClaim !== undefined && typeof oidcEmailClaim !== 'string') {
      res.status(400).json({ success: false, message: 'OIDC email claim must be a string' });
      return;
    }
    const rawOidcLogoutRedirect: unknown = auth?.betterAuth?.providers?.oidc?.logoutRedirectUrl;
    const oidcLogoutRedirect =
      typeof rawOidcLogoutRedirect === 'string' ? rawOidcLogoutRedirect.trim() : undefined;
    const normalizedOidcLogoutRedirect = normalizeOidcLogoutRedirectUrl(oidcLogoutRedirect);
    if (
      rawOidcLogoutRedirect !== undefined &&
      (oidcLogoutRedirect === undefined || (oidcLogoutRedirect && !normalizedOidcLogoutRedirect))
    ) {
      res.status(400).json({
        success: false,
        message: 'OIDC logout redirect must be an absolute HTTP or HTTPS URL, or empty',
      });
      return;
    }
    const allowUserSkillImport: unknown = install?.allowUserSkillImport;
    if (allowUserSkillImport !== undefined && typeof allowUserSkillImport !== 'boolean') {
      res.status(400).json({
        success: false,
        message: 'install.allowUserSkillImport must be a boolean',
      });
      return;
    }
    const { smartRouting } = migrateLegacySmartRoutingConfig(requestSmartRouting);

    // Validate before merging: the effective config and the write path must
    // interpret every field that controls Google Cloud validation identically.
    if (smartRouting) {
      const fieldTypes = [
        ['enabled', 'boolean'],
        ['embeddingProvider', 'string'],
        ['googleCloudProject', 'string'],
        ['googleCloudLocation', 'string'],
        ['embeddingModel', 'string'],
      ] as const;
      for (const [field, expectedType] of fieldTypes) {
        if (
          Object.prototype.hasOwnProperty.call(smartRouting, field) &&
          typeof smartRouting[field] !== expectedType
        ) {
          res.status(400).json({
            success: false,
            message: `smartRouting.${field} must be a ${expectedType}`,
          });
          return;
        }
      }
    }

    let fileStagingUpdate: ReturnType<typeof normalizeFileStagingSettings>;
    try {
      fileStagingUpdate = normalizeFileStagingSettings(requestFileStaging);
    } catch (error) {
      res.status(400).json({ success: false, message: (error as Error).message });
      return;
    }
    const hasFileStagingUpdate = fileStagingUpdate !== undefined;

    const conflictPolicy = routing?.groupServerNameConflict;
    if (
      conflictPolicy !== undefined &&
      conflictPolicy !== 'deny' &&
      conflictPolicy !== 'prefer-group'
    ) {
      res.status(400).json({ success: false, message: 'Invalid routing.groupServerNameConflict' });
      return;
    }
    const hasRoutingUpdate =
      routing &&
      (typeof routing.enableGlobalRoute === 'boolean' ||
        typeof routing.globalRouteInstructions === 'string' ||
        conflictPolicy !== undefined ||
        typeof routing.enableGroupNameRoute === 'boolean' ||
        typeof routing.enableBearerAuth === 'boolean' ||
        typeof routing.bearerAuthKey === 'string' ||
        typeof routing.bearerAuthHeaderName === 'string' ||
        typeof routing.allowAuthorizationPassthrough === 'boolean' ||
        typeof routing.jsonBodyLimit === 'string' ||
        typeof routing.skipAuth === 'boolean');

    const hasInstallUpdate =
      install &&
      (typeof install.pythonIndexUrl === 'string' ||
        typeof install.npmRegistry === 'string' ||
        typeof install.baseUrl === 'string' ||
        skillImportProxy !== undefined ||
        gitMarketplaceProxy !== undefined ||
        typeof allowUserSkillImport === 'boolean');

    const hasSmartRoutingUpdate =
      smartRouting &&
      (typeof smartRouting.enabled === 'boolean' ||
        typeof smartRouting.dbUrl === 'string' ||
        typeof smartRouting.basePacingDelayMs === 'number' ||
        smartRouting.basePacingDelayMs === null ||
        typeof smartRouting.embeddingProvider === 'string' ||
        typeof smartRouting.googleCloudProject === 'string' ||
        typeof smartRouting.googleCloudLocation === 'string' ||
        typeof smartRouting.embeddingEncodingFormat === 'string' ||
        typeof smartRouting.embeddingDimensions === 'number' ||
        smartRouting.embeddingDimensions === null ||
        typeof smartRouting.embeddingDimensionsApiPassthrough === 'boolean' ||
        typeof smartRouting.llmProviderBaseUrl === 'string' ||
        typeof smartRouting.llmProviderApiKey === 'string' ||
        typeof smartRouting.embeddingModel === 'string' ||
        typeof smartRouting.azureOpenaiEndpoint === 'string' ||
        typeof smartRouting.azureOpenaiApiKey === 'string' ||
        typeof smartRouting.azureOpenaiApiVersion === 'string' ||
        typeof smartRouting.azureOpenaiEmbeddingDeployment === 'string' ||
        typeof smartRouting.progressiveDisclosure === 'boolean' ||
        typeof smartRouting.azureOpenaiEmbeddingModel === 'string' ||
        typeof smartRouting.serverDescriptionMode === 'string' ||
        typeof smartRouting.embeddingQueryPrefix === 'string' ||
        typeof smartRouting.embeddingDocumentPrefix === 'string' ||
        typeof smartRouting.embeddingMaxTokens === 'number' ||
        smartRouting.embeddingMaxTokens === null ||
        smartRouting.similarityThreshold !== undefined ||
        smartRouting.fullSchemaTopN !== undefined ||
        smartRouting.toolDefinitionFields !== undefined ||
        (smartRouting.codeMode !== undefined && typeof smartRouting.codeMode === 'object'));

    const hasToolResultCompressionUpdate =
      toolResultCompression &&
      (typeof toolResultCompression.enabled === 'boolean' ||
        typeof toolResultCompression.minTokens === 'number' ||
        typeof toolResultCompression.maxOutputTokens === 'number' ||
        typeof toolResultCompression.strategy === 'string' ||
        typeof toolResultCompression.binaryPayloadMaxTokens === 'number' ||
        Array.isArray(toolResultCompression.excludedServers));

    if (normalizeToolNames !== undefined && typeof normalizeToolNames !== 'boolean') {
      res.status(400).json({ success: false, message: 'normalizeToolNames must be a boolean' });
      return;
    }

    const hasNameSeparatorUpdate = typeof nameSeparator === 'string';

    const hasSessionRebuildUpdate = typeof enableSessionRebuild === 'boolean';

    const hasActivityLogUpdate = activityLog && typeof activityLog.storeToolPayload === 'boolean';

    if (adminMcp !== undefined) {
      if (typeof adminMcp !== 'object' || adminMcp === null || Array.isArray(adminMcp)) {
        res.status(400).json({ success: false, message: 'adminMcp must be an object' });
        return;
      }
      for (const field of ['enabled', 'readOnly'] as const) {
        if (adminMcp[field] !== undefined && typeof adminMcp[field] !== 'boolean') {
          res.status(400).json({ success: false, message: `adminMcp.${field} must be a boolean` });
          return;
        }
      }
    }
    const hasAdminMcpUpdate =
      typeof adminMcp?.enabled === 'boolean' || typeof adminMcp?.readOnly === 'boolean';

    let validatedAuditRetentionDays: number | undefined;
    if (audit !== undefined) {
      if (typeof audit !== 'object' || audit === null || Array.isArray(audit)) {
        res.status(400).json({ success: false, message: 'audit must be an object' });
        return;
      }
      if (audit.retentionDays !== undefined) {
        const normalizedDays = normalizeAuditRetentionDays(audit.retentionDays);
        if (normalizedDays === null) {
          res.status(400).json({
            success: false,
            message: 'audit.retentionDays must be an integer between 1 and 3650',
          });
          return;
        }
        validatedAuditRetentionDays = normalizedDays;
      }
    }
    const hasAuditUpdate = validatedAuditRetentionDays !== undefined;

    const hasOAuthServerUpdate =
      oauthServer &&
      (typeof oauthServer.alwaysShowApprovalScreen === 'boolean' ||
        typeof oauthServer.approvalLifetime === 'number' ||
        typeof oauthServer.enabled === 'boolean' ||
        typeof oauthServer.accessTokenLifetime === 'number' ||
        typeof oauthServer.refreshTokenLifetime === 'number' ||
        typeof oauthServer.authorizationCodeLifetime === 'number' ||
        typeof oauthServer.requireClientSecret === 'boolean' ||
        typeof oauthServer.requireState === 'boolean' ||
        Array.isArray(oauthServer.allowedScopes) ||
        (oauthServer.dynamicRegistration &&
          (typeof oauthServer.dynamicRegistration.enabled === 'boolean' ||
            typeof oauthServer.dynamicRegistration.requiresAuthentication === 'boolean' ||
            typeof oauthServer.dynamicRegistration.clientTtl === 'number' ||
            Array.isArray(oauthServer.dynamicRegistration.allowedGrantTypes))));

    const hasBetterAuthUpdate =
      auth?.betterAuth &&
      (typeof auth.betterAuth.enabled === 'boolean' ||
        typeof auth.betterAuth.baseUrl === 'string' ||
        typeof auth.betterAuth.basePath === 'string' ||
        Array.isArray(auth.betterAuth.trustedOrigins) ||
        typeof auth.betterAuth.disablePasswordLogin === 'boolean' ||
        auth.betterAuth.allowedEmailDomains !== undefined ||
        (auth.betterAuth.providers &&
          (typeof auth.betterAuth.providers.google?.enabled === 'boolean' ||
            typeof auth.betterAuth.providers.github?.enabled === 'boolean' ||
            (auth.betterAuth.providers.oidc &&
              (typeof auth.betterAuth.providers.oidc.enabled === 'boolean' ||
                typeof auth.betterAuth.providers.oidc.providerId === 'string' ||
                typeof auth.betterAuth.providers.oidc.discoveryUrl === 'string' ||
                oidcLogoutRedirect !== undefined ||
                typeof oidcEmailClaim === 'string' ||
                Array.isArray(auth.betterAuth.providers.oidc.scopes) ||
                typeof auth.betterAuth.providers.oidc.pkce === 'boolean' ||
                typeof auth.betterAuth.providers.oidc.prompt === 'string' ||
                auth.betterAuth.providers.oidc.prompt === null)))));

    if (
      !hasRoutingUpdate &&
      !hasInstallUpdate &&
      !hasSmartRoutingUpdate &&
      !hasToolResultCompressionUpdate &&
      !hasNameSeparatorUpdate &&
      normalizeToolNames === undefined &&
      dashboardName === undefined &&
      !hasSessionRebuildUpdate &&
      !hasOAuthServerUpdate &&
      !hasBetterAuthUpdate &&
      typeof auth?.allowRegistration !== 'boolean' &&
      !hasActivityLogUpdate &&
      !hasAuditUpdate &&
      !hasFileStagingUpdate &&
      !hasNetworkUpdate &&
      !hasAdminMcpUpdate &&
      toolPolicies === undefined
    ) {
      res.status(400).json({
        success: false,
        message: 'Invalid system configuration provided',
      });
      return;
    }

    // Get system config from DAO (supports both file and database modes)
    const systemConfigDao = getSystemConfigDao();
    let systemConfig = await systemConfigDao.get();
    // Password-login lock state before this request mutates the stored config
    // object in place below.
    const currentBetterAuthRuntime = resolveBetterAuthRuntimeConfig(systemConfig);

    let allowedEmailDomainsUpdate: string[] | undefined;
    if (auth?.betterAuth?.allowedEmailDomains !== undefined) {
      const rawDomains = auth.betterAuth.allowedEmailDomains;
      if (
        !Array.isArray(rawDomains) ||
        !rawDomains.every((domain: unknown) => typeof domain === 'string')
      ) {
        res.status(400).json({
          success: false,
          message: 'allowedEmailDomains must be an array of strings',
        });
        return;
      }
      const { domains, invalid } = parseEmailDomainList(rawDomains);
      if (invalid.length > 0) {
        res.status(400).json({
          success: false,
          message: `Invalid email domains: ${invalid.join(', ')}`,
        });
        return;
      }
      allowedEmailDomainsUpdate = domains;
    }

    // Turning password login off needs proof that an administrator can still
    // sign in: the request itself must come from an admin's SSO session.
    const enablingPasswordLock =
      auth?.betterAuth?.disablePasswordLogin === true &&
      systemConfig?.auth?.betterAuth?.disablePasswordLogin !== true;
    if (enablingPasswordLock && (req as Request & { authVia?: string }).authVia !== 'sso') {
      res.status(409).json({
        success: false,
        code: 'password_login_disable_requires_sso_admin',
        message: 'Sign in with SSO using an administrator account before disabling password login',
      });
      return;
    }

    // Validate the merged configuration before mutating the file-backed DAO's
    // cached object. Environment overrides use the same resolver as runtime.
    if (smartRouting) {
      const effective = await getSmartRoutingConfig({
        ...systemConfig?.smartRouting,
        ...smartRouting,
      });
      if (
        effective.enabled &&
        effective.embeddingProvider === 'google_gemini' &&
        (!effective.googleCloudProject?.trim() ||
          !effective.googleCloudLocation?.trim() ||
          !effective.embeddingModel?.trim())
      ) {
        res.status(400).json({
          message:
            'Smart routing with Google Cloud Gemini requires project, location, and embedding model.',
        });
        return;
      }
    }

    if (!systemConfig) {
      systemConfig = {
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: '',
          bearerAuthHeaderName: 'Authorization',
          jsonBodyLimit: '1mb',
          skipAuth: false,
        },
        install: {
          pythonIndexUrl: '',
          npmRegistry: '',
          baseUrl: '', // blank = unset, resolved when read
        },
        smartRouting: {
          enabled: false,
          dbUrl: '',
          basePacingDelayMs: undefined,
          embeddingProvider: 'openai',
          embeddingDimensions: undefined,
          llmProviderBaseUrl: '',
          llmProviderApiKey: '',
          embeddingModel: '',
          azureOpenaiEndpoint: '',
          azureOpenaiApiKey: '',
          azureOpenaiApiVersion: '',
          azureOpenaiEmbeddingDeployment: '',
        },
        toolResultCompression: {
          enabled: false,
          minTokens: 2000,
          maxOutputTokens: 1200,
          strategy: 'auto',
          binaryPayloadMaxTokens: DEFAULT_BINARY_PAYLOAD_MAX_TOKENS,
          excludedServers: [],
        },
        oauthServer: cloneDefaultOAuthServerConfig(),
        auth: {
          betterAuth: {},
        },
      };
    }

    if (!systemConfig.routing) {
      systemConfig.routing = {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth: true,
        bearerAuthKey: '',
        bearerAuthHeaderName: 'Authorization',
        jsonBodyLimit: '1mb',
        skipAuth: false,
      };
    }

    if (!systemConfig.install) {
      systemConfig.install = {
        pythonIndexUrl: '',
        npmRegistry: '',
        baseUrl: '', // blank = unset, resolved when read
      };
    }

    if (!systemConfig.smartRouting) {
      systemConfig.smartRouting = {
        enabled: false,
        dbUrl: '',
        basePacingDelayMs: undefined,
        embeddingProvider: 'openai',
        embeddingDimensions: undefined,
        llmProviderBaseUrl: '',
        llmProviderApiKey: '',
        embeddingModel: '',
        azureOpenaiEndpoint: '',
        azureOpenaiApiKey: '',
        azureOpenaiApiVersion: '',
        azureOpenaiEmbeddingDeployment: '',
      };
    }

    if (!systemConfig.toolResultCompression) {
      systemConfig.toolResultCompression = {
        enabled: false,
        minTokens: 2000,
        maxOutputTokens: 1200,
        strategy: 'auto',
        binaryPayloadMaxTokens: DEFAULT_BINARY_PAYLOAD_MAX_TOKENS,
        excludedServers: [],
      };
    }

    if (!systemConfig.oauthServer) {
      systemConfig.oauthServer = cloneDefaultOAuthServerConfig();
    }

    if (!systemConfig.oauthServer.dynamicRegistration) {
      const defaultConfig = cloneDefaultOAuthServerConfig();
      const defaultDynamic = defaultConfig.dynamicRegistration ?? {
        enabled: false,
        allowedGrantTypes: [],
        requiresAuthentication: false,
      };
      systemConfig.oauthServer.dynamicRegistration = {
        enabled: defaultDynamic.enabled ?? false,
        allowedGrantTypes: [
          ...(Array.isArray(defaultDynamic.allowedGrantTypes)
            ? defaultDynamic.allowedGrantTypes
            : []),
        ],
        requiresAuthentication: defaultDynamic.requiresAuthentication ?? false,
      };
    }

    if (!systemConfig.auth) {
      systemConfig.auth = {};
    }

    if (!systemConfig.auth.betterAuth) {
      systemConfig.auth.betterAuth = {};
    }

    if (routing) {
      if (typeof routing.enableGlobalRoute === 'boolean') {
        systemConfig.routing.enableGlobalRoute = routing.enableGlobalRoute;
      }

      if (typeof routing.globalRouteInstructions === 'string') {
        systemConfig.routing.globalRouteInstructions = routing.globalRouteInstructions;
      }

      if (conflictPolicy !== undefined) systemConfig.routing.groupServerNameConflict = conflictPolicy;

      if (typeof routing.enableGroupNameRoute === 'boolean') {
        systemConfig.routing.enableGroupNameRoute = routing.enableGroupNameRoute;
      }

      if (typeof routing.enableBearerAuth === 'boolean') {
        systemConfig.routing.enableBearerAuth = routing.enableBearerAuth;
      }

      if (typeof routing.bearerAuthKey === 'string') {
        systemConfig.routing.bearerAuthKey = routing.bearerAuthKey;
      }

      if (typeof routing.bearerAuthHeaderName === 'string') {
        systemConfig.routing.bearerAuthHeaderName = routing.bearerAuthHeaderName.trim();
      }

      if (typeof routing.allowAuthorizationPassthrough === 'boolean') {
        systemConfig.routing.allowAuthorizationPassthrough = routing.allowAuthorizationPassthrough;
      }

      if (typeof routing.jsonBodyLimit === 'string') {
        systemConfig.routing.jsonBodyLimit = routing.jsonBodyLimit.trim();
      }

      if (typeof routing.skipAuth === 'boolean') {
        systemConfig.routing.skipAuth = routing.skipAuth;
      }
    }

    if (install) {
      if (typeof install.pythonIndexUrl === 'string') {
        systemConfig.install.pythonIndexUrl = install.pythonIndexUrl;
      }
      if (typeof install.npmRegistry === 'string') {
        systemConfig.install.npmRegistry = install.npmRegistry;
      }
      if (typeof install.baseUrl === 'string') {
        systemConfig.install.baseUrl = install.baseUrl;
      }
      if (skillImportProxy !== undefined) systemConfig.install.skillImportProxy = skillImportProxy;
      if (gitMarketplaceProxy !== undefined) {
        systemConfig.install.gitMarketplaceProxy = gitMarketplaceProxy;
      }
      if (typeof allowUserSkillImport === 'boolean') {
        systemConfig.install.allowUserSkillImport = allowUserSkillImport;
      }
    }

    // Track smartRouting state and configuration changes
    const wasSmartRoutingEnabled = systemConfig.smartRouting.enabled || false;
    const previousSmartRoutingConfig = { ...systemConfig.smartRouting };
    let needsSync = false;

    if (smartRouting) {
      if (typeof smartRouting.embeddingProvider === 'string') {
        systemConfig.smartRouting.embeddingProvider = normalizeEmbeddingProvider(
          smartRouting.embeddingProvider,
        );
      }

      if (typeof smartRouting.embeddingEncodingFormat === 'string') {
        const normalized = smartRouting.embeddingEncodingFormat.trim().toLowerCase();
        systemConfig.smartRouting.embeddingEncodingFormat =
          normalized === 'base64' || normalized === 'float' ? normalized : 'auto';
      }

      if (
        typeof smartRouting.embeddingDimensions === 'number' &&
        Number.isSafeInteger(smartRouting.embeddingDimensions) &&
        smartRouting.embeddingDimensions > 0
      ) {
        systemConfig.smartRouting.embeddingDimensions = smartRouting.embeddingDimensions;
      } else if (smartRouting.embeddingDimensions === null) {
        systemConfig.smartRouting.embeddingDimensions = undefined;
      }

      if (typeof smartRouting.embeddingDimensionsApiPassthrough === 'boolean') {
        systemConfig.smartRouting.embeddingDimensionsApiPassthrough =
          smartRouting.embeddingDimensionsApiPassthrough;
      }

      if (typeof smartRouting.enabled === 'boolean') {
        // If enabling Smart Routing, validate required fields
        if (smartRouting.enabled) {
          const currentDbUrl =
            process.env.DB_URL || smartRouting.dbUrl || systemConfig.smartRouting.dbUrl;

          if (!currentDbUrl) {
            res.status(400).json({
              message:
                'Smart routing cannot be enabled without Database URL. Please provide DB URL.',
            });
            return;
          }

          const effectiveProviderRaw =
            process.env.SMART_ROUTING_EMBEDDING_PROVIDER ||
            (typeof smartRouting.embeddingProvider === 'string'
              ? smartRouting.embeddingProvider
              : systemConfig.smartRouting.embeddingProvider) ||
            'openai';
          const effectiveProvider = normalizeEmbeddingProvider(effectiveProviderRaw);

          if (effectiveProvider === 'google_gemini') {
            const project =
              process.env.GOOGLE_CLOUD_PROJECT ||
              smartRouting.googleCloudProject ||
              systemConfig.smartRouting.googleCloudProject;
            const location =
              process.env.GOOGLE_CLOUD_LOCATION ||
              smartRouting.googleCloudLocation ||
              systemConfig.smartRouting.googleCloudLocation ||
              'us-central1';
            const model =
              process.env.EMBEDDING_MODEL ||
              process.env.OPENAI_API_EMBEDDING_MODEL ||
              smartRouting.embeddingModel ||
              systemConfig.smartRouting.embeddingModel;
            if (!project?.trim() || !location?.trim() || !model?.trim()) {
              res.status(400).json({
                message:
                  'Smart routing with Google Cloud Gemini requires project, location, and embedding model.',
              });
              return;
            }
          } else if (effectiveProvider === 'azure_openai') {
            const currentAzureEndpoint =
              smartRouting.azureOpenaiEndpoint || systemConfig.smartRouting.azureOpenaiEndpoint;
            const currentAzureKey =
              smartRouting.azureOpenaiApiKey || systemConfig.smartRouting.azureOpenaiApiKey;
            const currentAzureDeployment =
              smartRouting.azureOpenaiEmbeddingDeployment ||
              systemConfig.smartRouting.azureOpenaiEmbeddingDeployment;
            const currentAzureApiVersion =
              smartRouting.azureOpenaiApiVersion || systemConfig.smartRouting.azureOpenaiApiVersion;

            if (
              !currentAzureEndpoint ||
              !currentAzureKey ||
              !currentAzureApiVersion ||
              !currentAzureDeployment
            ) {
              res.status(400).json({
                message:
                  'Smart routing cannot be enabled without Azure OpenAI configuration. Please provide endpoint, API key, embedding deployment, and API version.',
              });
              return;
            }
          } else {
            // Get current LLM provider config values, preferring new values from request
            const currentLlmProviderApiKey =
              typeof smartRouting.llmProviderApiKey === 'string'
                ? smartRouting.llmProviderApiKey.trim()
                : (systemConfig.smartRouting.llmProviderApiKey || '').trim();
            const currentLlmProviderBaseUrl =
              typeof smartRouting.llmProviderBaseUrl === 'string'
                ? smartRouting.llmProviderBaseUrl.trim()
                : (systemConfig.smartRouting.llmProviderBaseUrl || '').trim();
            const currentEmbeddingModel =
              typeof smartRouting.embeddingModel === 'string'
                ? smartRouting.embeddingModel.trim()
                : (systemConfig.smartRouting.embeddingModel || '').trim();

            if (!currentLlmProviderApiKey || !currentLlmProviderBaseUrl || !currentEmbeddingModel) {
              res.status(400).json({
                message:
                  'Smart routing cannot be enabled without LLM provider configuration. Please provide API key, API base URL, and embedding model.',
              });
              return;
            }
          }
        }
        systemConfig.smartRouting.enabled = smartRouting.enabled;
      }
      if (typeof smartRouting.dbUrl === 'string') {
        systemConfig.smartRouting.dbUrl = smartRouting.dbUrl?.trim();
      }
      if (
        typeof smartRouting.basePacingDelayMs === 'number' &&
        !isNaN(smartRouting.basePacingDelayMs) &&
        smartRouting.basePacingDelayMs >= 0
      ) {
        systemConfig.smartRouting.basePacingDelayMs = Math.floor(smartRouting.basePacingDelayMs);
      } else if (smartRouting.basePacingDelayMs === null) {
        systemConfig.smartRouting.basePacingDelayMs = undefined;
      }
      if (typeof smartRouting.googleCloudProject === 'string') {
        systemConfig.smartRouting.googleCloudProject = smartRouting.googleCloudProject.trim();
      }
      if (typeof smartRouting.googleCloudLocation === 'string') {
        systemConfig.smartRouting.googleCloudLocation = smartRouting.googleCloudLocation.trim();
      }
      if (typeof smartRouting.llmProviderBaseUrl === 'string') {
        systemConfig.smartRouting.llmProviderBaseUrl = smartRouting.llmProviderBaseUrl?.trim();
      }
      if (typeof smartRouting.llmProviderApiKey === 'string') {
        systemConfig.smartRouting.llmProviderApiKey = smartRouting.llmProviderApiKey?.trim();
      }
      if (typeof smartRouting.embeddingModel === 'string') {
        systemConfig.smartRouting.embeddingModel = smartRouting.embeddingModel?.trim();
      }

      if (typeof smartRouting.azureOpenaiEndpoint === 'string') {
        systemConfig.smartRouting.azureOpenaiEndpoint = smartRouting.azureOpenaiEndpoint?.trim();
      }
      if (typeof smartRouting.azureOpenaiApiKey === 'string') {
        systemConfig.smartRouting.azureOpenaiApiKey = smartRouting.azureOpenaiApiKey?.trim();
      }
      if (typeof smartRouting.azureOpenaiApiVersion === 'string') {
        systemConfig.smartRouting.azureOpenaiApiVersion =
          smartRouting.azureOpenaiApiVersion?.trim();
      }
      if (typeof smartRouting.azureOpenaiEmbeddingDeployment === 'string') {
        systemConfig.smartRouting.azureOpenaiEmbeddingDeployment =
          smartRouting.azureOpenaiEmbeddingDeployment?.trim();
      }
      if (typeof smartRouting.azureOpenaiEmbeddingModel === 'string') {
        systemConfig.smartRouting.azureOpenaiEmbeddingModel =
          smartRouting.azureOpenaiEmbeddingModel.trim();
      }

      if (typeof smartRouting.progressiveDisclosure === 'boolean') {
        systemConfig.smartRouting.progressiveDisclosure = smartRouting.progressiveDisclosure;
      }

      if (typeof smartRouting.serverDescriptionMode === 'string') {
        // Same normalization as getSmartRoutingConfig(), so the API and the env var agree
        const normalized = smartRouting.serverDescriptionMode.trim().toLowerCase();
        systemConfig.smartRouting.serverDescriptionMode = normalized === 'full' ? 'full' : 'names';
      }

      // Stored verbatim, not trimmed: the trailing space is part of a task prefix
      if (typeof smartRouting.embeddingQueryPrefix === 'string') {
        systemConfig.smartRouting.embeddingQueryPrefix = smartRouting.embeddingQueryPrefix;
      }
      if (typeof smartRouting.embeddingDocumentPrefix === 'string') {
        systemConfig.smartRouting.embeddingDocumentPrefix = smartRouting.embeddingDocumentPrefix;
      }

      if (
        typeof smartRouting.embeddingMaxTokens === 'number' &&
        !isNaN(smartRouting.embeddingMaxTokens)
      ) {
        systemConfig.smartRouting.embeddingMaxTokens = smartRouting.embeddingMaxTokens;
      } else if (smartRouting.embeddingMaxTokens === null) {
        // null explicitly clears the override, restoring the per-model default
        systemConfig.smartRouting.embeddingMaxTokens = undefined;
      }

      // Search-time settings: null clears them back to the default, and none of
      // them touches the stored embeddings, so they do not trigger a re-sync.
      if (smartRouting.similarityThreshold === null) {
        systemConfig.smartRouting.similarityThreshold = undefined;
      } else if (smartRouting.similarityThreshold !== undefined) {
        const threshold = parseSimilarityThreshold(smartRouting.similarityThreshold);
        if (threshold === undefined) {
          res.status(400).json({
            success: false,
            message: 'smartRouting.similarityThreshold must be a number between 0 and 1',
          });
          return;
        }
        systemConfig.smartRouting.similarityThreshold = threshold;
      }

      if (smartRouting.fullSchemaTopN === null) {
        systemConfig.smartRouting.fullSchemaTopN = undefined;
      } else if (smartRouting.fullSchemaTopN !== undefined) {
        const topN = parseFullSchemaTopN(smartRouting.fullSchemaTopN);
        if (topN === undefined) {
          res.status(400).json({
            success: false,
            message: 'smartRouting.fullSchemaTopN must be a non-negative integer',
          });
          return;
        }
        systemConfig.smartRouting.fullSchemaTopN = topN;
      }

      if (smartRouting.toolDefinitionFields === null) {
        systemConfig.smartRouting.toolDefinitionFields = undefined;
      } else if (smartRouting.toolDefinitionFields !== undefined) {
        // An array only: the comma-separated form is for the env var
        const fields = Array.isArray(smartRouting.toolDefinitionFields)
          ? parseToolDefinitionFields(smartRouting.toolDefinitionFields)
          : undefined;
        if (fields === undefined) {
          res.status(400).json({
            success: false,
            message: `smartRouting.toolDefinitionFields must be an array of: ${TOOL_DEFINITION_FIELDS.join(', ')}`,
          });
          return;
        }
        systemConfig.smartRouting.toolDefinitionFields = fields;
      }

      if (smartRouting.codeMode && typeof smartRouting.codeMode === 'object') {
        const incoming = smartRouting.codeMode as Record<string, unknown>;
        const nextCodeMode = {
          ...(systemConfig.smartRouting.codeMode ?? {}),
        } as Record<string, unknown>;

        if (incoming.enabled !== undefined) {
          if (typeof incoming.enabled !== 'boolean') {
            res.status(400).json({
              success: false,
              message: 'smartRouting.codeMode.enabled must be a boolean',
            });
            return;
          }
          nextCodeMode.enabled = incoming.enabled;
        }

        if (incoming.readOnlyVariantEnabled !== undefined) {
          if (typeof incoming.readOnlyVariantEnabled !== 'boolean') {
            res.status(400).json({
              success: false,
              message: 'smartRouting.codeMode.readOnlyVariantEnabled must be a boolean',
            });
            return;
          }
          nextCodeMode.readOnlyVariantEnabled = incoming.readOnlyVariantEnabled;
        }

        for (const field of Object.keys(CODE_MODE_LIMIT_BOUNDS) as CodeModeNumericField[]) {
          if (incoming[field] === null) {
            delete nextCodeMode[field];
          } else if (incoming[field] !== undefined) {
            const parsed = parseCodeModeInteger(incoming[field], field);
            if (parsed === undefined) {
              const { min, max } = CODE_MODE_LIMIT_BOUNDS[field];
              res.status(400).json({
                success: false,
                message: `smartRouting.codeMode.${field} must be an integer between ${min} and ${max}`,
              });
              return;
            }
            nextCodeMode[field] = parsed;
          }
        }

        systemConfig.smartRouting.codeMode = normalizeCodeModeConfig(nextCodeMode);
      }

      // Check if we need to sync embeddings
      const isNowEnabled = systemConfig.smartRouting.enabled || false;
      const hasConfigChanged =
        previousSmartRoutingConfig.dbUrl !== systemConfig.smartRouting.dbUrl ||
        previousSmartRoutingConfig.embeddingProvider !==
          systemConfig.smartRouting.embeddingProvider ||
        previousSmartRoutingConfig.googleCloudProject !==
          systemConfig.smartRouting.googleCloudProject ||
        previousSmartRoutingConfig.googleCloudLocation !==
          systemConfig.smartRouting.googleCloudLocation ||
        previousSmartRoutingConfig.embeddingEncodingFormat !==
          systemConfig.smartRouting.embeddingEncodingFormat ||
        previousSmartRoutingConfig.embeddingDimensions !==
          systemConfig.smartRouting.embeddingDimensions ||
        previousSmartRoutingConfig.embeddingDimensionsApiPassthrough !==
          systemConfig.smartRouting.embeddingDimensionsApiPassthrough ||
        previousSmartRoutingConfig.llmProviderBaseUrl !==
          systemConfig.smartRouting.llmProviderBaseUrl ||
        previousSmartRoutingConfig.llmProviderApiKey !==
          systemConfig.smartRouting.llmProviderApiKey ||
        previousSmartRoutingConfig.embeddingModel !== systemConfig.smartRouting.embeddingModel ||
        previousSmartRoutingConfig.azureOpenaiEndpoint !==
          systemConfig.smartRouting.azureOpenaiEndpoint ||
        previousSmartRoutingConfig.azureOpenaiApiKey !==
          systemConfig.smartRouting.azureOpenaiApiKey ||
        previousSmartRoutingConfig.azureOpenaiApiVersion !==
          systemConfig.smartRouting.azureOpenaiApiVersion ||
        previousSmartRoutingConfig.azureOpenaiEmbeddingDeployment !==
          systemConfig.smartRouting.azureOpenaiEmbeddingDeployment ||
        previousSmartRoutingConfig.azureOpenaiEmbeddingModel !==
          systemConfig.smartRouting.azureOpenaiEmbeddingModel ||
        (previousSmartRoutingConfig.embeddingDocumentPrefix ?? '') !==
          (systemConfig.smartRouting.embeddingDocumentPrefix ?? '') ||
        previousSmartRoutingConfig.embeddingMaxTokens !==
          systemConfig.smartRouting.embeddingMaxTokens;

      // Sync if: first time enabling OR smart routing is enabled and any config changed
      needsSync = (!wasSmartRoutingEnabled && isNowEnabled) || (isNowEnabled && hasConfigChanged);
    }

    if (toolResultCompression) {
      const target = systemConfig.toolResultCompression;
      if (typeof toolResultCompression.enabled === 'boolean') {
        target.enabled = toolResultCompression.enabled;
      }
      if (
        typeof toolResultCompression.minTokens === 'number' &&
        Number.isFinite(toolResultCompression.minTokens) &&
        toolResultCompression.minTokens > 0
      ) {
        target.minTokens = Math.floor(toolResultCompression.minTokens);
      }
      if (
        typeof toolResultCompression.maxOutputTokens === 'number' &&
        Number.isFinite(toolResultCompression.maxOutputTokens) &&
        toolResultCompression.maxOutputTokens > 0
      ) {
        target.maxOutputTokens = Math.floor(toolResultCompression.maxOutputTokens);
      }
      if (typeof toolResultCompression.strategy === 'string') {
        const normalized = toolResultCompression.strategy.trim().toLowerCase();
        target.strategy = ['auto', 'json', 'log', 'search', 'diff', 'text'].includes(normalized)
          ? (normalized as any)
          : 'auto';
      }
      if (
        typeof toolResultCompression.binaryPayloadMaxTokens === 'number' &&
        Number.isFinite(toolResultCompression.binaryPayloadMaxTokens) &&
        toolResultCompression.binaryPayloadMaxTokens >= 1
      ) {
        target.binaryPayloadMaxTokens = Math.floor(toolResultCompression.binaryPayloadMaxTokens);
      }
      if (Array.isArray(toolResultCompression.excludedServers)) {
        target.excludedServers = normalizeExcludedServers(toolResultCompression.excludedServers);
      }
    }

    if (oauthServer) {
      const target = systemConfig.oauthServer;
      if (typeof oauthServer.alwaysShowApprovalScreen === 'boolean') {
        target.alwaysShowApprovalScreen = oauthServer.alwaysShowApprovalScreen;
      }
      if (typeof oauthServer.approvalLifetime === 'number') {
        target.approvalLifetime = oauthServer.approvalLifetime;
      }
      if (typeof oauthServer.enabled === 'boolean') {
        target.enabled = oauthServer.enabled;
      }
      if (typeof oauthServer.accessTokenLifetime === 'number') {
        target.accessTokenLifetime = oauthServer.accessTokenLifetime;
      }
      if (typeof oauthServer.refreshTokenLifetime === 'number') {
        target.refreshTokenLifetime = oauthServer.refreshTokenLifetime;
      }
      if (typeof oauthServer.authorizationCodeLifetime === 'number') {
        target.authorizationCodeLifetime = oauthServer.authorizationCodeLifetime;
      }
      if (typeof oauthServer.requireClientSecret === 'boolean') {
        target.requireClientSecret = oauthServer.requireClientSecret;
      }
      if (typeof oauthServer.requireState === 'boolean') {
        target.requireState = oauthServer.requireState;
      }
      if (Array.isArray(oauthServer.allowedScopes)) {
        target.allowedScopes = oauthServer.allowedScopes
          .filter((scope: any): scope is string => typeof scope === 'string')
          .map((scope: string) => scope.trim())
          .filter((scope: string) => scope.length > 0);
      }

      if (oauthServer.dynamicRegistration) {
        const dynamicTarget = target.dynamicRegistration || {
          enabled: false,
          allowedGrantTypes: ['authorization_code', 'refresh_token'],
          requiresAuthentication: false,
        };

        if (typeof oauthServer.dynamicRegistration.enabled === 'boolean') {
          dynamicTarget.enabled = oauthServer.dynamicRegistration.enabled;
        }

        if (Array.isArray(oauthServer.dynamicRegistration.allowedGrantTypes)) {
          dynamicTarget.allowedGrantTypes = oauthServer.dynamicRegistration.allowedGrantTypes
            .filter((grant: any): grant is string => typeof grant === 'string')
            .map((grant: string) => grant.trim())
            .filter((grant: string) => grant.length > 0);
        }

        if (typeof oauthServer.dynamicRegistration.requiresAuthentication === 'boolean') {
          dynamicTarget.requiresAuthentication =
            oauthServer.dynamicRegistration.requiresAuthentication;
        }

        if (
          typeof oauthServer.dynamicRegistration.clientTtl === 'number' &&
          Number.isFinite(oauthServer.dynamicRegistration.clientTtl) &&
          oauthServer.dynamicRegistration.clientTtl >= 0
        ) {
          dynamicTarget.clientTtl = Math.floor(oauthServer.dynamicRegistration.clientTtl);
        }

        target.dynamicRegistration = dynamicTarget;
      }
    }

    if (typeof auth?.allowRegistration === 'boolean') {
      systemConfig.auth.allowRegistration = auth.allowRegistration;
    }

    if (auth?.betterAuth) {
      const target = systemConfig.auth.betterAuth;
      const providersTarget = target.providers || {};

      if (typeof auth.betterAuth.enabled === 'boolean') {
        target.enabled = auth.betterAuth.enabled;
      }

      if (typeof auth.betterAuth.baseUrl === 'string') {
        target.baseUrl = auth.betterAuth.baseUrl.trim();
      }

      if (typeof auth.betterAuth.basePath === 'string') {
        target.basePath = auth.betterAuth.basePath.trim();
      }

      if (typeof auth.betterAuth.disablePasswordLogin === 'boolean') {
        target.disablePasswordLogin = auth.betterAuth.disablePasswordLogin;
      }

      if (allowedEmailDomainsUpdate !== undefined) {
        target.allowedEmailDomains = allowedEmailDomainsUpdate;
      }

      if (Array.isArray(auth.betterAuth.trustedOrigins)) {
        target.trustedOrigins = auth.betterAuth.trustedOrigins
          .filter((origin: any): origin is string => typeof origin === 'string')
          .map((origin: string) => origin.trim())
          .filter((origin: string) => origin.length > 0);
      }

      if (auth.betterAuth.providers) {
        if (typeof auth.betterAuth.providers.google?.enabled === 'boolean') {
          providersTarget.google = {
            ...(providersTarget.google || {}),
            enabled: auth.betterAuth.providers.google.enabled,
          };
        }

        if (typeof auth.betterAuth.providers.github?.enabled === 'boolean') {
          providersTarget.github = {
            ...(providersTarget.github || {}),
            enabled: auth.betterAuth.providers.github.enabled,
          };
        }

        if (auth.betterAuth.providers.oidc) {
          const oidcTarget = {
            ...(providersTarget.oidc || {}),
          };

          if (typeof auth.betterAuth.providers.oidc.enabled === 'boolean') {
            oidcTarget.enabled = auth.betterAuth.providers.oidc.enabled;
          }

          if (typeof auth.betterAuth.providers.oidc.providerId === 'string') {
            oidcTarget.providerId = auth.betterAuth.providers.oidc.providerId.trim();
          }

          if (typeof auth.betterAuth.providers.oidc.discoveryUrl === 'string') {
            oidcTarget.discoveryUrl = auth.betterAuth.providers.oidc.discoveryUrl.trim();
          }

          if (oidcLogoutRedirect !== undefined) {
            oidcTarget.logoutRedirectUrl = normalizedOidcLogoutRedirect;
          }

          if (typeof oidcEmailClaim === 'string') {
            oidcTarget.emailClaim = oidcEmailClaim.trim() || 'email';
          }
          if (Array.isArray(auth.betterAuth.providers.oidc.scopes)) {
            oidcTarget.scopes = auth.betterAuth.providers.oidc.scopes
              .filter((scope: any): scope is string => typeof scope === 'string')
              .map((scope: string) => scope.trim())
              .filter((scope: string) => scope.length > 0);
          }

          if (typeof auth.betterAuth.providers.oidc.pkce === 'boolean') {
            oidcTarget.pkce = auth.betterAuth.providers.oidc.pkce;
          }

          if (typeof auth.betterAuth.providers.oidc.prompt === 'string') {
            const promptValue = auth.betterAuth.providers.oidc.prompt.trim();
            oidcTarget.prompt = promptValue || undefined;
          } else if (auth.betterAuth.providers.oidc.prompt === null) {
            oidcTarget.prompt = undefined;
          }

          providersTarget.oidc = oidcTarget;
        }

        target.providers = providersTarget;
      }
    }

    if (typeof dashboardName === 'string') {
      systemConfig.dashboardName = dashboardName.trim();
    }

    if (typeof normalizeToolNames === 'boolean') {
      systemConfig.normalizeToolNames = normalizeToolNames;
    }

    if (typeof nameSeparator === 'string') {
      systemConfig.nameSeparator = nameSeparator;
    }

    if (typeof enableSessionRebuild === 'boolean') {
      systemConfig.enableSessionRebuild = enableSessionRebuild;
    }

    if (activityLog && typeof activityLog.storeToolPayload === 'boolean') {
      systemConfig.activityLog = {
        ...systemConfig.activityLog,
        storeToolPayload: activityLog.storeToolPayload,
      };
    }

    if (hasAuditUpdate) {
      systemConfig.audit = {
        ...systemConfig.audit,
        retentionDays: validatedAuditRetentionDays,
      };
    }

    if (fileStagingUpdate) {
      systemConfig.fileStaging = {
        ...resolveFileStagingSettings(systemConfig.fileStaging),
        ...fileStagingUpdate,
      };
    }

    if (hasNetworkUpdate) {
      systemConfig.network = {
        ...systemConfig.network,
        ...(network.allowedCidrs !== undefined
          ? { allowedCidrs: [...new Set<string>(network.allowedCidrs)] }
          : {}),
        ...(network.fakeIpExceptions !== undefined
          ? { fakeIpExceptions: network.fakeIpExceptions }
          : {}),
      };
    }

    if (toolPolicies !== undefined) systemConfig.toolPolicies = toolPolicies;

    if (hasAdminMcpUpdate) {
      systemConfig.adminMcp = {
        ...systemConfig.adminMcp,
        ...(typeof adminMcp.enabled === 'boolean' ? { enabled: adminMcp.enabled } : {}),
        ...(typeof adminMcp.readOnly === 'boolean' ? { readOnly: adminMcp.readOnly } : {}),
      };
    }

    // While password login is off, or will be once an enabled provider applies
    // it, a change that could shrink the set of administrators able to sign in
    // with SSO must leave one: turning the lock on or bringing it back into
    // force (a provider re-enabled), editing the allowlist, or switching off a
    // provider. Checked under the user-admin lock so a concurrent demotion
    // cannot pass the same check.
    const nextBetterAuthRuntime = resolveBetterAuthRuntimeConfig(systemConfig);
    const nextSsoProviderIds = getEnabledSsoProviderIds(nextBetterAuthRuntime);
    const ssoProviderRemoved = getEnabledSsoProviderIds(currentBetterAuthRuntime).some(
      (providerId) => !nextSsoProviderIds.includes(providerId),
    );
    const requiresUsableSsoAdmin =
      isPasswordLoginLockArmed(nextBetterAuthRuntime) &&
      (enablingPasswordLock ||
        !isPasswordLoginLockArmed(currentBetterAuthRuntime) ||
        allowedEmailDomainsUpdate !== undefined ||
        ssoProviderRemoved);

    // Save using DAO (supports both file and database modes)
    try {
      if (requiresUsableSsoAdmin) {
        await withUserAdminLock(async () => {
          if (
            !(await hasUsableSsoAdmin({
              allowedEmailDomains: nextBetterAuthRuntime.allowedEmailDomains,
              enabledProviderIds: nextSsoProviderIds,
            }))
          ) {
            throw new UserAdminConflict(NO_USABLE_SSO_ADMIN_MESSAGE);
          }
          await systemConfigDao.update(systemConfig);
        });
      } else {
        await systemConfigDao.update(systemConfig);
      }
      const changedFields = Object.keys(req.body ?? {}).flatMap((key) =>
        key === 'audit' ? (hasAuditUpdate ? ['audit.retentionDays'] : []) : [key],
      );
      await recordAuditEvent(req, {
        action: 'config.update',
        targetType: 'system_config',
        targetId: 'default',
        changedFields,
        changedFieldAllowlist: SYSTEM_CONFIG_AUDIT_FIELDS,
        ...(hasAuditUpdate ? { detail: { retentionDays: validatedAuditRetentionDays } } : {}),
      });

      await runAfterTransactionCommit(() => {
        setCachedSystemConfig(systemConfig);
        if (needsSync) {
          logger.log('SmartRouting configuration changed - syncing all existing server tools...');
          // Run sync asynchronously via the centralized scheduler to avoid blocking the response
          requestFullResync('SmartRouting configuration changed', { bumpGeneration: true }).catch(
            (error) => {
              logger.error('Failed to sync server tools embeddings:', error);
            },
          );
        }
      });
      res.json({
        success: true,
        data: systemConfig,
        message: 'System configuration updated successfully',
      });
    } catch (saveError) {
      if (saveError instanceof UserAdminConflict) {
        res.status(409).json({
          success: false,
          code: 'no_usable_sso_admin',
          message: saveError.message,
        });
        return;
      }
      logger.error('Failed to save system configuration:', saveError);
      res.status(500).json({
        success: false,
        message: 'Failed to save system configuration',
      });
    }
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Toggle prompt status for a specific server
export const togglePrompt = async (req: Request, res: Response): Promise<void> => {
  try {
    // Express already decodes route params once; preserve literal `%` sequences.
    const serverName = req.params.serverName;
    // Express already decodes route params once; preserve literal `%` sequences.
    const promptName = req.params.promptName;
    const { enabled } = req.body;

    if (
      !serverName ||
      !promptName ||
      ['__proto__', 'constructor', 'prototype'].includes(promptName)
    ) {
      res.status(400).json({
        success: false,
        message: 'Server name and prompt name are required',
      });
      return;
    }

    if (typeof enabled !== 'boolean') {
      res.status(400).json({
        success: false,
        message: 'Enabled status must be a boolean',
      });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) {
      return;
    }

    const serverDao = getServerDao();

    // Initialize prompts config if it doesn't exist
    const prompts = server.prompts || {};

    // Set the prompt's enabled state (preserve existing description if any)
    prompts[promptName] = { ...prompts[promptName], enabled };

    // Update via DAO (supports both file and database modes)
    const result = await serverDao.updatePrompts(serverName, prompts);

    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to save settings',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.prompt.toggle',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['prompts.enabled'],
      detail: { promptName, enabled },
    });

    await runAfterTransactionCommit(() => {
      broadcastPromptSettingsChanged();
    });

    res.json({
      success: true,
      message: `Prompt ${promptName} ${enabled ? 'enabled' : 'disabled'} successfully`,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Update prompt description for a specific server
export const updatePromptDescription = async (req: Request, res: Response): Promise<void> => {
  try {
    // Express already decodes route params once; preserve literal `%` sequences.
    const serverName = req.params.serverName;
    // Express already decodes route params once; preserve literal `%` sequences.
    const promptName = req.params.promptName;
    const { description } = req.body;

    if (
      !serverName ||
      !promptName ||
      ['__proto__', 'constructor', 'prototype'].includes(promptName)
    ) {
      res.status(400).json({
        success: false,
        message: 'Server name and prompt name are required',
      });
      return;
    }

    if (typeof description !== 'string') {
      res.status(400).json({
        success: false,
        message: 'Description must be a string',
      });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) {
      return;
    }

    const serverDao = getServerDao();

    // Initialize prompts config if it doesn't exist
    const prompts = server.prompts || {};

    // Set the prompt's description
    if (!prompts[promptName]) {
      prompts[promptName] = { enabled: true };
    }
    prompts[promptName].description = description;

    // Update via DAO (supports both file and database modes)
    const result = await serverDao.updatePrompts(serverName, prompts);

    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to save settings',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.prompt.description.update',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['prompts.description'],
      detail: { promptName },
    });

    await runAfterTransactionCommit(() => {
      broadcastPromptSettingsChanged();
    });

    res.json({
      success: true,
      message: `Prompt ${promptName} description updated successfully`,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

export const resetPromptDescription = async (req: Request, res: Response): Promise<void> => {
  try {
    const serverName = req.params.serverName;
    // Express already decodes route params once; preserve literal `%` sequences.
    const promptName = req.params.promptName;

    if (
      !serverName ||
      !promptName ||
      ['__proto__', 'constructor', 'prototype'].includes(promptName)
    ) {
      res.status(400).json({
        success: false,
        message: 'Server name and prompt name are required',
      });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) {
      return;
    }

    const serverDao = getServerDao();

    const prompts = clearDescriptionOverride(server.prompts || {}, promptName);
    const result = await serverDao.updatePrompts(serverName, prompts);

    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to save settings',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.prompt.description.reset',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['prompts.description'],
      detail: { promptName },
    });

    await runAfterTransactionCommit(() => {
      broadcastPromptSettingsChanged();
    });

    const defaultDescription =
      getServerByName(serverName)?.prompts.find((prompt) => prompt.name === promptName)
        ?.description || '';

    res.json({
      success: true,
      message: `Prompt ${promptName} description reset successfully`,
      data: {
        description: defaultDescription,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Toggle resource status for a specific server
export const toggleResource = async (req: Request, res: Response): Promise<void> => {
  try {
    // Express already decodes route params once; preserve literal `%` sequences.
    const serverName = req.params.serverName;
    // Express already decodes route params once; preserve literal `%` sequences.
    const resourceUri = req.params.resourceUri;
    const { enabled } = req.body;

    if (
      !serverName ||
      !resourceUri ||
      ['__proto__', 'constructor', 'prototype'].includes(resourceUri)
    ) {
      res.status(400).json({
        success: false,
        message: 'Server name and resource URI are required',
      });
      return;
    }

    if (typeof enabled !== 'boolean') {
      res.status(400).json({
        success: false,
        message: 'Enabled status must be a boolean',
      });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) {
      return;
    }

    const serverDao = getServerDao();

    // Initialize resources config if it doesn't exist
    const resources = server.resources || {};

    // Set the resource's enabled state (preserve existing description if any)
    resources[resourceUri] = { ...resources[resourceUri], enabled };

    // Update via DAO (supports both file and database modes)
    const result = await serverDao.updateResources(serverName, resources);

    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to save settings',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.resource.toggle',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['resources.enabled'],
      detail: { resourceUri, enabled },
    });

    await runAfterTransactionCommit(() => {
      broadcastResourceSettingsChanged();
    });

    res.json({
      success: true,
      message: `Resource ${resourceUri} ${enabled ? 'enabled' : 'disabled'} successfully`,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Update resource description for a specific server
export const updateResourceDescription = async (req: Request, res: Response): Promise<void> => {
  try {
    // Express already decodes route params once; preserve literal `%` sequences.
    const serverName = req.params.serverName;
    // Express already decodes route params once; preserve literal `%` sequences.
    const resourceUri = req.params.resourceUri;
    const { description } = req.body;

    if (
      !serverName ||
      !resourceUri ||
      ['__proto__', 'constructor', 'prototype'].includes(resourceUri)
    ) {
      res.status(400).json({
        success: false,
        message: 'Server name and resource URI are required',
      });
      return;
    }

    if (typeof description !== 'string') {
      res.status(400).json({
        success: false,
        message: 'Description must be a string',
      });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) {
      return;
    }

    const serverDao = getServerDao();

    // Initialize resources config if it doesn't exist
    const resources = server.resources || {};

    // Set the resource's description
    if (!resources[resourceUri]) {
      resources[resourceUri] = { enabled: true };
    }
    resources[resourceUri].description = description;

    // Update via DAO (supports both file and database modes)
    const result = await serverDao.updateResources(serverName, resources);

    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to save settings',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.resource.description.update',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['resources.description'],
      detail: { resourceUri },
    });

    await runAfterTransactionCommit(() => {
      broadcastResourceSettingsChanged();
    });

    res.json({
      success: true,
      message: `Resource ${resourceUri} description updated successfully`,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

export const resetResourceDescription = async (req: Request, res: Response): Promise<void> => {
  try {
    const serverName = req.params.serverName;
    // Express already decodes route params once; preserve literal `%` sequences.
    const resourceUri = req.params.resourceUri;

    if (
      !serverName ||
      !resourceUri ||
      ['__proto__', 'constructor', 'prototype'].includes(resourceUri)
    ) {
      res.status(400).json({
        success: false,
        message: 'Server name and resource URI are required',
      });
      return;
    }

    const server = await loadAuthorizedServer(req, res, serverName);
    if (!server) {
      return;
    }

    const serverDao = getServerDao();

    const resources = clearDescriptionOverride(server.resources || {}, resourceUri);
    const result = await serverDao.updateResources(serverName, resources);

    if (!result) {
      res.status(500).json({
        success: false,
        message: 'Failed to save settings',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'server.resource.description.reset',
      targetType: 'server',
      targetId: serverName,
      changedFields: ['resources.description'],
      detail: { resourceUri },
    });

    await runAfterTransactionCommit(() => {
      broadcastResourceSettingsChanged();
    });

    const defaultDescription =
      getServerByName(serverName)?.resources.find((resource) => resource.uri === resourceUri)
        ?.description || '';

    res.json({
      success: true,
      message: `Resource ${resourceUri} description reset successfully`,
      data: {
        description: defaultDescription,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};
