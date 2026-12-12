import type { ServerConfig } from '../types/index.js';
import { summarizeErrorForLogging } from '../utils/serialization.js';
import { logger } from '../utils/logger.js';
import { loadServerConfig } from './oauthSettingsStore.js';
import { getServerByName } from './mcpService.js';
import { hasPersonalOAuth } from './personalOAuthService.js';
import { expandServerConfig } from './serverConfigEnvironment.js';

const OAUTH_RECONNECT_WAIT_TIMEOUT_MS = 3000;
const OAUTH_RECONNECT_WAIT_INTERVAL_MS = 50;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const hasExplicitSharedOAuthConfig = (config: ServerConfig): boolean => {
  const oauth = config.oauth;
  if (!oauth || hasPersonalOAuth(config)) {
    return false;
  }

  return Boolean(
    oauth.clientId ||
      oauth.authorizationServerMetadata ||
      oauth.authorizationParams ||
      oauth.authorizationEndpoint ||
      oauth.tokenEndpoint ||
      oauth.dynamicRegistration?.enabled ||
      oauth.dynamicRegistration?.issuer ||
      oauth.dynamicRegistration?.registrationEndpoint,
  );
};

export const shouldStartSharedOAuthOnReload = (config: ServerConfig): boolean =>
  config.enabled !== false &&
  Boolean(config.url) &&
  config.type !== 'openapi' &&
  hasExplicitSharedOAuthConfig(config) &&
  !config.oauth?.accessToken &&
  !config.oauth?.refreshToken;

export const waitForFreshAuthorizationUrl = async (
  serverName: string,
  previousPendingState?: string,
): Promise<ReturnType<typeof getServerByName>> => {
  const deadline = Date.now() + OAUTH_RECONNECT_WAIT_TIMEOUT_MS;
  let lastServerInfo: ReturnType<typeof getServerByName>;

  while (Date.now() <= deadline) {
    const serverInfo = getServerByName(serverName);
    lastServerInfo = serverInfo;

    const hasFreshUrl =
      serverInfo?.status === 'oauth_required' &&
      Boolean(serverInfo.oauth?.authorizationUrl) &&
      (!previousPendingState || serverInfo.oauth?.state !== previousPendingState);

    if (hasFreshUrl) {
      return serverInfo;
    }

    if (
      serverInfo &&
      serverInfo.status !== 'connecting' &&
      serverInfo.status !== 'oauth_required'
    ) {
      return serverInfo;
    }

    await sleep(OAUTH_RECONNECT_WAIT_INTERVAL_MS);
  }

  return lastServerInfo;
};

export interface EnsureSharedOAuthAfterReconnectOptions {
  /** Previous pending state before reconnect so stale/expired URLs are not treated as fresh. */
  previousPendingState?: string;
  /**
   * When true (e.g. reload), only trigger explicit authorization if the server has an explicit
   * shared OAuth configuration, avoiding unnecessary discovery against public unauthenticated servers.
   */
  requireExplicitOAuthConfig?: boolean;
}

/**
 * Connections (identified by their client) that already had a shared
 * authorization started, so overlapping disconnect/reload follow-ups for the
 * same handshake start one flow instead of racing to replace each other's
 * pending state.
 */
const authorizationStartedFor = new WeakSet<object>();

const hasFreshAuthorizationUrl = (
  serverInfo: ReturnType<typeof getServerByName>,
  previousPendingState?: string,
): boolean =>
  Boolean(serverInfo?.oauth?.authorizationUrl) &&
  (!previousPendingState || serverInfo?.oauth?.state !== previousPendingState);

