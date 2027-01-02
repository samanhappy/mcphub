import { exportGitMarketplace, gitMarketplace } from '../controllers/gitMarketplaceController.js';
import { claudeMarketplace } from '../controllers/claudeMarketplaceController.js';
import { marketplaceRoutes } from '../services/plugins/distributions/claudeHttp.js';
import { listMyOAuthApprovals, revokeMyOAuthApproval } from '../controllers/oauthApprovalController.js';
import {
  createPasskeyLoginOptions,
  createPasskeyRegistrationOptions,
  deleteMyPasskey,
  listMyPasskeys,
  loginWithPasskey,
  registerMyPasskey,
} from '../controllers/passkeyController.js';
import {
  disableMyTotp,
  enableMyTotp,
  getMyTotpStatus,
  loginWithTotp,
  regenerateMyRecoveryCodes,
  setupMyTotp,
} from '../controllers/totpController.js';
import { handleOAuthRelay } from '../controllers/oauthRelayController.js';
import { metrics } from '../controllers/metricsController.js';
import {
  checkMcpEventDelivery,
  deleteMcpEventSubscription,
  getMcpEventsManagement,
  receiveMcpEventRelay,
  updateMcpEventsSettings,
} from '../controllers/mcpEventsController.js';
import { managePersonalOAuth } from '../controllers/personalOAuthController.js';
import {
  copyMyCredential,
  copyUserCredential,
  listMyCredentials,
  updateMyCredential,
  listUserCredentials,
  updateUserCredential,
} from '../controllers/credentialBindingController.js';
import express from 'express';
import { maxMcpEventBytes } from '../services/mcpEventWebhook.js';
import { check } from 'express-validator';
import config from '../config/index.js';
import {
  getAllServers,
  getAllSettings,
  getServerConfig,
  getServerShareCandidates,
  createServer,
  batchCreateServers,
  previewOpenApiToolStatsHandler,
  previewGraphQLToolStatsHandler,
  updateServer,
  deleteServer,
  recheckRouteServerHandler,
  toggleServer,
  reloadServer,
  reinstallServerHandler,
  disconnectServerOAuth,
  authorizeServerOAuth,
  clearCache,
  toggleTool,
  batchToggleTools,
  updateToolDescription,
  updateToolFileStaging,
  updateServerStaging,
  resetToolDescription,
  updateToolHiddenParams,
  updateToolTags,
  updateToolResultCompression,
  togglePrompt,
  updatePromptDescription,
  resetPromptDescription,
  toggleResource,
  updateResourceDescription,
  resetResourceDescription,
  updateSystemConfig,
} from '../controllers/serverController.js';
import {
  getServerCostsHandler,
  getGroupCostsHandler,
} from '../controllers/contextCostController.js';
import {
  getSmartRoutingPerformance,
  reindexSmartRouting,
} from '../controllers/smartRoutingController.js';
import {
  getGroups,
  getGroup,
  createNewGroup,
  getGroupShareCandidates,
  batchCreateGroups,
  updateExistingGroup,
  deleteExistingGroup,
  addServerToExistingGroup,
  removeServerFromExistingGroup,
  getGroupServers,
  updateGroupServersBatch,
  getGroupServerConfigs,
  getGroupServerConfig,
  updateGroupServerTools,
} from '../controllers/groupController.js';
import {
  getUsers,
  getUser,
  createUser,
  updateExistingUser,
  deleteExistingUser,
  getUserStats,
} from '../controllers/userController.js';
import {
  getAllMarketServers,
  getMarketServer,
  getAllMarketCategories,
  getAllMarketTags,
  searchMarketServersByQuery,
  getMarketServersByCategory,
  getMarketServersByTag,
  getHostedMarketCatalog,
} from '../controllers/marketController.js';
import {
  getAllRegistryServers,
  getRegistryServerVersions,
  getRegistryServerVersion,
} from '../controllers/registryController.js';
import { getChangelogUpdateInfoHandler } from '../controllers/changelogController.js';
import {
  listDiscoveryServers,
  getDiscoveryServer,
  getDiscoveryServerInstall,
  listDiscoveryCategories,
  listDiscoveryTags,
  getMarketplaceWellKnown,
} from '../controllers/discoveryController.js';
import { login, register, getCurrentUser, changePassword } from '../controllers/authController.js';
import { getAllLogs, clearLogs, streamLogs } from '../controllers/logController.js';
import {
  getRuntimeConfig,
  getPublicConfig,
  getMcpSettingsJson,
} from '../controllers/configController.js';
import { callTool } from '../controllers/toolController.js';
import { getPrompt } from '../controllers/promptController.js';
import {
  setBuiltinPromptGroupLink,
  listBuiltinPrompts,
  getBuiltinPrompt,
  createBuiltinPrompt,
  updateBuiltinPrompt,
  deleteBuiltinPrompt,
} from '../controllers/builtinPromptController.js';
import {
  setBuiltinResourceGroupLink,
  listBuiltinResources,
  getBuiltinResource,
  createBuiltinResource,
  updateBuiltinResource,
  deleteBuiltinResource,
  readResource,
} from '../controllers/builtinResourceController.js';
import { listResourceTemplates, readResourceTemplate } from '../controllers/resourceTemplateController.js';
import { uploadMcpbFile, uploadMiddleware } from '../controllers/mcpbController.js';
import {
  assertStagingUploadLink,
  downloadStagedFile,
  rawStagingUploadBody,
  receiveStagedUpload,
  showStagingUploadPage,
} from '../controllers/fileStagingController.js';
import { healthCheck, livenessCheck, readinessCheck } from '../controllers/healthController.js';
import { replicaConfiguration } from '../middlewares/replicaConfig.js';
import { replicaStatus } from '../services/replicaService.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { getBetterAuthUser } from '../controllers/betterAuthController.js';
import { getCapabilities } from '../controllers/capabilityController.js';
import {
  getUserGroups,
  getUserGroup,
  createUserGroupHandler,
  updateUserGroupHandler,
  deleteUserGroupHandler,
  getUserGroupMembersHandler,
  updateUserGroupMembersHandler,
} from '../controllers/userGroupController.js';
import {
  getOpenAPISpec,
  getScopedOpenAPISpec,
  executeScopedOpenAPITool,
  getOpenAPIServers,
  getOpenAPIStats,
  executeToolViaOpenAPI,
  getGroupOpenAPISpec,
} from '../controllers/openApiController.js';
import { handleOAuthCallback } from '../controllers/oauthCallbackController.js';
import {
  getAuthorize,
  postAuthorize,
  postToken,
  getUserInfo,
  getMetadata,
  getProtectedResourceMetadata,
} from '../controllers/oauthServerController.js';
import {
  getAllClients,
  getClient,
  createClient,
  updateClient,
  deleteClient,
  regenerateSecret,
} from '../controllers/oauthClientController.js';
import {
  registerClient,
  getClientConfiguration,
  updateClientConfiguration,
  deleteClientRegistration,
} from '../controllers/oauthDynamicRegistrationController.js';
import { getCimdClientMetadata } from '../controllers/cimdClientMetadataController.js';
import {
  getBearerKeys,
  getPersonalBearerKeyServerOptions,
  createBearerKey,
  updateBearerKey,
  resetBearerKey,
  deleteBearerKey,
} from '../controllers/bearerKeyController.js';
import {
  checkActivityAvailable,
  getActivities,
  getActivityById,
  getActivityStats,
  getActivityFilterOptions,
  deleteOldActivities,
} from '../controllers/activityController.js';
import {
  checkAuditAvailable,
  cleanupAuditEvents,
  exportAuditEventsHandler,
  getAuditEvents,
} from '../controllers/auditController.js';
import {
  getHostedInternalRuntimeCatalog,
  receiveHostedInternalEvent,
} from '../controllers/hostedInternalController.js';
import {
  exportConfigTemplate,
  exportGroupAsTemplate,
  importConfigTemplate,
} from '../controllers/templateController.js';
import { auth } from '../middlewares/auth.js';
import { requireAdminMiddleware } from '../utils/requireAdmin.js';
import {
  brandingUploadMiddleware,
  deleteBrandingAsset,
  getPublicBrandingAsset,
  serveCustomFavicon,
  uploadBrandingAsset,
} from '../controllers/brandingController.js';
import { requireManagementPermission } from '../middlewares/managementPermission.js';
import {
  resolveBearerKeyFromParams,
  resolveGroupFromParams,
  resolveOAuthClientFromParams,
  resolveServerFromParams,
  resolveSkillFromParams,
} from '../middlewares/managementResourceResolvers.js';
import {
  deleteHostedSkill,
  discoverHostedSkills,
  getHostedSkillRevision,
  getHostedSkillShareCandidates,
  importHostedSkill,
  listHostedSkillRevisions,
  listHostedSkills,
  previewHostedSkillFile,
  previewHostedSkillRevisionFile,
  publishHostedSkill,
  requireSkillImportAllowed,
  restoreHostedSkillRevision,
  getGroupSkills,
  updateGroupHostedSkills,
  uploadSkillDirectory,
} from '../controllers/hostedSkillController.js';
import {
  getBetterAuthRuntimeConfig,
  setMountedSsoProviders,
} from '../services/betterAuthConfig.js';
import { registerBuiltinBackendExtensions } from '../extensions/loadBuiltinExtensions.js';
import {
  registerBackendExtensionPrincipalMiddlewares,
  registerBackendExtensionRoutes,
} from '../extensions/registry.js';
import {
  authAttemptRateLimiter,
  authRegistrationRateLimiter,
  authenticatedRouteRateLimiter,
  hostedInternalEventRateLimiter,
  mcpConnectionRateLimiter,
  mcpEventDeliveryRateLimiter,
  passkeyChallengeRateLimiter,
  spaPageRateLimiter,
  stagingDownloadRateLimiter,
  templateRateLimiter,
} from '../utils/rateLimit.js';

