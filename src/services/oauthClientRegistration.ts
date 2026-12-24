/**
 * OAuth 2.0 Dynamic Client Registration Service
 *
 * Implements dynamic client registration for upstream MCP servers based on:
 * - RFC7591: OAuth 2.0 Dynamic Client Registration Protocol
 * - RFC8414: OAuth 2.0 Authorization Server Metadata
 * - MCP Authorization Specification
 *
 * Uses the standard openid-client library for OAuth operations.
 */

import * as client from 'openid-client';
import { withReplicaLock } from './replicaLock.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { loadServerConfig } from './oauthSettingsStore.js';
import { expandServerConfig, getServerEnvironment } from './serverConfigEnvironment.js';
import { createFetchWithProxy, getProxyConfigFromEnv } from './proxy.js';
import { getSystemConfigDao, getUserDao } from '../dao/index.js';
import { ServerConfig } from '../types/index.js';
import { resolveInstallBaseUrl } from '../utils/installBaseUrl.js';
import { resolvePreferredRedirectUris } from '../utils/oauthRedirectUri.js';
import { logger } from '../utils/logger.js';
import { defaultOfflineScope } from '../utils/oauthAuthorizationParams.js';
import {
  assertSafeUrl,
  createRedirectValidatingFetch,
  UnsafeUrlError,
  type FetchLike,
} from '../utils/ssrf.js';
import {
  mutateOAuthSettings,
  persistClientCredentials,
  persistTokens,
} from './oauthSettingsStore.js';

interface RegisteredClientInfo {
  config: client.Configuration;
  clientId: string;
  clientSecret?: string;
  registrationAccessToken?: string;
  registrationClientUri?: string;
  expiresAt?: number;
  metadata: any;
}

// Cache for registered clients to avoid re-registering on every restart
const registeredClients = new Map<string, RegisteredClientInfo>();
const pendingRegistrations = new Map<string, Promise<RegisteredClientInfo>>();

export const createOAuthFetch = async (
  serverConfig?: ServerConfig,
  { rejectRedirects = false, explicitAuthorization = false } = {},
): Promise<FetchLike> => {
  const ownerUser = serverConfig?.owner
    ? await getUserDao().findByUsername(serverConfig.owner)
    : undefined;
  const allowInternal = ownerUser?.isAdmin === true;
  const serverId = explicitAuthorization ? serverConfig?.id : undefined;
  if (explicitAuthorization && serverConfig?.url) {
    await assertSafeUrl(serverConfig.url, { allowInternal, serverId });
  }
  const baseFetch =
    explicitAuthorization && serverConfig
      ? createFetchWithProxy(getProxyConfigFromEnv(await getServerEnvironment(serverConfig)))
      : fetch;
  const fetchWithTimeout: FetchLike = async (url, init) => {
    const response = await baseFetch(url, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(serverConfig?.options?.timeout || 30_000),
    });
    if (
      response.status >= 300 &&
      response.status < 400 &&
      (rejectRedirects || (explicitAuthorization && init?.method === 'POST'))
    )
      throw new Error('OAuth endpoint redirected');
    return response;
  };
  const safeFetch = createRedirectValidatingFetch(
    rejectRedirects || explicitAuthorization ? fetchWithTimeout : baseFetch,
    allowInternal,
    undefined,
    undefined,
    serverId,
  );
  if (!explicitAuthorization) return safeFetch;
  return async (input, init) => {
    try {
      return await safeFetch(input, init);
    } catch (error) {
      // SDK discovery falls back on missing metadata, but propagates TypeError.
      if (error instanceof UnsafeUrlError)
        throw new TypeError('OAuth discovery request blocked by URL policy', { cause: error });
      throw error;
    }
  };
};

const toOpenIdClientFetch =
  (fetchFn: FetchLike): client.CustomFetch =>
  (url, options) =>
    fetchFn(url, options as unknown as RequestInit);

export const removeRegisteredClient = (serverName: string): void => {
  registeredClients.delete(serverName);
};

const HTTP_TOKEN_CHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/;
const HTTP_TOKEN68_CHAR = /^[A-Za-z0-9\-._~+/]$/;

