import express from 'express';
import { warnMissingToolPolicyReferences } from './services/toolPolicyDiagnostics.js';
import {
  smartRoutingPathMiddleware,
  assertSmartRoutingNameAvailable,
} from './utils/smartRoutingPath.js';
import {
  getBearerKeyDao,
  getGroupDao,
  getOAuthClientDao,
  getOAuthTokenDao,
  getServerDao,
} from './dao/DaoFactory.js';
import cors, { type CorsOptions } from 'cors';
import config, { isWebDisabled } from './config/index.js';
import path from 'path';
import fs from 'fs';
import {
  initUpstreamServers,
  connected,
  cleanupAllServers,
  drainStdioTerminations,
  reconcileReplicaServers,
  STDIO_TERMINATION_DRAIN_BUDGET_MS,
} from './services/mcpService.js';
import { startReplicaSync, stopReplicaSync } from './services/replicaService.js';
import {
  closeLoginAuditPool,
  startAuditRetentionScheduler,
  stopAuditRetentionScheduler,
} from './services/auditService.js';
import { replicaRequestContext } from './middlewares/replicaConfig.js';
import { isReplicaMode } from './utils/replicaMode.js';
import { initMiddlewares } from './middlewares/index.js';
import { initRoutes } from './routes/index.js';
import {
  getFileStagingSettings,
  getStagingStateStore,
  isStagingRuntimeSupported,
} from './services/fileStaging/settings.js';
import { initI18n } from './utils/i18n.js';
import {
  handleSseConnection,
  handleSseMessage,
  handleMcpPostRequest,
  handleMcpOtherRequest,
  closeModernMcpHandler,
} from './services/sseService.js';
import { ensureUserGroupsBackfilled } from './services/userGroupService.js';
import { initializeDefaultUser } from './models/User.js';
import { sseUserContextMiddleware } from './middlewares/userContext.js';
import { shouldStoreHashedOAuthCredentials } from './utils/oauthCredentialHash.js';
import { findPackageRoot } from './utils/path.js';
import { getCurrentModuleDir } from './utils/moduleDir.js';
import { initOAuthProvider, getOAuthRouter } from './services/oauthService.js';
import { initOAuthServer } from './services/oauthServerService.js';
import { safeStringify } from './utils/serialization.js';
import { resolveTrustProxySetting } from './utils/proxyTrust.js';
import { resolveCorsOrigin } from './utils/corsOrigin.js';
import { setFrontendDistPath } from './utils/frontendShell.js';
import http from 'http';
import type { Socket } from 'net';
import { mcpConnectionRateLimiter, spaPageRateLimiter } from './utils/rateLimit.js';
import { closeHttpServer } from './utils/serverShutdown.js';
import { formatBoundAddress, listenOnAddress, resolveDisplayHost } from './utils/listenAddress.js';
import { exitAfterBindFailure } from './utils/bindFailureExit.js';
import { logger } from './utils/logger.js';
import { closeAdminMcpHandler, handleAdminMcpRequest } from './services/adminMcp/handler.js';
import { ADMIN_MCP_PATH } from './services/adminMcp/settings.js';
import { registerBuiltinBackendExtensions } from './extensions/loadBuiltinExtensions.js';
import {
  initializeBackendExtensions,
  shutdownBackendExtensions,
} from './extensions/registry.js';

/**
 * Get the directory of the current module
 * This is wrapped in a function to allow easy mocking in test environments
 */
function getCurrentFileDir(): string {
  // In test environments, use process.cwd() to avoid import.meta issues
  if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined) {
    return process.cwd();
  }

  try {
    return getCurrentModuleDir();
  } catch {
    // Fallback for environments where import.meta might not be available
    return process.cwd();
  }
}

export class AppServer {
  private app: express.Application;
  private server: http.Server | null = null;
  private connections = new Set<Socket>();
  private port: number | string;
  private host: string | undefined;
  private frontendPath: string | null = null;
  private basePath: string;
  private disableWeb: boolean;