const router = express.Router();
const authenticatedRouter = express.Router();

/**
 * The authenticated management router, for the admin MCP endpoint (ADR 0007)
 * to dispatch management calls through the same gates, transactions and
 * audit as the dashboard API.
 */
export const getManagementRouter = (): express.Router => authenticatedRouter;

export const initRoutes = async (app: express.Application): Promise<void> => {
  const isTestEnv =
    process.env.NODE_ENV === 'test' ||
    process.env.JEST_WORKER_ID !== undefined ||
    process.env.VITEST_WORKER_ID !== undefined;
  const betterAuthConfig = await getBetterAuthRuntimeConfig();

  if (betterAuthConfig.enabled && !isTestEnv) {
    const [
      { auth: betterAuth, ensureBetterAuthSchema, registeredSsoProviders },
      { toNodeHandler },
    ] = await Promise.all([import('../betterAuth.js'), import('better-auth/node')]);
    await ensureBetterAuthSchema();
    const betterAuthPath = `${config.basePath}${betterAuthConfig.basePath}`;
    app.all(`${betterAuthPath}`, toNodeHandler(betterAuth));
    app.all(`${betterAuthPath}/*`, toNodeHandler(betterAuth));
    setMountedSsoProviders(registeredSsoProviders);
  }

  app.get(marketplaceRoutes(config.basePath), mcpConnectionRateLimiter, claudeMarketplace);

  // One-time staged file download (#1056). The single-use token in the URL is
  // the capability; mounted outside /api so an MCP client can fetch without a
  // dashboard session while every other staging route stays authenticated.
  app.get(
    `${config.basePath}/staging/download/:token`,
    stagingDownloadRateLimiter,
    downloadStagedFile,
  );

  // One-time browser upload (#1056 PR2). Same capability model as the download
  // link: the unguessable token is the authority, so the page needs no session.
  app.get(
    `${config.basePath}/staging/upload/:token`,
    stagingDownloadRateLimiter,
    showStagingUploadPage,
  );
  app.post(
    `${config.basePath}/staging/upload/:token`,
    stagingDownloadRateLimiter,
    assertStagingUploadLink,
    rawStagingUploadBody,
    receiveStagedUpload,
  );

  // Health check endpoint (no auth required, accessible at /health)
  app.get('/health', healthCheck);
  app.get('/livez', livenessCheck);
  app.get('/readyz', readinessCheck);
  app.get('/metrics', metrics);
  app.post(`${config.basePath}/events/authorize`, mcpEventDeliveryRateLimiter, checkMcpEventDelivery);
  app.post(
    `${config.basePath}/events/relay/:relay`,
    mcpEventDeliveryRateLimiter,
    express.raw({ type: 'application/json', inflate: false, limit: maxMcpEventBytes }),
    receiveMcpEventRelay,
  );

  // Hosted data-plane webhook ingress. HMAC-authenticated by INTERNAL_API_SECRET.
  app.post('/internal/v1/events', hostedInternalEventRateLimiter, receiveHostedInternalEvent);
  app.get(
    '/internal/v1/hosted/runtime-catalog',
    hostedInternalEventRateLimiter,
    getHostedInternalRuntimeCatalog,
  );

  const withBasePathAliases = (route: string): string | string[] =>
    config.basePath ? [`${config.basePath}${route}`, route] : route;

  // OAuth callback & relay endpoints (no auth required, public callback URL)
  app.get(withBasePathAliases('/oauth/relay/:name'), mcpConnectionRateLimiter, handleOAuthRelay);
  app.get(withBasePathAliases('/oauth/callback'), mcpConnectionRateLimiter, handleOAuthCallback);

  // OAuth Authorization Server endpoints (no auth required for OAuth flow)
  app.get(withBasePathAliases('/oauth/authorize'), mcpConnectionRateLimiter, getAuthorize);
  app.post(
    withBasePathAliases('/oauth/authorize'),
    express.urlencoded({ extended: true }),
    mcpConnectionRateLimiter,
    postAuthorize,
  );
  app.post(
    withBasePathAliases('/oauth/token'),
    express.urlencoded({ extended: true }),
    mcpConnectionRateLimiter,
    postToken,
  ); // Public endpoint for token exchange
  app.get(withBasePathAliases('/oauth/userinfo'), mcpConnectionRateLimiter, getUserInfo); // Validates OAuth token
  app.get(
    [
      ...(config.basePath ? [`${config.basePath}/.well-known/oauth-authorization-server`] : []),
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/:issuerPath(*)',
    ],
    mcpConnectionRateLimiter,
    getMetadata,
  ); // Public metadata endpoint (base-path, root compatibility alias, and RFC 8414 path-aware discovery)
  app.get(
    [
      ...(config.basePath
        ? [
            `${config.basePath}/.well-known/oauth-protected-resource`,
            `${config.basePath}/.well-known/oauth-protected-resource/:resourcePath(*)`,
          ]
        : []),
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/:resourcePath(*)',
    ],
    mcpConnectionRateLimiter,
    getProtectedResourceMetadata,
  ); // Public protected resource metadata (base-path and RFC 9728 path-aware discovery)

  // RFC 7591 Dynamic Client Registration endpoints (public for registration)
  app.post(withBasePathAliases('/oauth/register'), mcpConnectionRateLimiter, registerClient); // Register new OAuth client
  app.get(
    withBasePathAliases('/oauth/register/:clientId'),
    mcpConnectionRateLimiter,
    getClientConfiguration,
  ); // Read client configuration
  app.put(
    withBasePathAliases('/oauth/register/:clientId'),
    mcpConnectionRateLimiter,
    updateClientConfiguration,
  ); // Update client configuration
  app.delete(
    withBasePathAliases('/oauth/register/:clientId'),
    mcpConnectionRateLimiter,
    deleteClientRegistration,
  ); // Delete client registration

  // SEP-991 Client ID Metadata Document describing MCPHub as a client of upstream
  // authorization servers (public: the authorization server fetches it by URL)
  app.get(
    withBasePathAliases('/oauth/client-metadata.json'),
    mcpConnectionRateLimiter,
    getCimdClientMetadata,
  );

  authenticatedRouter.use(authenticatedRouteRateLimiter);
  authenticatedRouter.use(replicaConfiguration);
  // Backend extension principal resolution must precede every management route,
  // including `/cluster`, so authorization memos are seeded before any handler runs.
  registerBuiltinBackendExtensions();
  registerBackendExtensionPrincipalMiddlewares(authenticatedRouter);
  authenticatedRouter.get(
    '/cluster',
    requireManagementPermission('diagnostics.read'),
    (_req, res) => {
      if (!isReplicaMode()) { res.sendStatus(404); return; }
      res.json({ success: true, data: replicaStatus() });
    },
  );
  // `authenticatedRouter` is mounted at the end of this function, after the public
  // routes below have been registered on `router`. The order matters: the limiter
  // above is a path-less `use`, so it runs for every request that reaches the
  // sub-router - including ones that match no authenticated route and only fall
  // through to a public route such as POST /api/auth/login. Mounting last lets
  // those public routes match first, so they are governed by their own limiters
  // instead of consuming the shared authenticated-route budget.

  // API routes protected by auth middleware in middlewares/index.ts and rate limited here
  authenticatedRouter.get(
    '/users/:username/credentials',
    requireManagementPermission('credential.manage'),
    listUserCredentials,
  );
  authenticatedRouter.put(
    '/users/:username/credentials/:name',
    requireManagementPermission('credential.manage'),
    updateUserCredential,
  );
  authenticatedRouter.delete(
    '/users/:username/credentials/:name',
    requireManagementPermission('credential.manage'),
    updateUserCredential,
  );
  authenticatedRouter.post(
    '/users/:username/credentials/:name/copy',
    requireManagementPermission('credential.manage'),
    copyUserCredential,
  );
  authenticatedRouter.post(
    '/credentials/:name/copy',
    requireManagementPermission('credential.self.manage'),
    copyMyCredential,
  );
  authenticatedRouter.get(
    '/credentials',
    requireManagementPermission('credential.self.read'),
    listMyCredentials,
  );
  authenticatedRouter.put(
    '/credentials/:name',
    requireManagementPermission('credential.self.manage'),
    updateMyCredential,
  );
  authenticatedRouter.delete(
    '/credentials/:name',
    requireManagementPermission('credential.self.manage'),
    updateMyCredential,
  );
  authenticatedRouter.get('/oauth/approvals', listMyOAuthApprovals);
  authenticatedRouter.delete('/oauth/approvals/:approvalId', revokeMyOAuthApproval);
  authenticatedRouter.get('/servers', requireManagementPermission('server.list'), getAllServers);
  authenticatedRouter.get(
    '/servers/:name/share-candidates',
    requireManagementPermission('server.list'),
    getServerShareCandidates,
  );
  authenticatedRouter.get(
    '/servers/:name',
    requireManagementPermission('server.list'),
    getServerConfig,
  );
  authenticatedRouter.get('/settings', requireManagementPermission('settings.read'), getAllSettings);
  authenticatedRouter.post('/servers', requireManagementPermission('server.create'), createServer);
  authenticatedRouter.post(
    '/servers/batch',
    requireManagementPermission('server.create'),
    batchCreateServers,
  );
  authenticatedRouter.post(
    '/servers/openapi/tool-stats',
    requireManagementPermission('server.list'),
    previewOpenApiToolStatsHandler,
  );
  authenticatedRouter.post(
    '/servers/graphql/tool-stats',
    requireManagementPermission('server.list'),
    previewGraphQLToolStatsHandler,
  );
  authenticatedRouter.put(
    '/servers/:name',
    requireManagementPermission('server.manage', { resolveResource: resolveServerFromParams() }),
    updateServer,
  );
  authenticatedRouter.delete(
    '/servers/:name',
    requireManagementPermission('server.manage', { resolveResource: resolveServerFromParams() }),
    deleteServer,
  );
  authenticatedRouter.post(
    '/servers/:name/toggle',
    requireManagementPermission('server.manage', { resolveResource: resolveServerFromParams() }),
    toggleServer,
  );
  authenticatedRouter.post(
    '/servers/:name/reload',
    requireManagementPermission('server.manage', { resolveResource: resolveServerFromParams() }),
    reloadServer,
  );
  authenticatedRouter.post(
    '/servers/:name/route-check',
    requireManagementPermission('server.manage', { resolveResource: resolveServerFromParams() }),
    recheckRouteServerHandler,
  );
  authenticatedRouter.post(
    '/servers/:name/reinstall',
    requireManagementPermission('server.manage', { resolveResource: resolveServerFromParams() }),
    reinstallServerHandler,
  );
  authenticatedRouter.get('/servers/:name/oauth/personal', managePersonalOAuth);
  authenticatedRouter.post('/servers/:name/oauth/personal', managePersonalOAuth);
  authenticatedRouter.delete('/servers/:name/oauth/personal', managePersonalOAuth);
  authenticatedRouter.post(
    '/servers/:name/oauth/authorize',
    requireManagementPermission('server.manage', { resolveResource: resolveServerFromParams() }),
    authorizeServerOAuth,
  );
  authenticatedRouter.post(
    '/servers/:name/oauth/disconnect',
    requireManagementPermission('server.manage', { resolveResource: resolveServerFromParams() }),
    disconnectServerOAuth,
  );
  const requireServerManage = requireManagementPermission('server.manage', {
    resolveResource: resolveServerFromParams('serverName'),
  });
  authenticatedRouter.post('/servers/:serverName/tools/toggle', requireServerManage, batchToggleTools);
  authenticatedRouter.post(
    '/servers/:serverName/tools/:toolName/toggle',
    requireServerManage,
    toggleTool,
  );
  // File staging (#1056, design §9.5): per-tool opt-in and per-server trust.
  authenticatedRouter.patch(
    '/servers/:name/file-staging',
    requireManagementPermission('server.manage', { resolveResource: resolveServerFromParams() }),
    updateToolFileStaging,
  );
  authenticatedRouter.patch(
    '/servers/:name/staging',
    requireManagementPermission('server.manage', { resolveResource: resolveServerFromParams() }),
    updateServerStaging,
  );
  authenticatedRouter.put(
    '/servers/:serverName/tools/:toolName/description',
    requireServerManage,
    updateToolDescription,
  );
  authenticatedRouter.delete(
    '/servers/:serverName/tools/:toolName/description',
    requireServerManage,
    resetToolDescription,
  );
  authenticatedRouter.put(
    '/servers/:serverName/tools/:toolName/hidden-params',
    requireServerManage,
    updateToolHiddenParams,
  );
  authenticatedRouter.put(
    '/servers/:serverName/tools/:toolName/tags',
    requireServerManage,
    updateToolTags,
  );
  authenticatedRouter.put(
    '/servers/:serverName/tools/:toolName/result-compression',
    requireServerManage,
    updateToolResultCompression,
  );
  authenticatedRouter.post(
    '/servers/:serverName/prompts/:promptName/toggle',
    requireServerManage,
    togglePrompt,
  );
  authenticatedRouter.put(
    '/servers/:serverName/prompts/:promptName/description',
    requireServerManage,
    updatePromptDescription,
  );
  authenticatedRouter.delete(
    '/servers/:serverName/prompts/:promptName/description',
    requireServerManage,
    resetPromptDescription,
  );
  authenticatedRouter.post(
    '/servers/:serverName/resources/:resourceUri/toggle',
    requireServerManage,
    toggleResource,
  );
  authenticatedRouter.put(
    '/servers/:serverName/resources/:resourceUri/description',
    requireServerManage,
    updateResourceDescription,
  );
  authenticatedRouter.delete(
    '/servers/:serverName/resources/:resourceUri/description',
    requireServerManage,
    resetResourceDescription,
  );
  authenticatedRouter.put(
    '/system-config',
    requireManagementPermission('system.config.manage'),
    updateSystemConfig,
  );
  // Check management permission before multer reads the upload body into memory.
  authenticatedRouter.put(
    '/branding/:kind',
    requireManagementPermission('system.config.manage'),
    brandingUploadMiddleware,
    uploadBrandingAsset,
  );
  authenticatedRouter.delete(
    '/branding/:kind',
    requireManagementPermission('system.config.manage'),
    deleteBrandingAsset,
  );
  authenticatedRouter.get('/mcp-events', getMcpEventsManagement);
  authenticatedRouter.put(
    '/mcp-events',
    requireManagementPermission('system.config.manage'),
    updateMcpEventsSettings,
  );
  authenticatedRouter.delete('/mcp-events/subscriptions/:id', deleteMcpEventSubscription);
  authenticatedRouter.post(
    '/cache/clear',
    requireManagementPermission('diagnostics.manage'),
    clearCache,
  );

  // Context Footprint cost routes
  authenticatedRouter.get(
    '/cost/servers',
    requireManagementPermission('cost.read'),
    getServerCostsHandler,
  );
  authenticatedRouter.get(
    '/cost/groups',
    requireManagementPermission('cost.read'),
    getGroupCostsHandler,
  );

  // Smart Routing diagnostics and maintenance
  authenticatedRouter.get(
    '/smart-routing/performance',
    requireManagementPermission('system.config.read'),
    getSmartRoutingPerformance,
  );
  authenticatedRouter.post(
    '/smart-routing/reindex',
    requireManagementPermission('system.config.manage'),
    reindexSmartRouting,
  );

  // Group management routes
  authenticatedRouter.get('/groups', requireManagementPermission('group.read'), getGroups);
  authenticatedRouter.get(
    '/groups/:id/marketplace.zip',
    requireAdminMiddleware,
    templateRateLimiter,
    exportGitMarketplace,
  );
  const gitTarget = '/groups/:id/marketplace/git';
  const gitAdmin = [requireAdminMiddleware, templateRateLimiter];
  authenticatedRouter.get(gitTarget, ...gitAdmin, gitMarketplace('read'));
  authenticatedRouter.put(gitTarget, ...gitAdmin, gitMarketplace('save'));
  authenticatedRouter.delete(gitTarget, ...gitAdmin, gitMarketplace('delete'));
  authenticatedRouter.post(gitTarget + '/publish', ...gitAdmin, gitMarketplace('publish'));
  authenticatedRouter.get('/groups/:id', requireManagementPermission('group.read'), getGroup);
  authenticatedRouter.get(
    '/groups/:id/skills',
    requireManagementPermission('group.read'),
    getGroupSkills,
  );
  authenticatedRouter.get(
    '/groups/:id/share-candidates',
    requireManagementPermission('group.read'),
    getGroupShareCandidates,
  );
  authenticatedRouter.post('/groups', requireManagementPermission('group.create'), createNewGroup);
  authenticatedRouter.post(
    '/groups/batch',
    requireManagementPermission('group.create'),
    batchCreateGroups,
  );
  const requireGroupManage = requireManagementPermission('group.manage', {
    resolveResource: resolveGroupFromParams(),
  });
  authenticatedRouter.put('/groups/:id', requireGroupManage, updateExistingGroup);
  authenticatedRouter.patch('/groups/:id/skills', requireGroupManage, updateGroupHostedSkills);
  authenticatedRouter.delete('/groups/:id', requireGroupManage, deleteExistingGroup);
  authenticatedRouter.post('/groups/:id/servers', requireGroupManage, addServerToExistingGroup);
  authenticatedRouter.delete(
    '/groups/:id/servers/:serverName',
    requireGroupManage,
    removeServerFromExistingGroup,
  );
  authenticatedRouter.get(
    '/groups/:id/servers',
    requireManagementPermission('group.read'),
    getGroupServers,
  );
  // New route for batch updating servers in a group
  authenticatedRouter.put('/groups/:id/servers/batch', requireGroupManage, updateGroupServersBatch);
  // New routes for server configurations and tool management in groups
  authenticatedRouter.get(
    '/groups/:id/server-configs',
    requireManagementPermission('group.read'),
    getGroupServerConfigs,
  );
  authenticatedRouter.get(
    '/groups/:id/server-configs/:serverName',
    requireManagementPermission('group.read'),
    getGroupServerConfig,
  );
  authenticatedRouter.put(
    '/groups/:id/server-configs/:serverName/tools',
    requireGroupManage,
    updateGroupServerTools,
  );

  // User management routes (admin only)
  authenticatedRouter.get('/users', requireManagementPermission('user.read'), getUsers);
  authenticatedRouter.get('/users/:username', requireManagementPermission('user.read'), getUser);
  authenticatedRouter.post('/users', requireManagementPermission('user.manage'), createUser);
  authenticatedRouter.put(
    '/users/:username',
    requireManagementPermission('user.manage'),
    updateExistingUser,
  );
  authenticatedRouter.delete(
    '/users/:username',
    requireManagementPermission('user.manage'),
    deleteExistingUser,
  );

  // User group management routes (admin only)
  authenticatedRouter.get('/user-groups', requireManagementPermission('user.read'), getUserGroups);
  authenticatedRouter.get('/user-groups/:id', requireManagementPermission('user.read'), getUserGroup);
  authenticatedRouter.post(
    '/user-groups',
    requireManagementPermission('user.manage'),
    createUserGroupHandler,
  );
  authenticatedRouter.put(
    '/user-groups/:id',
    requireManagementPermission('user.manage'),
    updateUserGroupHandler,
  );
  authenticatedRouter.delete(
    '/user-groups/:id',
    requireManagementPermission('user.manage'),
    deleteUserGroupHandler,
  );
  authenticatedRouter.get(
    '/user-groups/:id/members',
    requireManagementPermission('user.read'),
    getUserGroupMembersHandler,
  );
  authenticatedRouter.put(
    '/user-groups/:id/members',
    requireManagementPermission('user.manage'),
    updateUserGroupMembersHandler,
  );
  authenticatedRouter.get(
    '/users-stats',
    requireManagementPermission('user.read'),
    getUserStats,
  );

  // OAuth Client management routes (admin only)
  authenticatedRouter.get(
    '/oauth/clients',
    requireManagementPermission('oauth.client.read'),
    getAllClients,
  );
  authenticatedRouter.get(
    '/oauth/clients/:clientId',
    requireManagementPermission('oauth.client.read'),
    getClient,
  );
  authenticatedRouter.post(
    '/oauth/clients',
    requireManagementPermission('oauth.client.create'),
    [
      check('name', 'Client name is required').not().isEmpty(),
      check('redirectUris', 'At least one redirect URI is required').isArray({ min: 1 }),
    ],
    createClient,
  );
  const requireOAuthClientManage = requireManagementPermission('oauth.client.self.manage', {
    resolveResource: resolveOAuthClientFromParams(),
  });
  authenticatedRouter.put('/oauth/clients/:clientId', requireOAuthClientManage, updateClient);
  authenticatedRouter.delete('/oauth/clients/:clientId', requireOAuthClientManage, deleteClient);
  authenticatedRouter.post(
    '/oauth/clients/:clientId/regenerate-secret',
    requireOAuthClientManage,
    regenerateSecret,
  );

  // Bearer authentication key management (admin only)
  // Personal passkeys. Adding one re-checks the current password, so failed
  // attempts also spend the login limiter's budget.
  authenticatedRouter.get('/auth/passkeys', listMyPasskeys);
  authenticatedRouter.post(
    '/auth/passkeys/registration/options',
    authAttemptRateLimiter,
    createPasskeyRegistrationOptions,
  );
  authenticatedRouter.post('/auth/passkeys', registerMyPasskey);
  authenticatedRouter.delete('/auth/passkeys/:id', deleteMyPasskey);

  // Personal TOTP two-factor authentication
  authenticatedRouter.get('/auth/totp/status', getMyTotpStatus);
  authenticatedRouter.post('/auth/totp/setup', authAttemptRateLimiter, setupMyTotp);
  authenticatedRouter.post('/auth/totp/enable', authAttemptRateLimiter, enableMyTotp);
  authenticatedRouter.post('/auth/totp/disable', authAttemptRateLimiter, disableMyTotp);
  authenticatedRouter.post(
    '/auth/totp/recovery-codes/regenerate',
    authAttemptRateLimiter,
    regenerateMyRecoveryCodes,
  );

  authenticatedRouter.get('/auth/keys', requireManagementPermission('key.self.read'), getBearerKeys);
  authenticatedRouter.get(
    '/auth/keys/server-options',
    requireManagementPermission('key.self.read'),
    getPersonalBearerKeyServerOptions,
  );
  authenticatedRouter.post(
    '/auth/keys',
    requireManagementPermission('key.self.create'),
    createBearerKey,
  );
  const requireBearerKeyManage = requireManagementPermission('key.self.manage', {
    resolveResource: resolveBearerKeyFromParams(),
  });
  authenticatedRouter.put('/auth/keys/:id', requireBearerKeyManage, updateBearerKey);
  authenticatedRouter.post('/auth/keys/:id/reset', requireBearerKeyManage, resetBearerKey);
  authenticatedRouter.delete('/auth/keys/:id', requireBearerKeyManage, deleteBearerKey);

  // Activity routes (database mode only)
  authenticatedRouter.get(
    '/activities/available',
    requireManagementPermission('activity.read'),
    checkActivityAvailable,
  );
  authenticatedRouter.get(
    '/activities',
    requireManagementPermission('activity.read'),
    getActivities,
  );
  authenticatedRouter.get(
    '/activities/stats',
    requireManagementPermission('activity.read'),
    getActivityStats,
  );
  authenticatedRouter.get(
    '/activities/filters',
    requireManagementPermission('activity.read'),
    getActivityFilterOptions,
  );
  authenticatedRouter.get(
    '/activities/:id',
    requireManagementPermission('activity.read'),
    getActivityById,
  );
  authenticatedRouter.delete(
    '/activities/cleanup',
    requireManagementPermission('diagnostics.manage'),
    deleteOldActivities,
  );

  // Configuration audit routes (PostgreSQL database mode only, admin only)
  authenticatedRouter.get(
    '/audit/available',
    requireManagementPermission('audit.read'),
    checkAuditAvailable,
  );
  authenticatedRouter.get('/audit', requireManagementPermission('audit.read'), getAuditEvents);
  authenticatedRouter.get(
    '/audit/export',
    requireManagementPermission('audit.export'),
    exportAuditEventsHandler,
  );
  authenticatedRouter.delete(
    '/audit/cleanup',
    requireManagementPermission('audit.manage'),
    cleanupAuditEvents,
  );

  // Configuration template routes
  authenticatedRouter.post(
    '/templates/export',
    templateRateLimiter,
    auth,
    requireManagementPermission('template.export'),
    exportConfigTemplate,
  );
  authenticatedRouter.get(
    '/templates/export/groups/:id',
    templateRateLimiter,
    auth,
    requireManagementPermission('template.export'),
    exportGroupAsTemplate,
  );
  authenticatedRouter.post(
    '/templates/import',
    templateRateLimiter,
    auth,
    requireManagementPermission('template.import'),
    importConfigTemplate,
  );

  // Prompt management routes
  authenticatedRouter.post('/mcp/:serverName/prompts/:promptName', getPrompt);

  // Built-in prompt management routes
  authenticatedRouter.get('/prompts', requireManagementPermission('prompt.list'), listBuiltinPrompts);
  authenticatedRouter.get(
    '/prompts/:id',
    requireManagementPermission('prompt.list'),
    getBuiltinPrompt,
  );
  authenticatedRouter.put(
    '/prompts/:id/groups/:groupId',
    requireManagementPermission('prompt.manage'),
    setBuiltinPromptGroupLink,
  );
  authenticatedRouter.post(
    '/prompts',
    requireManagementPermission('prompt.manage'),
    createBuiltinPrompt,
  );
  authenticatedRouter.put(
    '/prompts/:id',
    requireManagementPermission('prompt.manage'),
    updateBuiltinPrompt,
  );
  authenticatedRouter.delete(
    '/prompts/:id',
    requireManagementPermission('prompt.manage'),
    deleteBuiltinPrompt,
  );

  // Upstream resource templates use the same dashboard permission and MCP content policies.
  authenticatedRouter.get(
    '/resource-templates',
    requireManagementPermission('resource.list'),
    listResourceTemplates,
  );
  authenticatedRouter.post(
    '/resource-templates/read',
    requireManagementPermission('resource.list'),
    readResourceTemplate,
  );

  // Built-in resource management routes
  authenticatedRouter.get(
    '/resources',
    requireManagementPermission('resource.list'),
    listBuiltinResources,
  );
  authenticatedRouter.get(
    '/resources/:id',
    requireManagementPermission('resource.list'),
    getBuiltinResource,
  );
  authenticatedRouter.put(
    '/resources/:id/groups/:groupId',
    requireManagementPermission('resource.manage'),
    setBuiltinResourceGroupLink,
  );
  authenticatedRouter.post(
    '/resources',
    requireManagementPermission('resource.manage'),
    createBuiltinResource,
  );
  authenticatedRouter.put(
    '/resources/:id',
    requireManagementPermission('resource.manage'),
    updateBuiltinResource,
  );
  authenticatedRouter.delete(
    '/resources/:id',
    requireManagementPermission('resource.manage'),
    deleteBuiltinResource,
  );
  authenticatedRouter.post('/resources/read', readResource);

  authenticatedRouter.get('/skills', requireManagementPermission('skill.list'), listHostedSkills);
  authenticatedRouter.get(
    '/skills/discover',
    requireManagementPermission('skill.list'),
    discoverHostedSkills,
  );
  authenticatedRouter.get(
    '/skills/:id/file',
    requireManagementPermission('skill.list'),
    previewHostedSkillFile,
  );
  authenticatedRouter.get(
    '/skills/:id/share-candidates',
    requireManagementPermission('skill.list'),
    getHostedSkillShareCandidates,
  );
  authenticatedRouter.post(
    '/skills',
    requireSkillImportAllowed,
    requireManagementPermission('skill.create'),
    uploadSkillDirectory,
    importHostedSkill,
  );
  authenticatedRouter.put(
    '/skills/:id',
    requireManagementPermission('skill.manage', { resolveResource: resolveSkillFromParams() }),
    publishHostedSkill,
  );
  authenticatedRouter.delete(
    '/skills/:id',
    requireManagementPermission('skill.manage', { resolveResource: resolveSkillFromParams() }),
    deleteHostedSkill,
  );
  authenticatedRouter.get(
    '/skills/:id/revisions',
    requireManagementPermission('skill.manage', { resolveResource: resolveSkillFromParams() }),
    listHostedSkillRevisions,
  );
  authenticatedRouter.get(
    '/skills/:id/revisions/:revision',
    requireManagementPermission('skill.manage', { resolveResource: resolveSkillFromParams() }),
    getHostedSkillRevision,
  );
  authenticatedRouter.get(
    '/skills/:id/revisions/:revision/file',
    requireManagementPermission('skill.manage', { resolveResource: resolveSkillFromParams() }),
    previewHostedSkillRevisionFile,
  );
  authenticatedRouter.post(
    '/skills/:id/revisions/:revision/restore',
    requireManagementPermission('skill.manage', { resolveResource: resolveSkillFromParams() }),
    restoreHostedSkillRevision,
  );

  // MCPB upload routes. Admin-only: the handler replaces the code at the
  // deterministic `data/uploads/mcpb/server-<name>` path that existing stdio
  // server configurations point into, so an unprivileged upload would be a
  // second write path to the stdio execution boundary (GHSA-xf2m-3c3x-53vp).
  // The admin gate must run before `uploadMiddleware` so multer never stages a
  // non-admin upload body on disk.
  authenticatedRouter.post(
    '/mcpb/upload',
    requireAdminMiddleware,
    uploadMiddleware,
    uploadMcpbFile,
  );

  // Market routes
  authenticatedRouter.get(
    '/market/catalog',
    requireManagementPermission('market.read'),
    getHostedMarketCatalog,
  );
  authenticatedRouter.get(
    '/market/catalog/categories',
    requireManagementPermission('market.read'),
    getHostedMarketCatalog,
  );
  authenticatedRouter.get(
    '/market/catalog/featured',
    requireManagementPermission('market.read'),
    getHostedMarketCatalog,
  );
  authenticatedRouter.get(
    '/market/catalog/:author/:name',
    requireManagementPermission('market.read'),
    getHostedMarketCatalog,
  );
  authenticatedRouter.get(
    '/market/servers',
    requireManagementPermission('market.read'),
    getAllMarketServers,
  );
  authenticatedRouter.get(
    '/market/servers/search',
    requireManagementPermission('market.read'),
    searchMarketServersByQuery,
  );
  authenticatedRouter.get(
    '/market/servers/:name',
    requireManagementPermission('market.read'),
    getMarketServer,
  );
  authenticatedRouter.get(
    '/market/categories',
    requireManagementPermission('market.read'),
    getAllMarketCategories,
  );
  authenticatedRouter.get(
    '/market/categories/:category',
    requireManagementPermission('market.read'),
    getMarketServersByCategory,
  );
  authenticatedRouter.get(
    '/market/tags',
    requireManagementPermission('market.read'),
    getAllMarketTags,
  );
  authenticatedRouter.get(
    '/market/tags/:tag',
    requireManagementPermission('market.read'),
    getMarketServersByTag,
  );

  // Registry routes (proxy to official MCP registry)
  authenticatedRouter.get(
    '/registry/servers',
    requireManagementPermission('registry.read'),
    getAllRegistryServers,
  );
  authenticatedRouter.get(
    '/registry/servers/versions',
    requireManagementPermission('registry.read'),
    getRegistryServerVersions,
  );
  authenticatedRouter.get(
    '/registry/servers/version',
    requireManagementPermission('registry.read'),
    getRegistryServerVersion,
  );

  // Changelog routes (proxy to mcphub-web changelog API)
  authenticatedRouter.get('/changelog/update-info', getChangelogUpdateInfoHandler);

  // Log routes
  authenticatedRouter.get('/logs', requireManagementPermission('diagnostics.read'), getAllLogs);
  authenticatedRouter.delete('/logs', requireManagementPermission('diagnostics.manage'), clearLogs);
  authenticatedRouter.get(
    '/logs/stream',
    requireManagementPermission('diagnostics.read'),
    streamLogs,
  );

  // MCP settings export route
  authenticatedRouter.get(
    '/mcp-settings/export',
    requireManagementPermission('system.config.export'),
    getMcpSettingsJson,
  );

  // Better Auth user route requires authentication and shares the authenticated route limiter
  authenticatedRouter.get('/better-auth/user', getBetterAuthUser);
  authenticatedRouter.get('/auth/capabilities', getCapabilities);

  // Registered backend extension routes (behind auth + rate limit)
  registerBackendExtensionRoutes(authenticatedRouter);

  router.post(
    '/auth/login',
    [
      check('username', 'Username is required').not().isEmpty(),
      check('password', 'Password is required').not().isEmpty(),
    ],
    authAttemptRateLimiter,
    login,
  );

  router.post(
    '/auth/register',
    [
      check('username', 'Username is required').not().isEmpty(),
      check('password', 'Password must be at least 6 characters').isLength({ min: 6 }),
    ],
    authRegistrationRateLimiter,
    register,
  );

  // Public passkey sign-in; exempted from the /api auth gate in isApiAuthExemptPath
  router.post('/auth/passkey/options', passkeyChallengeRateLimiter, createPasskeyLoginOptions);


  router.post('/auth/passkey/login', authAttemptRateLimiter, loginWithPasskey);

  // Public TOTP second-factor completion; exempted in isApiAuthExemptPath
  router.post('/auth/totp/login', authAttemptRateLimiter, loginWithTotp);

  router.get('/auth/user', authenticatedRouteRateLimiter, auth, getCurrentUser);

  // Add change password route
  router.post(
    '/auth/change-password',
    authenticatedRouteRateLimiter,
    [
      auth,
      check('currentPassword', 'Current password is required').not().isEmpty(),
      check('newPassword', 'New password must be at least 6 characters').isLength({ min: 6 }),
    ],
    changePassword,
  );

  // Runtime configuration endpoint (no auth required for frontend initialization)
  app.get(`${config.basePath}/config`, getRuntimeConfig);

  // Public configuration endpoint (no auth required to check skipAuth setting)
  app.get(`${config.basePath}/public-config`, getPublicConfig);

  // Public branding asset endpoints (no auth required so login and consent screens load branding)
  app.get(`${config.basePath}/branding/:kind`, spaPageRateLimiter, getPublicBrandingAsset);
  app.get(`${config.basePath}/favicon.ico`, spaPageRateLimiter, serveCustomFavicon);

  // Public marketplace discovery API (issue #809). Off by default; enable via
  // systemConfig.discovery.enabled. When disabled, all of these return 404 to
  // avoid leaking the catalog. Designed for external MCP clients (OpenClaw,
  // Claude Desktop installers, etc.) to programmatically find servers in the
  // local market without dashboard auth.
  app.get('/.well-known/mcp-marketplace', getMarketplaceWellKnown);
  app.get(`${config.basePath}/discovery/servers`, listDiscoveryServers);
  app.get(`${config.basePath}/discovery/servers/:name`, getDiscoveryServer);
  app.get(`${config.basePath}/discovery/servers/:name/install`, getDiscoveryServerInstall);
  app.get(`${config.basePath}/discovery/categories`, listDiscoveryCategories);
  app.get(`${config.basePath}/discovery/tags`, listDiscoveryTags);

  const openAPIPrefix = `${config.basePath}/openapi`;
  const openAPISpecPaths = ['', '/:group'].flatMap((scope) =>
    ['json', 'yaml'].map((format) => `${openAPIPrefix}${scope}/openapi.${format}`),
  );
  const openAPIToolPaths = ['', '/:group'].map(
    (scope) => `${openAPIPrefix}${scope}/tools/:serverName/:toolName`,
  );
  app.get(openAPISpecPaths, mcpConnectionRateLimiter, getScopedOpenAPISpec);
  app.get(openAPIToolPaths, mcpConnectionRateLimiter, executeScopedOpenAPITool);
  app.post(openAPIToolPaths, mcpConnectionRateLimiter, executeScopedOpenAPITool);

  // OpenAPI generation endpoints
  app.get(`${config.basePath}/api/openapi.json`, getOpenAPISpec);
  app.get(`${config.basePath}/api/openapi.yaml`, getOpenAPISpec);
  app.get(`${config.basePath}/api/:name/openapi.json`, getGroupOpenAPISpec);
  app.get(`${config.basePath}/api/:name/openapi.yaml`, getGroupOpenAPISpec);
  app.get(`${config.basePath}/api/openapi/servers`, getOpenAPIServers);
  app.get(`${config.basePath}/api/openapi/stats`, getOpenAPIStats);

  // Keep the dashboard route ahead of the OpenAPI wildcard while preserving the
  // middleware chain it had on `authenticatedRouter`.
  app.post(
    `${config.basePath}/api/tools/call/:server`,
    authenticatedRouteRateLimiter,
    replicaConfiguration,
    callTool,
  );

  // OpenAPI-compatible tool execution endpoints
  app.get(`${config.basePath}/api/tools/:serverName/:toolName`, executeToolViaOpenAPI);
  app.post(`${config.basePath}/api/tools/:serverName/:toolName`, executeToolViaOpenAPI);
  app.get(`${config.basePath}/api/:name/tools/:serverName/:toolName`, executeToolViaOpenAPI);
  app.post(`${config.basePath}/api/:name/tools/:serverName/:toolName`, executeToolViaOpenAPI);

  // Mounted last so the public routes registered on `router` above are matched
  // before the shared authenticated-route rate limiter runs. See the comment on
  // `authenticatedRouter.use(authenticatedRouteRateLimiter)`.
  router.use(authenticatedRouter);

  app.use(`${config.basePath}/api`, router);
};

export default router;