/**
 * Parse WWW-Authenticate header to extract resource server metadata URL
 * Following RFC9728 Protected Resource Metadata specification (Section 5.1)
 *
 * Example header:
 *   WWW-Authenticate: Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"
 * Also accepts the legacy `resource="..."` parameter as a fallback when `resource_metadata` is absent.
 */
export const parseWWWAuthenticateHeader = (header: string): string | null => {
  if (typeof header !== 'string' || !header) {
    return null;
  }

  const len = header.length;
  const skipWs = (idx: number): number => {
    while (idx < len && (header[idx] === ' ' || header[idx] === '\t')) {
      idx += 1;
    }
    return idx;
  };
  const readToken = (idx: number): [string, number] => {
    const start = idx;
    while (idx < len && HTTP_TOKEN_CHAR.test(header[idx])) {
      idx += 1;
    }
    return [header.slice(start, idx), idx];
  };
  const readToken68 = (idx: number): [string, number] => {
    const start = idx;
    while (idx < len && HTTP_TOKEN68_CHAR.test(header[idx])) {
      idx += 1;
    }
    if (idx === start) {
      return ['', start];
    }
    while (idx < len && header[idx] === '=') {
      idx += 1;
    }
    return [header.slice(start, idx), idx];
  };
  const readQuotedString = (idx: number): [string, number] | null => {
    idx += 1; // skip opening '"'
    let out = '';
    while (idx < len) {
      const ch = header[idx];
      if (ch === '\\') {
        idx += 1;
        if (idx >= len) {
          return null;
        }
        out += header[idx];
        idx += 1;
        continue;
      }
      if (ch === '"') {
        return [out, idx + 1];
      }
      out += ch;
      idx += 1;
    }
    return null;
  };

  let resourceMetadata: string | null = null;
  let legacyResource: string | null = null;
  let i = 0;

  while (i < len) {
    while (i < len && (header[i] === ' ' || header[i] === '\t' || header[i] === ',')) {
      i += 1;
    }
    if (i >= len) {
      break;
    }

    const iterStart = i;
    const [scheme, afterScheme] = readToken(i);
    if (!scheme) {
      break;
    }
    const isBearer = scheme.toLowerCase() === 'bearer';
    i = skipWs(afterScheme);
    if (i >= len) {
      break;
    }
    if (header[i] === ',') {
      i += 1;
      continue;
    }
    // Scheme must be separated from parameters/token68 by whitespace.
    if (i === afterScheme) {
      while (i < len && header[i] !== ',') {
        i += 1;
      }
      continue;
    }

    // RFC 9110 §11.6.1: a challenge starts with either a single token68 or #auth-param.
    const [token68, afterToken68] = readToken68(i);
    if (token68) {
      const afterToken68Ws = skipWs(afterToken68);
      if (afterToken68Ws >= len) {
        i = afterToken68Ws;
        continue;
      }
      if (header[afterToken68Ws] === ',') {
        i = afterToken68Ws + 1;
        continue;
      }
    }

    while (i < len) {
      i = skipWs(i);
      if (i >= len) {
        break;
      }
      if (header[i] === ',') {
        i += 1;
        continue;
      }

      const paramStart = i;
      const [word, afterWord] = readToken(i);
      if (!word) {
        break;
      }
      const afterWordWs = skipWs(afterWord);

      if (afterWordWs < len && header[afterWordWs] === '=') {
        i = skipWs(afterWordWs + 1);
        let value: string;
        if (i < len && header[i] === '"') {
          const quoted = readQuotedString(i);
          if (!quoted) {
            return resourceMetadata ?? legacyResource;
          }
          [value, i] = quoted;
        } else {
          const valStart = i;
          while (i < len && header[i] !== ',' && header[i] !== ' ' && header[i] !== '\t') {
            i += 1;
          }
          value = header.slice(valStart, i);
        }

        if (isBearer) {
          const trimmedValue = value.trim();
          const paramName = word.toLowerCase();
          if (trimmedValue) {
            if (paramName === 'resource_metadata' && resourceMetadata === null) {
              resourceMetadata = trimmedValue;
            } else if (paramName === 'resource' && legacyResource === null) {
              legacyResource = trimmedValue;
            }
          }
        }

        i = skipWs(i);
        if (i < len && header[i] === ',') {
          i += 1;
          continue;
        }
        break;
      }

      if (afterWordWs >= len) {
        i = afterWordWs;
        break;
      }
      if (header[afterWordWs] === ',') {
        // token68 parameter followed by next challenge
        i = afterWordWs + 1;
        break;
      }

      // Token followed by whitespace and another token/param: start of the next challenge.
      i = paramStart;
      break;
    }

    if (i === iterStart) {
      break;
    }
  }

  return resourceMetadata ?? legacyResource;
};

