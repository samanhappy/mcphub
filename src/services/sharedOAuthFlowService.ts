import type { ServerConfig, UpstreamAuthorizationState } from '../types/index.js';
import { summarizeErrorForLogging } from '../utils/serialization.js';
import { logger } from '../utils/logger.js';
import { loadServerConfig } from './oauthSettingsStore.js';
import { getServerByName, reconnectServer } from './mcpService.js';
import { hasPersonalOAuth } from './personalOAuthService.js';
import { expandServerConfig } from './serverConfigEnvironment.js';
import { oauthStateRemainingMs } from '../utils/oauthStateTtl.js';

const OAUTH_RECONNECT_WAIT_TIMEOUT_MS = 3000;
const OAUTH_RECONNECT_WAIT_INTERVAL_MS = 50;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const hasExplicitSharedOAuthConfig = (config: ServerConfig): boolean => {
  const oauth = config.oauth;
  if (!oauth || oauth.enabled === false || hasPersonalOAuth(config)) {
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
  timeoutMs: number = OAUTH_RECONNECT_WAIT_TIMEOUT_MS,
): Promise<ReturnType<typeof getServerByName>> => {
  const deadline = Date.now() + timeoutMs;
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
      (serverInfo.status !== 'oauth_required' ||
        (!serverInfo.oauth?.authorizationUrl && !serverInfo.connectingPromise))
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

const isSameConnection = (
  serverName: string,
  client: unknown,
  runtimeGeneration: number | undefined,
): boolean => {
  const current = getServerByName(serverName);
  return current?.client === client && current?.runtimeGeneration === runtimeGeneration;
};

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
    latestConfig.oauth?.enabled === false ||
    hasPersonalOAuth(latestConfig) ||
    latestConfig.oauth?.accessToken ||
    latestConfig.oauth?.refreshToken ||
    (options.requireExplicitOAuthConfig && !hasExplicitSharedOAuthConfig(latestConfig))
  ) {
    return;
  }

  const { client, runtimeGeneration } = serverInfo;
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
  // Discovery can outlive this connection. If a later reconnect replaces it,
  // that reconnect's authorization must not be overwritten by this one.
  const provider = await MCPHubOAuthProvider.create(serverName, expandedConfig, {
    isCurrent: () => isSameConnection(serverName, client, runtimeGeneration),
  });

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
      if (!isSameConnection(serverName, client, runtimeGeneration)) {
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

/**
 * A stored authorization URL is handed out again only while at least this much
 * of its callback TTL remains, so the user has time to finish signing in
 * upstream before the callback would reject the state as expired.
 */
export const SHARED_OAUTH_MIN_REMAINING_MS = 5 * 60 * 1000;

/**
 * Upstream discovery and dynamic client registration run before a fresh URL is
 * published, so an explicit Authorize click waits longer than a background reload.
 */
const SHARED_OAUTH_AUTHORIZE_WAIT_TIMEOUT_MS = 15_000;

/**
 * What is known about upstream authorization, kept apart from the transport's
 * connection status (#1801). Alias of the shared `UpstreamAuthorizationState`
 * so existing call sites and tests keep their name.
 */
export type SharedOAuthAuthorizationState = UpstreamAuthorizationState;

export type SharedOAuthAuthorizationResult =
  | {
      status: 'authorization_required';
      authorizationUrl: string;
      /** Epoch ms after which the callback rejects this authorization. */
      expiresAt?: number;
      clientIdConfigured?: boolean;
    }
  | {
      status: 'connected';
      /**
       * Authorization knowledge for a connected server. `unknown` by default:
       * a live transport alone proves nothing about upstream authorization.
       */
      authorizationState?: SharedOAuthAuthorizationState;
    }
  /** The server is not waiting for a shared OAuth authorization; nothing was changed. */
  | { status: 'not_required'; serverStatus?: string }
  | { status: 'unavailable'; serverStatus?: string };

/**
 * One authorization start per server. A second Authorize request that arrives
 * while a reconnect is running shares its result instead of reconnecting
 * again, which would replace the state behind the URL the first caller was
 * just handed.
 */
const inFlightAuthorizations = new Map<string, Promise<SharedOAuthAuthorizationResult>>();

const toAuthorizationResult = (
  serverInfo: NonNullable<ReturnType<typeof getServerByName>>,
): SharedOAuthAuthorizationResult => {
  const createdAt = serverInfo.config?.oauth?.pendingAuthorization?.createdAt;
  return {
    status: 'authorization_required',
    authorizationUrl: serverInfo.oauth!.authorizationUrl!,
    expiresAt: createdAt === undefined ? undefined : Date.now() + oauthStateRemainingMs(createdAt),
    clientIdConfigured: serverInfo.oauth?.clientIdConfigured,
  };
};

/**
 * Return a shared-OAuth authorization URL the callback will still accept
 * (#1682). The stored URL is reused while enough of its TTL remains; otherwise
 * the server is reconnected so the transport, its provider, the new state and
 * its PKCE verifier all belong to the same instance. Starting a flow from a
 * detached provider would refresh the URL but leave the live transport unable
 * to exchange the code (the provider rejects a superseded state).
 */
const startExplicitSharedReauthorization = async (
  serverName: string,
  serverInfo: NonNullable<ReturnType<typeof getServerByName>>,
): Promise<void> => {
  const latestConfig = await loadServerConfig(serverName);
  if (
    !latestConfig ||
    latestConfig.enabled === false ||
    !latestConfig.url ||
    latestConfig.type === 'openapi' ||
    latestConfig.oauth?.enabled === false ||
    hasPersonalOAuth(latestConfig)
  ) {
    return;
  }

  const { client, runtimeGeneration } = serverInfo;
  const expandedConfig = await expandServerConfig(latestConfig);
  const {
    MCPHubOAuthProvider,
    OAuthAuthorizationRequiredError,
    OAuthDiscoveryUnavailableError,
  } = await import('./mcpOAuthProvider.js');
  const provider = await MCPHubOAuthProvider.create(serverName, expandedConfig, {
    isCurrent: () => isSameConnection(serverName, client, runtimeGeneration),
  });

  try {
    await provider.startMcpAuthorization();
  } catch (error) {
    if (error instanceof OAuthAuthorizationRequiredError) {
      return;
    }
    if (error instanceof OAuthDiscoveryUnavailableError) {
      logger.warn('OAuth discovery unavailable while starting shared re-authorization', {
        serverName,
      });
      return;
    }
    throw error;
  }
};

/**
 * Start an OAuth flow for an already-connected shared server (#1801). The live
 * transport is reused — no reconnect — so existing sessions survive. The
 * provider's redirect step normally flips the server status to oauth_required;
 * for a connected server that would misreport a healthy connection, so the
 * flow keeps the connected status and publishes only the authorization URL.
 */
const startConnectedSharedOAuthAuthorization = async (
  serverName: string,
  current: NonNullable<ReturnType<typeof getServerByName>>,
): Promise<SharedOAuthAuthorizationResult> => {
  const latestConfig = await loadServerConfig(serverName);
  if (
    !latestConfig ||
    latestConfig.enabled === false ||
    !latestConfig.url ||
    latestConfig.type === 'openapi' ||
    latestConfig.oauth?.enabled === false ||
    hasPersonalOAuth(latestConfig)
  ) {
    return { status: 'not_required', serverStatus: current.status };
  }

  const { client, runtimeGeneration } = current;
  const expandedConfig = await expandServerConfig(latestConfig);
  const {
    MCPHubOAuthProvider,
    OAuthAuthorizationRequiredError,
    OAuthDiscoveryUnavailableError,
  } = await import('./mcpOAuthProvider.js');
  const provider = await MCPHubOAuthProvider.create(serverName, expandedConfig, {
    isCurrent: () => isSameConnection(serverName, client, runtimeGeneration),
    keepConnectedStatus: true,
  });

  try {
    await provider.startMcpAuthorization();
  } catch (error) {
    if (error instanceof OAuthAuthorizationRequiredError) {
      // Expected completion: the redirect step stored the authorization URL.
    } else if (error instanceof OAuthDiscoveryUnavailableError) {
      logger.warn('OAuth discovery unavailable while starting connected authorization', {
        serverName,
      });
      return { status: 'unavailable', serverStatus: current.status };
    } else {
      throw error;
    }
  }

  const refreshed = getServerByName(serverName);
  const authorizationUrl = refreshed?.oauth?.authorizationUrl;
  if (!authorizationUrl) {
    return { status: 'unavailable', serverStatus: refreshed?.status };
  }
  return {
    status: 'authorization_required',
    authorizationUrl,
    expiresAt:
      refreshed.config?.oauth?.pendingAuthorization?.createdAt === undefined
        ? undefined
        : Date.now() +
          oauthStateRemainingMs(refreshed.config.oauth.pendingAuthorization.createdAt),
    clientIdConfigured: refreshed.oauth?.clientIdConfigured,
  };
};

export const getOrStartSharedOAuthAuthorization = (
  serverName: string,
): Promise<SharedOAuthAuthorizationResult> => {
  const inFlight = inFlightAuthorizations.get(serverName);
  if (inFlight) {
    return inFlight;
  }
  const started = startSharedOAuthAuthorization(serverName).finally(() => {
    inFlightAuthorizations.delete(serverName);
  });
  inFlightAuthorizations.set(serverName, started);
  return started;
};

const startSharedOAuthAuthorization = async (
  serverName: string,
): Promise<SharedOAuthAuthorizationResult> => {
  const current = getServerByName(serverName);
  const currentState = current?.oauth?.state;
  const pending = current?.config?.oauth?.pendingAuthorization;

  // A stored link whose callback is still well within its TTL is handed out
  // again for both waiting (#1682) and connected (#1801) servers: the connected
  // flow persists the same pendingAuthorization record (state + PKCE verifier)
  // while keeping the connected status, so a second Authorize click before the
  // first popup completes must reuse it instead of replacing the state and
  // verifier the first callback validates.
  if (
    (current?.status === 'oauth_required' || current?.status === 'connected') &&
    current.oauth?.authorizationUrl &&
    currentState &&
    pending?.state === currentState &&
    oauthStateRemainingMs(pending.createdAt) >= SHARED_OAUTH_MIN_REMAINING_MS
  ) {
    if (current.status !== 'connected') {
      return toAuthorizationResult(current);
    }
    // A connected server must not hand out its stored link after the latest
    // configuration stopped using shared OAuth: the endpoint would return a
    // live URL where a 409 is expected. Re-check the configuration before
    // reusing the connected link; a disabled flow falls through to the
    // connected path below, which reports not_required (#1812).
    const latestConfig = await loadServerConfig(serverName);
    if (
      latestConfig &&
      latestConfig.enabled !== false &&
      latestConfig.url &&
      latestConfig.type !== 'openapi' &&
      latestConfig.oauth?.enabled !== false &&
      !hasPersonalOAuth(latestConfig)
    ) {
      return toAuthorizationResult(current);
    }
  }

  // Only a server that is waiting for authorization is reconnected. Reconnecting
  // a healthy server (or one that does not use shared OAuth) would drop its live
  // sessions just to report that no authorization is needed. The transport is
  // live, but nothing here proves the stored credentials still work upstream,
  // so the dashboard sees authorizationState: 'unknown' rather than a silent
  // "no authorization needed" (#1801).
  if (current?.status === 'connected') {
    return startConnectedSharedOAuthAuthorization(serverName, current);
  }
  if (current?.status !== 'oauth_required' && !pending?.state) {
    return { status: 'not_required', serverStatus: current?.status };
  }

  const previousState = currentState ?? pending?.state;
  await reconnectServer(serverName);
  let refreshed = await waitForFreshAuthorizationUrl(
    serverName,
    previousState,
    SHARED_OAUTH_AUTHORIZE_WAIT_TIMEOUT_MS,
  );

  // Some upstreams accept an unauthenticated initialize/tools/list but still
  // require authorization for their tools, so the reconnect ends up connected
  // without publishing a URL. The server was waiting for authorization before
  // this request, so start it explicitly, as a disconnect or reload does.
  if (refreshed?.status === 'connected') {
    await ensureSharedOAuthAuthorizationAfterReconnect(serverName, {
      previousPendingState: previousState,
    });
    refreshed = getServerByName(serverName);
  } else if (
    refreshed?.status === 'oauth_required' &&
    !hasFreshAuthorizationUrl(refreshed, previousState)
  ) {
    // When an expired access token cannot be refreshed (e.g. no refresh_token),
    // reconnect settles into oauth_required without a URL. Start an explicit
    // re-authorization flow so the user can sign in again without disconnecting first.
    await startExplicitSharedReauthorization(serverName, refreshed);
    refreshed = getServerByName(serverName);
  }

  if (
    refreshed?.status === 'oauth_required' &&
    refreshed.oauth?.authorizationUrl &&
    (!previousState || refreshed.oauth.state !== previousState)
  ) {
    return toAuthorizationResult(refreshed);
  }

  if (refreshed?.status === 'connected') {
    return { status: 'connected', authorizationState: 'unknown' };
  }

  logger.warn('Shared OAuth authorization did not produce a fresh authorization URL', {
    serverName,
    serverStatus: refreshed?.status,
  });
  return { status: 'unavailable', serverStatus: refreshed?.status };
};