  constructor() {
    this.app = express();
    this.app.use(replicaRequestContext);
    this.app.set('trust proxy', resolveTrustProxySetting());
    // Delegate-based CORS so the Host header is available for the same-host
    // check inside resolveCorsOrigin.
    this.app.use(
      cors(
        (
          req: import('express').Request,
          callback: (err: Error | null, options?: CorsOptions) => void,
        ) => {
          const origin = resolveCorsOrigin(
            req.headers.origin,
            req.headers.host,
            process.env.ALLOWED_ORIGINS,
          );
          callback(null, { origin: origin === false ? false : origin, credentials: true });
        },
      ),
    );
    this.port = config.port;
    this.host = config.host;
    this.basePath = config.basePath;
    this.disableWeb = isWebDisabled();
  }

  async initialize(): Promise<void> {
    try {
      // Initialize i18n before other components
      await initI18n();
      logger.log('i18n initialized successfully');

      // Initialize default admin user if no users exist
      await initializeDefaultUser();
      try {
        await ensureUserGroupsBackfilled();
      } catch (error) {
        logger.warn('Could not backfill first-class user groups:', error);
      }
      registerBuiltinBackendExtensions();
      await initializeBackendExtensions();
      await warnMissingToolPolicyReferences();

      // Replace raw bearer tokens stored by older versions with their hash
      try {
        const hashed = await getBearerKeyDao().hashLegacyTokens();
        if (hashed > 0) logger.log(`Hashed ${hashed} legacy bearer key(s)`);
      } catch (error) {
        // e.g. read-only settings file: unmigrated keys keep working until it is writable
        logger.warn('Could not hash legacy bearer keys:', error);
      }

      // Replace raw OAuth client secrets and tokens stored by older versions with their SHA-256 hash.
      // Opt-in: v1.4.2 and earlier cannot read the hashes.
      if (shouldStoreHashedOAuthCredentials()) {
        try {
          const hashedClients = await getOAuthClientDao().hashLegacySecrets();
          if (hashedClients > 0)
            logger.log(`Hashed ${hashedClients} legacy OAuth client secret(s)`);
        } catch (error) {
          // e.g. read-only settings file: unmigrated secrets keep working until it is writable
          logger.warn('Could not hash legacy OAuth client secrets:', error);
        }
        try {
          const hashedTokens = await getOAuthTokenDao().hashLegacyTokens();
          if (hashedTokens > 0) logger.log(`Hashed ${hashedTokens} legacy OAuth token(s)`);
        } catch (error) {
          // e.g. read-only settings file: unmigrated tokens keep working until it is writable
          logger.warn('Could not hash legacy OAuth tokens:', error);
        }
      }

      // Initialize OAuth provider if configured (for proxying upstream MCP OAuth)
      await initOAuthProvider();
      const oauthRouter = getOAuthRouter();
      if (oauthRouter) {
        // Mount OAuth router at the root level (before other routes)
        // This must be at root level as per MCP OAuth specification
        this.app.use(oauthRouter);
        logger.log('OAuth router mounted successfully');
      }

      // Initialize OAuth authorization server (for MCPHub's own OAuth)
      await initOAuthServer();

      {
        const [groups, servers] = await Promise.all([
          getGroupDao().findAll(),
          getServerDao().findAll(),
        ]);
        const serverNames = new Set(servers.map((server) => server.name));
        for (const group of groups) {
          if (serverNames.has(group.name)) {
            logger.warn(
              'Group and server share a route name. Use the group ID, rename one, or configure routing.groupServerNameConflict.',
              { groupName: group.name, groupId: group.id },
            );
          }
        }
        if (config.smartRoutingPath && config.smartRoutingPath !== '$smart') {
          for (const target of [...groups, ...servers])
            assertSmartRoutingNameAvailable(target.name);
          for (const group of groups) assertSmartRoutingNameAvailable(group.id);
        }
      }

      initMiddlewares(this.app);
      await initRoutes(this.app);

      // Admin MCP endpoint (ADR 0007): one path segment, so it never matches
      // `/:user/mcp/:group` or group routing, and it bypasses the data-plane
      // middleware. It answers 404 unless enabled.
      for (const method of ['post', 'get', 'delete'] as const) {
        this.app[method](
          `${this.basePath}${ADMIN_MCP_PATH}`,
          mcpConnectionRateLimiter,
          handleAdminMcpRequest,
        );
      }

      // Bring up the file-staging ledger before serving tool calls (#1056,
      // R4b): the process/DB lock must fail at startup, not on the first tool
      // call that needs staging. Failure is logged, never fatal.
      await this.initializeFileStaging();
      startAuditRetentionScheduler();

      logger.log('Server initialized successfully');

      const upstreamInitialization = initUpstreamServers()
        .then(async () => {
          logger.log('MCP server initialized successfully');

          // Original routes (global and group-based)
          this.app.get(
            `${this.basePath}/sse/:group(.*)?`,
            mcpConnectionRateLimiter,
            smartRoutingPathMiddleware,
            sseUserContextMiddleware,
            (req, res) => handleSseConnection(req, res),
          );
          this.app.post(
            `${this.basePath}/messages`,
            mcpConnectionRateLimiter,
            sseUserContextMiddleware,
            handleSseMessage,
          );
          this.app.post(
            `${this.basePath}/mcp/:group(.*)?`,
            mcpConnectionRateLimiter,
            smartRoutingPathMiddleware,
            sseUserContextMiddleware,
            handleMcpPostRequest,
          );
          this.app.get(
            `${this.basePath}/mcp/:group(.*)?`,
            mcpConnectionRateLimiter,
            smartRoutingPathMiddleware,
            sseUserContextMiddleware,
            handleMcpOtherRequest,
          );
          this.app.delete(
            `${this.basePath}/mcp/:group(.*)?`,
            mcpConnectionRateLimiter,
            smartRoutingPathMiddleware,
            sseUserContextMiddleware,
            handleMcpOtherRequest,
          );

          // User-scoped routes with user context middleware
          this.app.get(
            `${this.basePath}/:user/sse/:group(.*)?`,
            mcpConnectionRateLimiter,
            smartRoutingPathMiddleware,
            sseUserContextMiddleware,
            (req, res) => handleSseConnection(req, res),
          );
          this.app.post(
            `${this.basePath}/:user/messages`,
            mcpConnectionRateLimiter,
            sseUserContextMiddleware,
            handleSseMessage,
          );
          this.app.post(
            `${this.basePath}/:user/mcp/:group(.*)?`,
            mcpConnectionRateLimiter,
            smartRoutingPathMiddleware,
            sseUserContextMiddleware,
            handleMcpPostRequest,
          );
          this.app.get(
            `${this.basePath}/:user/mcp/:group(.*)?`,
            mcpConnectionRateLimiter,
            smartRoutingPathMiddleware,
            sseUserContextMiddleware,
            handleMcpOtherRequest,
          );
          this.app.delete(
            `${this.basePath}/:user/mcp/:group(.*)?`,
            mcpConnectionRateLimiter,
            smartRoutingPathMiddleware,
            sseUserContextMiddleware,
            handleMcpOtherRequest,
          );
          await startReplicaSync(reconcileReplicaServers);
        })
        .catch((error) => {
          logger.error('Error initializing MCP server', safeStringify({ error }));
          throw error;
        })
        .finally(() => {
          // Find and serve frontend
          this.findAndServeFrontend();
        });
      if (isReplicaMode()) await upstreamInitialization;
    } catch (error) {
      logger.error('Error initializing server', safeStringify({ error }));
      throw error;
    }
  }