/**
 * Fetch protected resource metadata from MCP server
 * Following RFC9728 section 3
 *
 * @param resourceMetadataUrl - URL to fetch resource metadata (from WWW-Authenticate header)
 * @returns Authorization server URLs and other metadata
 */
export const fetchProtectedResourceMetadata = async (
  resourceMetadataUrl: string,
  fetchFn?: FetchLike,
): Promise<{
  authorization_servers: string[];
  resource?: string;
  [key: string]: any;
}> => {
  try {
    logger.log('Fetching protected resource metadata', { resourceMetadataUrl });

    const safeFetch = fetchFn ?? (await createOAuthFetch());
    const response = await safeFetch(resourceMetadataUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to fetch resource metadata: ${response.status} ${response.statusText}`,
      );
    }

    const metadata = await response.json();

    if (!metadata.authorization_servers || !Array.isArray(metadata.authorization_servers)) {
      throw new Error('Invalid resource metadata: missing authorization_servers field');
    }

    logger.log('Found authorization servers in protected resource metadata', {
      authorizationServerCount: metadata.authorization_servers.length,
    });
    return metadata;
  } catch (error) {
    logger.warn('Failed to fetch protected resource metadata', {
      resourceMetadataUrl,
      error,
    });
    throw error;
  }
};

/**
 * Fetch scopes from protected resource metadata by trying the well-known URL
 *
 * @param serverUrl - The MCP server URL
 * @returns Array of supported scopes or undefined if not available
 */
export const fetchScopesFromServer = async (
  serverUrl: string,
  fetchFn?: FetchLike,
): Promise<string[] | undefined> => {
  try {
    // Construct the well-known protected resource metadata URL
    // Format: https://example.com/.well-known/oauth-protected-resource/path/to/resource
    const url = new URL(serverUrl);
    const resourcePath = url.pathname + url.search;
    const wellKnownUrl = `${url.origin}/.well-known/oauth-protected-resource${resourcePath}`;

    logger.log('Attempting to fetch OAuth scopes from protected resource metadata', {
      wellKnownUrl,
    });

    const metadata = await fetchProtectedResourceMetadata(wellKnownUrl, fetchFn);

    if (metadata.scopes_supported && Array.isArray(metadata.scopes_supported)) {
      logger.log('Fetched OAuth scopes from server', {
        scopes: metadata.scopes_supported,
      });
      return metadata.scopes_supported as string[];
    }

    return undefined;
  } catch (error) {
    logger.log('Could not fetch OAuth scopes from server; continuing without discovery', {
      error,
    });
    return undefined;
  }
};

/**
 * Auto-detect OAuth configuration from 401 response
 * Following MCP Authorization Specification for automatic discovery
 *
 * @param wwwAuthenticateHeader - The WWW-Authenticate header value from 401 response
 * @param serverUrl - The MCP server URL that returned 401
 * @returns Issuer URL and resource URL for OAuth configuration
 */
export const autoDetectOAuthConfig = async (
  wwwAuthenticateHeader: string,
  serverUrl: string,
): Promise<{ issuer: string; resource: string; scopes?: string[] } | null> => {
  try {
    // Step 1: Parse WWW-Authenticate header to get resource metadata URL
    const resourceMetadataUrl = parseWWWAuthenticateHeader(wwwAuthenticateHeader);

    if (!resourceMetadataUrl) {
      logger.log('No resource metadata URL found in WWW-Authenticate header');
      return null;
    }

    // Step 2: Fetch protected resource metadata
    const resourceMetadata = await fetchProtectedResourceMetadata(resourceMetadataUrl);

    // Step 3: Select first authorization server (TODO: implement proper selection logic)
    const issuer = resourceMetadata.authorization_servers[0];

    if (!issuer) {
      throw new Error('No authorization servers found in resource metadata');
    }

    // Step 4: Determine resource URL (canonical URI of MCP server)
    const resource = resourceMetadata.resource || new URL(serverUrl).origin;

    // Step 5: Extract supported scopes from resource metadata
    const scopes = resourceMetadata.scopes_supported as string[] | undefined;

    logger.log('Auto-detected OAuth configuration', { issuer, resource, scopes });

    return { issuer, resource, scopes };
  } catch (error) {
    logger.error('Failed to auto-detect OAuth configuration', { error, serverUrl });
    return null;
  }
};

/**
 * Perform OAuth 2.0 issuer discovery to get authorization server metadata
 */
export const discoverIssuer = async (
  issuerUrl: string,
  clientId: string = 'mcphub-temp',
  clientSecret?: string,
): Promise<client.Configuration> => {
  try {
    logger.log('Discovering OAuth issuer', { issuerUrl });
    const server = new URL(issuerUrl);
    const safeFetch = await createOAuthFetch();

    const clientAuth = clientSecret ? client.ClientSecretPost(clientSecret) : client.None();

    const config = await client.discovery(server, clientId, undefined, clientAuth, {
      [client.customFetch]: toOpenIdClientFetch(safeFetch),
    });
    logger.log('Successfully discovered OAuth issuer', { issuerUrl });
    return config;
  } catch (error) {
    logger.error('Failed to discover OAuth issuer', { issuerUrl, error });
    throw new Error(
      `OAuth issuer discovery failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
};

/**
 * Register a new OAuth client dynamically using RFC7591
 * Can be called with auto-detected configuration from 401 response
 */
export const registerClient = async (
  serverName: string,
  serverConfig: ServerConfig,
  autoDetectedIssuer?: string,
  autoDetectedScopes?: string[],
): Promise<RegisteredClientInfo> => {
  // Check if we already have a registered client for this server
  const cached = registeredClients.get(serverName);
  if (cached && (!cached.expiresAt || cached.expiresAt > Date.now())) {
    logger.log('Using cached OAuth client', { serverName });
    return cached;
  }

  const pending = pendingRegistrations.get(serverName);
  if (pending) {
    return pending;
  }

  const registration = registerAndPersistClient(
    serverName,
    serverConfig,
    autoDetectedIssuer,
    autoDetectedScopes,
  );
  pendingRegistrations.set(serverName, registration);
  try {
    return await registration;
  } finally {
    pendingRegistrations.delete(serverName);
  }
};

const registerAndPersistClient = async (
  serverName: string,
  serverConfig: ServerConfig,
  autoDetectedIssuer?: string,
  autoDetectedScopes?: string[],
): Promise<RegisteredClientInfo> => {
  const dynamicConfig = serverConfig.oauth?.dynamicRegistration;

  try {
    let serverUrl: URL;

    // Step 1: Determine the authorization server URL
    // Priority: autoDetectedIssuer > configured issuer > registration endpoint
    const issuerUrl = autoDetectedIssuer || dynamicConfig?.issuer;

    if (issuerUrl) {
      serverUrl = new URL(issuerUrl);
    } else if (dynamicConfig?.registrationEndpoint) {
      // Extract server URL from registration endpoint
      const regUrl = new URL(dynamicConfig.registrationEndpoint);
      serverUrl = new URL(`${regUrl.protocol}//${regUrl.host}`);
    } else {
      throw new Error(
        `Cannot register OAuth client: no issuer URL available. Either provide 'issuer' in configuration or ensure server returns proper 401 with WWW-Authenticate header.`,
      );
    }

    // Step 2: Prepare client metadata for registration
    const metadata = dynamicConfig?.metadata || {};
    const systemConfig = await getSystemConfigDao().get();
    const redirectUris = resolvePreferredRedirectUris(
      serverConfig,
      resolveInstallBaseUrl(systemConfig),
    );

    // Determine scopes: priority is metadata.scope > autoDetectedScopes > configured scopes > none.
    // autoDetectedScopes and serverConfig.oauth.scopes are `string[] | undefined`: `undefined`
    // means "not detected / not configured", while `[]` is a valid, meaningful result (the
    // upstream server published an empty `scopes_supported` list, i.e. it uses no scopes at
    // all), so check `!== undefined`, not `.length > 0` (#1227).
    let scopeValue: string | undefined;
    if (metadata.scope) {
      scopeValue = metadata.scope;
    } else if (autoDetectedScopes !== undefined) {
      scopeValue = autoDetectedScopes.join(' ');
    } else {
      scopeValue = serverConfig.oauth?.scopes?.join(' ');
    }

    const grantTypes = metadata.grant_types || ['authorization_code', 'refresh_token'];
    const safeFetch = await createOAuthFetch(serverConfig);

    // The SDK later reuses this client ID, so register the scope it will request.
    // Registration discovers again, so it must read the document the scope came from.
    let discoveryAlgorithm: 'oauth2' | 'oidc' | undefined;
    if (scopeValue === undefined) {
      try {
        // Same order as the MCP SDK: oauth-authorization-server first, then openid-configuration
        // (openid-client alone would try openid-configuration first).
        const discover = (algorithm: 'oauth2' | 'oidc') =>
          client.discovery(serverUrl, 'mcphub-temp', undefined, client.None(), {
            [client.customFetch]: toOpenIdClientFetch(safeFetch),
            algorithm,
          });
        let algorithm: 'oauth2' | 'oidc' = 'oauth2';
        const issuer = await discover(algorithm).catch(() => discover((algorithm = 'oidc')));
        // A document without a registration endpoint cannot register; keep the library default then.
        if (issuer.serverMetadata().registration_endpoint) discoveryAlgorithm = algorithm;
        scopeValue = defaultOfflineScope(issuer.serverMetadata().scopes_supported, grantTypes);
      } catch (error) {
        logger.log('Could not read issuer scopes; registering without a scope', { error });
      }
    }

    const clientMetadata: Partial<client.ClientMetadata> = {
      client_name: metadata.client_name || `MCPHub - ${serverName}`,
      grant_types: grantTypes,
      response_types: metadata.response_types || ['code'],
      token_endpoint_auth_method: metadata.token_endpoint_auth_method || 'client_secret_post',
      scope: scopeValue,
      ...metadata, // Include any additional custom metadata
      redirect_uris: redirectUris,
    };

    logger.log('Registering OAuth client', {
      serverName,
      serverUrl: serverUrl.toString(),
    });

    // Step 3: Perform dynamic client registration
    const clientAuth = dynamicConfig?.initialAccessToken
      ? client.ClientSecretPost(dynamicConfig.initialAccessToken)
      : client.None();

    const config = await client.dynamicClientRegistration(serverUrl, clientMetadata, clientAuth, {
      [client.customFetch]: toOpenIdClientFetch(safeFetch),
      algorithm: discoveryAlgorithm,
    });

    logger.log('Successfully registered OAuth client', { serverName });

    // Extract client ID from the configuration
    const registeredMetadata = config.clientMetadata();
    const { client_id: clientId, client_secret: clientSecret } = registeredMetadata;
    if (!clientId) {
      throw new Error(`Registration for ${serverName} returned no client_id`);
    }
    logger.log('Registered OAuth client identifier', { serverName, clientId });

    // Step 4: Store registered client information
    const clientInfo: RegisteredClientInfo = {
      config,
      clientId,
      clientSecret,
      registrationAccessToken: (config as any).registrationAccessToken,
      registrationClientUri: (config as any).registrationClientUri,
      expiresAt:
        typeof registeredMetadata.client_secret_expires_at === 'number' &&
        registeredMetadata.client_secret_expires_at
        ? registeredMetadata.client_secret_expires_at * 1000
        : undefined,
      metadata: config,
    };

    // Persist the client credentials and scopes to configuration
    const persistedConfig = await persistClientCredentials(serverName, {
      clientId,
      clientSecret: clientInfo.clientSecret,
      scopes: autoDetectedScopes,
      authorizationEndpoint: clientInfo.config.serverMetadata().authorization_endpoint,
      tokenEndpoint: clientInfo.config.serverMetadata().token_endpoint,
      revocationEndpoint: clientInfo.config.serverMetadata().revocation_endpoint,
    });

    if (!persistedConfig) {
      throw new Error(`Failed to persist OAuth client credentials for server ${serverName}`);
    }

    serverConfig.oauth = {
      ...(serverConfig.oauth || {}),
      ...persistedConfig.oauth,
    };
    registeredClients.set(serverName, clientInfo);

    return clientInfo;
  } catch (error) {
    logger.error('Failed to register OAuth client', { serverName, error });
    throw error;
  }
};

/**
 * Get authorization URL for user authorization (OAuth 2.0 authorization code flow)
 */
export const getAuthorizationUrl = async (
  serverName: string,
  serverConfig: ServerConfig,
  clientInfo: RegisteredClientInfo,
  redirectUri: string,
  state: string,
  codeVerifier: string,
): Promise<string> => {
  try {
    // Generate code challenge for PKCE (required by MCP spec)
    const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier);

    // Build authorization parameters. `scope` is sent only when scopes are configured; `[]` is
    // sent as an empty scope (#1227).
    const configuredScopes = serverConfig.oauth?.scopes;
    const params: Record<string, string> = {
      redirect_uri: redirectUri,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      ...(configuredScopes !== undefined && { scope: configuredScopes.join(' ') }),
    };

    // Add resource parameter for MCP (RFC8707)
    if (serverConfig.oauth?.resource) {
      params.resource = serverConfig.oauth.resource;
    }

    const authUrl = client.buildAuthorizationUrl(clientInfo.config, params);
    return authUrl.toString();
  } catch (error) {
    logger.error('Failed to generate OAuth authorization URL', { serverName, error });
    throw error;
  }
};

/**
 * Exchange authorization code for access token
 */
export const exchangeCodeForToken = async (
  serverName: string,
  serverConfig: ServerConfig,
  clientInfo: RegisteredClientInfo,
  currentUrl: string,
  codeVerifier: string,
): Promise<{ accessToken: string; refreshToken?: string; expiresIn?: number }> => {
  try {
    logger.log('Exchanging authorization code for access token', { serverName });

    // Prepare token endpoint parameters
    const tokenParams: Record<string, string> = {
      code_verifier: codeVerifier,
    };

    // Add resource parameter for MCP (RFC8707)
    if (serverConfig.oauth?.resource) {
      tokenParams.resource = serverConfig.oauth.resource;
    }

    const tokens = await client.authorizationCodeGrant(
      clientInfo.config,
      new URL(currentUrl),
      { expectedState: undefined }, // State is already validated
      tokenParams,
    );

    logger.log('Successfully obtained OAuth access token', { serverName });

    await persistTokens(serverName, {
      accessToken: tokens.access_token,
      tokenIssuer: clientInfo.config.serverMetadata().issuer,
      refreshToken: tokens.refresh_token ?? null,
      accessTokenExpiresAt:
        tokens.expires_in === undefined ? null : Date.now() + tokens.expires_in * 1000,
    });

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresIn: tokens.expires_in,
    };
  } catch (error) {
    logger.error('Failed to exchange authorization code for token', { serverName, error });
    throw error;
  }
};