const startSharedAuthorizationIfUnauthorized = async (
  serverName: string,
  options: EnsureSharedOAuthAfterReconnectOptions,
): Promise<void> => {
  const serverInfo = getServerByName(serverName);
  if (
    serverInfo?.status !== 'connected' ||
    hasFreshAuthorizationUrl(serverInfo, options.previousPendingState)
  ) {
    return;
  }

  const latestConfig = await loadServerConfig(serverName);
  if (
    !latestConfig ||
    latestConfig.enabled === false ||
    !latestConfig.url ||
    latestConfig.type === 'openapi' ||
    hasPersonalOAuth(latestConfig) ||
    latestConfig.oauth?.accessToken ||
    latestConfig.oauth?.refreshToken ||
    (options.requireExplicitOAuthConfig && !hasExplicitSharedOAuthConfig(latestConfig))
  ) {
    return;
  }

  const client = serverInfo.client;
  if (client) {
    if (authorizationStartedFor.has(client)) {
      return;
    }
    authorizationStartedFor.add(client);
  }

  const expandedConfig = await expandServerConfig(latestConfig);
  const {
    MCPHubOAuthProvider,
    OAuthAuthorizationRequiredError,
    OAuthDiscoveryUnavailableError,
  } = await import('./mcpOAuthProvider.js');
  const provider = await MCPHubOAuthProvider.create(serverName, expandedConfig, {});

  try {
    await provider.startMcpAuthorization();
  } catch (error) {
    if (error instanceof OAuthAuthorizationRequiredError) {
      return;
    }
    if (error instanceof OAuthDiscoveryUnavailableError) {
      logger.warn('OAuth discovery unavailable while starting shared authorization', {
        serverName,
      });
      return;
    }
    throw error;
  }
};

/**
 * Re-run the authorization check when a connect that outlasted the wait
 * settles. A connect superseded by a later reconnect is skipped: the later
 * reconnect schedules its own check.
 */
const startSharedAuthorizationWhenConnectSettles = (
  serverName: string,
  serverInfo: NonNullable<ReturnType<typeof getServerByName>>,
  connectingPromise: Promise<void>,
  options: EnsureSharedOAuthAfterReconnectOptions,
): void => {
  const { client, runtimeGeneration } = serverInfo;
  const settled = connectingPromise.then(
    () => undefined,
    () => undefined,
  );

  void settled
    .then(async () => {
      const current = getServerByName(serverName);
      if (current?.client !== client || current?.runtimeGeneration !== runtimeGeneration) {
        logger.log('Skipping shared OAuth check for a superseded connection', { serverName });
        return;
      }
      await startSharedAuthorizationIfUnauthorized(serverName, options);
    })
    .catch((error) => {
      logger.warn('Failed to start shared upstream OAuth authorization after slow reconnect', {
        serverName,
        error: summarizeErrorForLogging(error),
      });
    });
};

export const ensureSharedOAuthAuthorizationAfterReconnect = async (
  serverName: string,
  options: EnsureSharedOAuthAfterReconnectOptions = {},
): Promise<void> => {
  const serverInfo = await waitForFreshAuthorizationUrl(serverName, options.previousPendingState);
  if (hasFreshAuthorizationUrl(serverInfo, options.previousPendingState)) {
    return;
  }

  // `reconnectServer` only schedules the connect. When it outlasts the wait,
  // check again once it settles instead of giving up while still connecting.
  const connectingPromise = serverInfo?.connectingPromise;
  if (serverInfo && connectingPromise && serverInfo.status !== 'connected') {
    startSharedAuthorizationWhenConnectSettles(serverName, serverInfo, connectingPromise, options);
    return;
  }

  await startSharedAuthorizationIfUnauthorized(serverName, options);
};

export const refreshSharedOAuthAfterReload = async (
  serverName: string,
  serverConfig: ServerConfig,
): Promise<void> => {
  if (!shouldStartSharedOAuthOnReload(serverConfig)) {
    return;
  }

  try {
    await ensureSharedOAuthAuthorizationAfterReconnect(serverName, {
      previousPendingState: serverConfig.oauth?.pendingAuthorization?.state,
      requireExplicitOAuthConfig: true,
    });
  } catch (error) {
    logger.warn('Failed to start shared upstream OAuth authorization after reload', {
      serverName,
      error: summarizeErrorForLogging(error),
    });
  }
};