  /**
   * Initialize the file-staging ledger when the feature is enabled (#1056).
   * A second instance sharing the staging state directory fails here on the
   * lock instead of on the first staging tool call. A failure (including a
   * disabled feature whose config read fails) must never prevent startup.
   */
  private async initializeFileStaging(): Promise<void> {
    try {
      const settings = await getFileStagingSettings();
      if (!settings.enabled) return;
      // Hosted and replica deployments have no single local staging root; do
      // not create directories or take the process lock there.
      if (!isStagingRuntimeSupported()) {
        logger.warn('File staging is enabled but this deployment mode does not support it');
        return;
      }
      await getStagingStateStore();
      logger.log('File staging ledger initialized');
    } catch (error) {
      logger.error('Failed to initialize the file staging ledger:', error);
    }
  }

  private findAndServeFrontend(): void {
    if (this.disableWeb) {
      logger.log('Web UI disabled via DISABLE_WEB=true. Server will run without frontend.');
      this.registerFrontendUnavailableRoute();
      return;
    }

    // Find frontend path
    this.frontendPath = this.findFrontendDistPath();
    // Register the discovered SPA build so server-rendered pages (e.g. the
    // OAuth consent screen) can boot the shell with injected context.
    setFrontendDistPath(this.frontendPath);

    if (this.frontendPath) {
      logger.log('Serving frontend', JSON.stringify({ frontendPath: this.frontendPath }));
      // Serve static files with base path
      this.app.use(this.basePath, express.static(this.frontendPath));

      // Add the wildcard route for SPA with base path
      if (fs.existsSync(path.join(this.frontendPath, 'index.html'))) {
        this.app.get(`${this.basePath}/*`, spaPageRateLimiter, (_req, res) => {
          res.sendFile(path.join(this.frontendPath!, 'index.html'));
        });

        // Also handle root redirect if base path is set
        if (this.basePath) {
          this.app.get('/', (_req, res) => {
            res.redirect(this.basePath);
          });
        }
      }
    } else {
      logger.warn('Frontend dist directory not found. Server will run without frontend.');
      this.registerFrontendUnavailableRoute();
    }
  }