/**
 * Refresh access token using refresh token
 */
const refreshAccessTokenUnlocked = async (
  serverName: string,
  serverConfig: ServerConfig,
  clientInfo: RegisteredClientInfo,
  refreshToken: string,
): Promise<{ accessToken: string; refreshToken?: string; expiresIn?: number }> => {
  try {
    logger.log('Refreshing OAuth access token', { serverName });

    const issuer = clientInfo.config.serverMetadata().issuer;
    if (!serverConfig.oauth?.tokenIssuer || serverConfig.oauth.tokenIssuer !== issuer) {
      throw new Error('OAuth issuer unavailable or changed; reauthorize');
    }

    // Prepare refresh token parameters
    const params: Record<string, string> = {};

    // Add resource parameter for MCP (RFC8707)
    if (serverConfig.oauth?.resource) {
      params.resource = serverConfig.oauth.resource;
    }

    const tokens = await client.refreshTokenGrant(clientInfo.config, refreshToken, params);

    logger.log('Successfully refreshed OAuth access token', { serverName });

    await persistTokens(serverName, {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? undefined,
      accessTokenExpiresAt:
        tokens.expires_in === undefined ? null : Date.now() + tokens.expires_in * 1000,
    });

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresIn: tokens.expires_in,
    };
  } catch (error) {
    logger.error('Failed to refresh OAuth access token', { serverName, error });
    throw error;
  }
};

