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

export const ensureSharedOAuthAuthorizationAfterReconnect = async (
  serverName: string,
  options: EnsureSharedOAuthAfterReconnectOptions = {},
): Promise<void> => {
  const serverInfo = await waitForFreshAuthorizationUrl(serverName, options.previousPendingState);
  const hasFreshUrl =
    Boolean(serverInfo?.oauth?.authorizationUrl) &&
    (!options.previousPendingState || serverInfo?.oauth?.state !== options.previousPendingState);

  if (serverInfo?.status !== 'connected' || hasFreshUrl) {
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