  start(): void {
    this.server = listenOnAddress(
      this.app,
      this.port,
      this.host,
      () => {
        const displayUrl = `http://${resolveDisplayHost(this.host)}:${this.port}`;
        logger.log(
          `Server is running on port ${this.port} (bound to ${formatBoundAddress(this.server?.address())})`,
        );
        if (this.frontendPath && !this.disableWeb) {
          logger.log(`Open ${displayUrl} in your browser to access MCPHub UI`);
        } else {
          logger.log(`MCPHub API is running on ${displayUrl}, but the UI is not available`);
        }
      },
      (error) => {
        // Without this handler the error reaches the uncaught-exception guard, which logs it
        // and continues: the process then either keeps running with no HTTP listener or exits
        // with status 0, depending on what else holds the event loop open.
        //
        // Upstream stdio servers may already be starting; stop them rather than orphan them,
        // and wait for those terminations before exiting: process.exit() would cancel them.
        void exitAfterBindFailure({
          error,
          host: this.host,
          port: this.port,
          cleanupUpstreamServers: cleanupAllServers,
          drainUpstreamTerminations: drainStdioTerminations,
          budgetMs: STDIO_TERMINATION_DRAIN_BUDGET_MS,
        });
      },
    );
    this.server.on('connection', (socket) => {
      this.connections.add(socket);
      socket.once('close', () => this.connections.delete(socket));
    });
  }