export const refreshAccessToken = (
  serverName: string,
  serverConfig: ServerConfig,
  clientInfo: RegisteredClientInfo,
  refreshToken: string,
): Promise<{ accessToken: string; refreshToken?: string; expiresIn?: number }> =>
  withReplicaLock(JSON.stringify(['oauth', serverName, 'shared']), async () => {
    if (isReplicaMode()) {
      const latest = await loadServerConfig(serverName);
      if (!latest) throw new Error('Server no longer exists');
      const oauth = (await expandServerConfig(latest)).oauth;
      if (oauth?.refreshToken !== refreshToken) {
        if (!oauth?.accessToken) throw new Error('OAuth credentials changed; reconnect');
        return { accessToken: oauth.accessToken, refreshToken: oauth.refreshToken };
      }
    }
    return refreshAccessTokenUnlocked(serverName, serverConfig, clientInfo, refreshToken);
  });

/**
 * Generate PKCE code verifier
 */
export const generateCodeVerifier = (): string => {
  return client.randomPKCECodeVerifier();
};

/**
 * Calculate PKCE code challenge from verifier
 */
export const calculateCodeChallenge = async (codeVerifier: string): Promise<string> => {
  return client.calculatePKCECodeChallenge(codeVerifier);
};

/**
 * Get registered client info from cache
 */
export const getRegisteredClient = (serverName: string): RegisteredClientInfo | undefined => {
  return registeredClients.get(serverName);
};

/**
 * Initialize OAuth for a server (performs registration if needed)
 * Now supports auto-detection via 401 responses with WWW-Authenticate header
 *
 * @param serverName - Name of the server
 * @param serverConfig - Server configuration
 * @param autoDetectedIssuer - Optional issuer URL from auto-detection
 * @param autoDetectedScopes - Optional scopes from auto-detection
 * @returns RegisteredClientInfo or null
 */
/**
 * Discover and persist scopes for a server whose `oauth` block already exists but hasn't had
 * scopes resolved yet -- used by callers that reach `initializeOAuthForServer` directly instead
 * of through `createOAuthProvider` (which already runs its own pre-registration discovery for
 * the "no oauth block at all" case). Without this, a server pre-registered at startup or via
 * `getServerOAuthToken` with `dynamicRegistration.enabled: true` and no configured scopes would
 * register without the discovered scopes, reproducing #1227 in these two call sites too.
 */
const ensureScopesResolved = async (serverName: string, serverConfig: ServerConfig): Promise<void> => {
  if (!serverConfig.oauth || serverConfig.oauth.scopes !== undefined || !serverConfig.url) {
    return;
  }
  try {
    const scopes = await fetchScopesFromServer(serverConfig.url, await createOAuthFetch(serverConfig));
    if (scopes !== undefined) {
      serverConfig.oauth.scopes = scopes;
      const updatedConfig = await mutateOAuthSettings(serverName, ({ oauth }) => {
        oauth.scopes = scopes;
      });
      if (updatedConfig) {
        logger.log('Stored auto-detected OAuth scopes', { serverName, scopes });
      }
    }
  } catch (error) {
    logger.warn('Failed to auto-detect OAuth scopes', { serverName, error });
  }
};