  /**
   * Gracefully shutdown the server
   */
  async shutdown(): Promise<void> {
    logger.log('[SHUTDOWN] Starting graceful shutdown...');
    stopAuditRetentionScheduler();
    await stopReplicaSync();

    // Stop accepting new connections while existing requests finish within the grace period.
    const httpShutdown = this.server
      ? closeHttpServer(this.server, this.connections)
      : Promise.resolve();

    // In-flight calls still need their upstream clients until HTTP draining completes.
    await httpShutdown;

    // Close all MCP clients and stateless modern MCP exchanges.
    try {
      cleanupAllServers();
      await closeModernMcpHandler?.();
      await closeAdminMcpHandler?.();
      // Every caller of shutdown() calls process.exit() right afterwards. That
      // cancels the asynchronous half of an upstream termination, the tree-kill
      // spawn and the SIGKILL escalation, and leaves the descendants of an
      // `npx` wrapper running. This is the exit path that runs on every Ctrl-C
      // and service stop, so it is also the one that collects orphans.
      const settled = await drainStdioTerminations(STDIO_TERMINATION_DRAIN_BUDGET_MS);
      if (!settled) {
        logger.warn('[SHUTDOWN] Upstream stdio cleanup did not settle; possible orphans');
      }
      logger.log('[SHUTDOWN] MCP clients closed');
    } catch (error) {
      logger.error('[SHUTDOWN] Error closing MCP clients', safeStringify({ error }));
    }

    this.server = null;

    // Hand the staging lock back before the process exits: the next instance
    // would otherwise refuse to start until the heartbeat staleness window.
    try {
      const { releaseAllStagingProcessLocks } = await import('./services/fileStaging/processLock.js');
      await releaseAllStagingProcessLocks();
    } catch (error) {
      logger.error('[SHUTDOWN] Error releasing the staging lock', safeStringify({ error }));
    }

    // Tear down registered backend extensions before closing the database pool.
    await shutdownBackendExtensions();

    // Close database connection if in database mode
    await closeLoginAuditPool({ stopQueue: true }).catch(() => undefined);
    const useDatabase =
      process.env.USE_DB !== undefined ? process.env.USE_DB === 'true' : !!process.env.DB_URL;
    if (useDatabase) {
      try {
        const { closeDatabase } = await import('./db/connection.js');
        await closeDatabase();
        logger.log('[SHUTDOWN] Database connection closed');
      } catch (error) {
        logger.error('[SHUTDOWN] Error closing database', safeStringify({ error }));
      }
    }

    logger.log('[SHUTDOWN] Graceful shutdown completed');
  }

  connected(): boolean {
    return connected();
  }

  getApp(): express.Application {
    return this.app;
  }

  // Helper method to find frontend dist path in different environments
  private findFrontendDistPath(): string | null {
    // Debug flag for detailed logging
    const debug = process.env.DEBUG === 'true';
    const currentDir = getCurrentFileDir();

    if (debug) {
      logger.log('DEBUG: Current directory:', process.cwd());
      logger.log('DEBUG: Script directory:', currentDir);
    }

    // First, find the package root directory
    const packageRoot = this.findPackageRoot();

    if (debug) {
      logger.log('DEBUG: Using package root:', packageRoot);
    }

    if (!packageRoot) {
      logger.warn('Could not determine package root directory');
      return null;
    }

    // Check for frontend dist in the standard location
    const frontendDistPath = path.join(packageRoot, 'frontend', 'dist');

    if (debug) {
      logger.log(`DEBUG: Checking frontend at: ${frontendDistPath}`);
    }

    if (
      fs.existsSync(frontendDistPath) &&
      fs.existsSync(path.join(frontendDistPath, 'index.html'))
    ) {
      return frontendDistPath;
    }

    logger.warn('Frontend distribution not found', { frontendDistPath });
    return null;
  }

  // Helper method to find the package root (where package.json is located)
  private findPackageRoot(): string | null {
    // Use the shared utility function which properly handles ESM module paths
    const currentDir = getCurrentFileDir();
    return findPackageRoot(currentDir);
  }

  private registerFrontendUnavailableRoute(): void {
    const rootPath = this.basePath || '/';
    this.app.get(rootPath, (_req, res) => {
      res
        .status(404)
        .send('Frontend not found. MCPHub API is running, but the UI is not available.');
    });
  }
}

export default AppServer;