export const initializeOAuthForServer = async (
  serverName: string,
  serverConfig: ServerConfig,
  autoDetectedIssuer?: string,
  autoDetectedScopes?: string[],
): Promise<RegisteredClientInfo | null> => {
  // Explicit metadata is consumed by the SDK provider, including registration.
  if (
    !serverConfig.oauth ||
    serverConfig.oauth.enabled === false ||
    serverConfig.oauth.authorizationServerMetadata
  ) {
    return null;
  }

  // Only when the caller didn't already hand us auto-detected scopes (401-driven discovery
  // already resolved them in that case) -- see ensureScopesResolved's docstring.
  if (autoDetectedScopes === undefined) {
    await ensureScopesResolved(serverName, serverConfig);
  }

  // Check if dynamic registration should be attempted
  const shouldAttemptRegistration =
    autoDetectedIssuer || // Auto-detected from 401 response
    serverConfig.oauth.dynamicRegistration?.enabled === true || // Explicitly enabled
    (serverConfig.oauth.dynamicRegistration && !serverConfig.oauth.clientId); // Configured but no static client

  if (shouldAttemptRegistration) {
    try {
      // Perform dynamic client registration
      const clientInfo = await registerClient(
        serverName,
        serverConfig,
        autoDetectedIssuer,
        autoDetectedScopes,
      );
      return clientInfo;
    } catch (error) {
      logger.error('Failed to initialize OAuth for server', { serverName, error });
      // If auto-detection failed, don't throw - allow fallback to static config
      if (!autoDetectedIssuer) {
        throw error;
      }
    }
  }

  // Static client configuration - create Configuration from static values
  if (serverConfig.oauth.clientId) {
    const safeFetch = await createOAuthFetch(serverConfig);

    // Try to fetch and store scopes if not already resolved. `=== undefined` (not `!scopes`):
    // an already-resolved empty array is a meaningful "this server uses no scopes" result and
    // must not trigger a re-fetch, same reasoning as the rest of #1227.
    if (serverConfig.oauth.scopes === undefined && serverConfig.url) {
      try {
        const fetchedScopes = await fetchScopesFromServer(serverConfig.url, safeFetch);
        // `!== undefined` (not `.length > 0`): persist an explicitly empty result too, or a
        // static client with a zero-scope server repeats the original #1227 failure here.
        if (fetchedScopes !== undefined) {
          await mutateOAuthSettings(serverName, ({ oauth }) => {
            oauth.scopes = fetchedScopes;
          });

          if (!serverConfig.oauth) {
            serverConfig.oauth = {};
          }
          serverConfig.oauth.scopes = fetchedScopes;
          logger.log('Stored fetched OAuth scopes', { serverName, scopes: fetchedScopes });
        }
      } catch (error) {
        logger.log('Failed to fetch OAuth scopes; using defaults', { serverName, error });
      }
    }

    // For static config, we need the authorization server URL
    let serverUrl: URL;

    if (serverConfig.oauth.authorizationEndpoint) {
      const authUrl = new URL(serverConfig.oauth.authorizationEndpoint!);
      serverUrl = new URL(`${authUrl.protocol}//${authUrl.host}`);
    } else if (serverConfig.oauth.tokenEndpoint) {
      const tokenUrl = new URL(serverConfig.oauth.tokenEndpoint!);
      serverUrl = new URL(`${tokenUrl.protocol}//${tokenUrl.host}`);
    } else {
      logger.warn('Static OAuth config is missing endpoints', { serverName });
      return null;
    }

    try {
      // Discover the server configuration
      const clientAuth = serverConfig.oauth.clientSecret
        ? client.ClientSecretPost(serverConfig.oauth.clientSecret)
        : client.None();

      const config = await client.discovery(
        serverUrl,
        serverConfig.oauth.clientId!,
        undefined,
        clientAuth,
        {
          [client.customFetch]: toOpenIdClientFetch(safeFetch),
        },
      );

      const clientInfo: RegisteredClientInfo = {
        config,
        clientId: serverConfig.oauth.clientId!,
        clientSecret: serverConfig.oauth.clientSecret,
        metadata: {},
      };

      registeredClients.set(serverName, clientInfo);
      return clientInfo;
    } catch (error) {
      logger.error('Failed to discover OAuth server for static configuration', {
        serverName,
        error,
      });
      return null;
    }
  }

  return null;
};
