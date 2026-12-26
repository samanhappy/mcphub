import { oauthServerMetadataSchema } from '../utils/oauthServerMetadata.js';
import {
  applyAuthorizationParams,
  defaultOfflineScope,
  validateAuthorizationParams,
} from '../utils/oauthAuthorizationParams.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { withOAuthPendingAuthLock, withReplicaLock } from './replicaLock.js';
import { expandServerConfig } from './serverConfigEnvironment.js';
import * as sharedOAuthSettings from './oauthSettingsStore.js';
import {
  personalOAuthContexts,
  hasPersonalOAuth,
  personalAuthorizationRequired,
  type PersonalOAuthContext,
} from './personalOAuthService.js';
/**
 * MCP OAuth Provider Implementation
 *
 * Implements OAuthClientProvider interface from @modelcontextprotocol/client
 * to handle OAuth 2.0 authentication for upstream MCP servers using the SDK's built-in
 * OAuth support.
 *
 * This provider integrates with our existing OAuth infrastructure:
 * - Dynamic client registration (RFC7591)
 * - Token storage and refresh
 * - Authorization flow handling
 */

import { randomBytes } from 'node:crypto';
import {
  auth,
  fetchToken,
  refreshAuthorization,
  startAuthorization,
} from '../clients/mcpSdkClient.js';
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
  OAuthClientInformation,
  OAuthClientInformationFull,
  OAuthClientMetadata,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import type { PendingPersonalOAuthContinuation, ServerConfig } from '../types/index.js';
import { getSystemConfigDao } from '../dao/index.js';
import {
  buildRedirectUriFromBase,
  DEFAULT_OAUTH_REDIRECT_URI,
  getConfiguredRedirectUris,
  resolvePreferredRedirectUris,
} from '../utils/oauthRedirectUri.js';
import { cimdRedirectUri, resolveCimdClientId } from '../utils/cimdClientMetadata.js';
import { resolveInstallBaseUrl } from '../utils/installBaseUrl.js';
import {
  initializeOAuthForServer,
  getRegisteredClient,
  removeRegisteredClient,
  fetchScopesFromServer,
  createOAuthFetch,
} from './oauthClientRegistration.js';
import { loadServerConfig, type ServerConfigWithOAuth } from './oauthSettingsStore.js';

// Import getServerByName to access ServerInfo and keep its runtime
// authorization state in sync with saved tokens.
import { getServerByName } from './mcpService.js';
import { logger } from '../utils/logger.js';

type OAuthClientInformationWithAuthMethod = OAuthClientInformation &
  Pick<OAuthClientMetadata, 'token_endpoint_auth_method'>;

export class OAuthAuthorizationRequiredError extends Error {}
export class OAuthDiscoveryUnavailableError extends Error {}

interface ExplicitAuthorization {
  clientContinuation?: PendingPersonalOAuthContinuation;
  /**
   * Whether the connection this authorization was started for is still the
   * live one. Checked under the OAuth flow lock before the pending state is
   * persisted and again before it is published, so a flow that a later
   * reconnect superseded cannot replace that reconnect's authorization.
   */
  isCurrent?: () => boolean;
  /**
   * When true, the flow runs against an already-connected server (#1801): the
   * redirect step publishes the authorization URL but keeps the connected
   * status, so existing sessions are not disrupted by a status flip.
   */
  keepConnectedStatus?: boolean;
}

/**
 * MCPHub OAuth Provider for server-side OAuth flows
 *
 * This provider handles OAuth authentication for upstream MCP servers.
 * Unlike browser-based providers, this runs in a Node.js server environment,
 * so the authorization flow requires external handling (e.g., via web UI).
 */
export class MCPHubOAuthProvider implements OAuthClientProvider {
  private personal?: PersonalOAuthContext;
  private settings: typeof sharedOAuthSettings | PersonalOAuthContext;
  private serverName: string;
  private serverConfig: ServerConfig;
  private _discoveryState?: OAuthDiscoveryState;
  private _issuer?: string;
  private _issRequired?: boolean;
  private _codeVerifier?: string;
  private _currentState?: string;
  private _systemInstallBaseUrl?: string;
  private renewal?: Promise<void>;
  private requireDiscoveredMetadata = false;
  private pendingClient?: OAuthClientInformationFull;
  private exchangingAuthorizationCode = false;

  constructor(
    serverName: string,
    serverConfig: ServerConfig,
    systemInstallBaseUrl?: string,
    private explicitAuthorization?: ExplicitAuthorization,
  ) {
    this.personal = personalOAuthContexts.get(serverConfig);
    if (hasPersonalOAuth(serverConfig) && !this.personal)
      throw personalAuthorizationRequired(serverName);
    this.settings = this.personal || sharedOAuthSettings;
    this.serverName = serverName;
    this.serverConfig = this.personal
      ? { ...serverConfig, oauth: this.personal.config.oauth }
      : serverConfig;
    this._systemInstallBaseUrl = systemInstallBaseUrl;
    validateAuthorizationParams(this.serverConfig.oauth?.authorizationParams);
  }

  /**
   * Factory method to create an MCPHubOAuthProvider with async config loading
   */
  static async create(
    serverName: string,
    serverConfig: ServerConfig,
    explicitAuthorization?: ExplicitAuthorization,
  ): Promise<MCPHubOAuthProvider> {
    const systemConfigDao = getSystemConfigDao();
    const systemConfig = await systemConfigDao.get();
    const systemInstallBaseUrl = resolveInstallBaseUrl(systemConfig);
    return new MCPHubOAuthProvider(
      serverName,
      serverConfig,
      systemInstallBaseUrl,
      explicitAuthorization,
    );
  }

  private getSystemInstallBaseUrl(): string | undefined {
    return this._systemInstallBaseUrl;
  }

  /**
   * Serialize one server's pending-OAuth read/write (state + PKCE verifier)
   * with concurrent flows for the same server and credential scope. Two
   * simultaneous `connect()` calls otherwise interleave on the shared
   * `pendingAuthorization` record, and a callback can exchange a code
   * against a verifier stored for the wrong state
   * (`invalid_grant: Invalid PKCE code_verifier`).
   */
  private withOAuthFlowLock<T>(action: () => Promise<T>): Promise<T> {
    return withOAuthPendingAuthLock(this.serverName, this.personal?.username || 'shared', action);
  }

  async allowInsecureTokenEndpoint(endpoint: URL): Promise<boolean> {
    // Re-read the admin-controlled setting so a revoked exception cannot be
    // reused by an old transport or a pending authorization callback.
    const config = await loadServerConfig(this.serverName);
    if (endpoint.protocol !== 'http:' || config?.oauth?.allowInsecureTokenEndpoint !== true) {
      return false;
    }
    logger.warn('Sending OAuth credentials over HTTP with an admin-enabled exception', {
      serverName: this.serverName,
      tokenEndpointOrigin: endpoint.origin,
    });
    return true;
  }

  /**
   * Get redirect URL for OAuth callback
   */
  get redirectUrl(): string {
    const pendingUrl = this.serverConfig.oauth?.pendingAuthorization?.authorizationUrl;
    if (this.serverConfig.type === 'openapi' && pendingUrl && !this.explicitAuthorization) {
      // Redeem the code with the redirect URI used to start this flow.
      const redirectUri = new URL(pendingUrl).searchParams.get('redirect_uri');
      if (!redirectUri) throw new Error('Missing OpenAPI authorization redirect URI');
      return redirectUri;
    }
    return (
      resolvePreferredRedirectUris(this.serverConfig, this.getSystemInstallBaseUrl())[0] ??
      DEFAULT_OAUTH_REDIRECT_URI
    );
  }

  /**
   * Get client metadata for dynamic registration or static configuration
   */
  get clientMetadata(): OAuthClientMetadata {
    const dynamicConfig = this.serverConfig.oauth?.dynamicRegistration;
    const metadata = dynamicConfig?.metadata || {};

    const redirectUris = resolvePreferredRedirectUris(
      this.serverConfig,
      this.getSystemInstallBaseUrl(),
    );

    const tokenEndpointAuthMethod =
      metadata.token_endpoint_auth_method && metadata.token_endpoint_auth_method !== ''
        ? metadata.token_endpoint_auth_method
        : this.serverConfig.oauth?.clientSecret
          ? 'client_secret_post'
          : 'none';

    const grantTypes = metadata.grant_types || ['authorization_code', 'refresh_token'];

    const scope =
      metadata.scope ||
      (this.serverConfig.oauth?.scopes?.join(' ') ??
        defaultOfflineScope(
          this._discoveryState?.authorizationServerMetadata?.scopes_supported,
          grantTypes,
        ));

    return {
      ...metadata, // Include any additional custom metadata
      client_name: metadata.client_name || `MCPHub - ${this.serverName}`,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: metadata.response_types || ['code'],
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      scope,
    };
  }

  /**
   * URL MCPHub presents as its `client_id` under SEP-991 (Client ID Metadata
   * Documents). The SDK uses it whenever the authorization server advertises
   * `client_id_metadata_document_supported`, and otherwise registers through RFC
   * 7591, so servers that still require dynamic registration are unaffected.
   *
   * Returns `undefined` — leaving the SDK on the registration path — unless the
   * published document actually describes this flow:
   * - the client must be public, because a CIMD client cannot establish a shared
   *   secret and the spec prohibits `client_secret_*` authentication for one;
   * - the callback used for this server must be the one the document registers;
   * - the document URL must be HTTPS, since the authorization server fetches it.
   */
  get clientMetadataUrl(): string | undefined {
    const baseUrl = this.getSystemInstallBaseUrl();
    const clientId = resolveCimdClientId(baseUrl);
    if (!clientId) {
      return undefined;
    }

    if (
      this.serverConfig.oauth?.clientSecret ||
      this.clientMetadata.token_endpoint_auth_method !== 'none'
    ) {
      return undefined;
    }

    try {
      if (this.redirectUrl !== cimdRedirectUri(baseUrl)) {
        return undefined;
      }
    } catch {
      // `redirectUrl` throws for an OpenAPI authorization whose pending record
      // carries no redirect URI; that flow redeems a code against a client it
      // already has, and never reaches client identification.
      return undefined;
    }

    return clientId;
  }

  private async ensureScopesFromServer(): Promise<string[] | undefined> {
    const serverUrl = this.serverConfig.url;
    const existingScopes = this.serverConfig.oauth?.scopes;

    if (!serverUrl) {
      return existingScopes;
    }

    // `existingScopes !== undefined` (not `.length > 0`): an empty array is a previously
    // resolved "this server uses no scopes" result and must short-circuit re-fetching just like
    // a non-empty one would.
    if (existingScopes !== undefined) {
      return existingScopes;
    }

    try {
      const scopes = await fetchScopesFromServer(
        serverUrl,
        await createOAuthFetch(this.serverConfig),
      );
      // `scopes !== undefined`: persist and honor an explicitly empty result too, not only a
      // non-empty one (see #1227).
      if (scopes !== undefined) {
        const updatedConfig = await this.settings.mutateOAuthSettings(
          this.serverName,
          ({ oauth }) => {
            oauth.scopes = scopes;
          },
        );
        if (updatedConfig) {
          this.serverConfig = updatedConfig;
        }
        logger.log('Stored auto-detected OAuth scopes', {
          serverName: this.serverName,
          scopes,
        });
        return scopes;
      }
    } catch (error) {
      logger.warn('Failed to auto-detect OAuth scopes', {
        serverName: this.serverName,
        error,
      });
    }

    return existingScopes;
  }

  private generateState(): string {
    const payload = {
      server: this.serverName,
      nonce: randomBytes(16).toString('hex'),
    };
    const base64 = Buffer.from(JSON.stringify(payload)).toString('base64');
    return (
      (this.personal ? 'personal.' : '') +
      base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    );
  }

  async state(): Promise<string> {
    if (!this._currentState) {
      this._currentState = this.generateState();
    }
    return this._currentState;
  }

  /**
   * True when `oauth.clientId` holds a metadata document URL MCPHub published for
   * itself and would no longer publish. That URL is derived from the installation
   * Base URL, so it stops describing this hub as soon as the hub would publish a
   * different one - or none at all, once the Base URL is removed or downgraded to
   * HTTP, a `clientSecret` is configured, or `oauth.redirectUri` is pointed
   * elsewhere. Presenting it then leaves the authorization server dereferencing a
   * document whose `client_id` does not match the URL it was served from, which a
   * conformant server rejects; alongside a `clientSecret` it would also pair a URL
   * `client_id` with a secret, which CIMD prohibits. Discarding it lets the SDK
   * identify the client afresh, by the current document URL or by registration.
   *
   * Only the client IDs MCPHub persists for itself carry the marker, so a document
   * URL an operator configured by hand - hosted anywhere, with redirect URIs this
   * hub does not control - still takes precedence over both automatic paths.
   */
  private hasStaleMetadataDocumentClientId(): boolean {
    const oauth = this.serverConfig.oauth;
    if (oauth?.clientIdIsMetadataDocument !== true || !oauth.clientId) {
      return false;
    }
    return oauth.clientId !== this.clientMetadataUrl;
  }

  /**
   * Get previously registered client information
   */
  clientInformation(): OAuthClientInformationWithAuthMethod | undefined {
    const clientInfo =
      this.personal || this.serverConfig.oauth?.authorizationServerMetadata
        ? undefined
        : getRegisteredClient(this.serverName);
    // The SDK uses this hint when authorization-server metadata omits
    // token_endpoint_auth_methods_supported. Keep it alongside credentials so
    // refresh requests use the same authentication method that MCPHub selected
    // for registration/static configuration.
    const tokenEndpointAuthMethod = this.clientMetadata.token_endpoint_auth_method;

    if (!clientInfo) {
      // Try to use static client configuration from cached serverConfig
      // Note: we only use cache here since this is a sync method
      const serverConfig = this.serverConfig;

      // Try to use static client configuration from serverConfig
      if (serverConfig?.oauth?.clientId && !this.hasStaleMetadataDocumentClientId()) {
        return {
          client_id: serverConfig.oauth.clientId,
          client_secret: serverConfig.oauth.clientSecret,
          token_endpoint_auth_method: tokenEndpointAuthMethod,
        };
      }
      return undefined;
    }

    // Static configuration seeds this registry from `oauth.clientId`, so a stale
    // document URL can reach it as well.
    if (
      clientInfo.clientId === this.serverConfig.oauth?.clientId &&
      this.hasStaleMetadataDocumentClientId()
    ) {
      return undefined;
    }

    return {
      client_id: clientInfo.clientId,
      client_secret: clientInfo.clientSecret,
      token_endpoint_auth_method: tokenEndpointAuthMethod,
    };
  }

  /**
   * Save registered client information
   * Called by SDK after successful dynamic registration
   */
  async saveClientInformation(info: OAuthClientInformationFull): Promise<void> {
    if (this.explicitAuthorization) {
      // The SDK also calls this to annotate an existing client with its issuer.
      // Stage any registration until the authorization URL is ready to publish.
      if (!this.clientInformation()) this.pendingClient = info;
      return;
    }
    logger.log('Saving OAuth client information', { serverName: this.serverName });

    const scopeString = info.scope?.trim();
    const scopes =
      scopeString && scopeString.length > 0
        ? scopeString.split(/\s+/).filter((value) => value.length > 0)
        : undefined;

    try {
      const updatedConfig = await this.settings.persistClientCredentials(this.serverName, {
        clientId: info.client_id,
        clientSecret: info.client_secret,
        // On the CIMD path the SDK saves the document URL as the client ID. Mark it
        // so it is re-derived later instead of being read back as operator config.
        clientIdIsMetadataDocument: info.client_id === this.clientMetadataUrl,
        scopes,
      });

      if (updatedConfig) {
        this.serverConfig = updatedConfig;
      }

      if (!scopes || scopes.length === 0) {
        await this.ensureScopesFromServer();
      }
    } catch (error) {
      logger.error('Failed to persist OAuth client credentials', {
        serverName: this.serverName,
        error,
      });
      throw error;
    }
  }

  /**
   * Get stored OAuth tokens
   */
  private storedTokens(): StoredOAuthTokens | undefined {
    // Use cached config only (tokens are updated via saveTokens which updates cache)
    const serverConfig = this.serverConfig;

    // Never let discovery backfill a legacy grant's missing issuer from current metadata.
    if (!serverConfig?.oauth?.accessToken) return undefined;
    const unbound = !!serverConfig.oauth.refreshToken && !serverConfig.oauth.tokenIssuer;
    if (unbound && !this.personal?.canUseLegacyAccess(serverConfig)) return undefined;

    return {
      ...(serverConfig.oauth.tokenIssuer ? { issuer: serverConfig.oauth.tokenIssuer } : {}),
      access_token: serverConfig.oauth.accessToken,
      token_type: 'Bearer',
      refresh_token: unbound ? undefined : serverConfig.oauth.refreshToken,
      ...(serverConfig.oauth.accessTokenExpiresAt !== undefined
        ? {
            expires_in: Math.max(
              0,
              Math.floor((serverConfig.oauth.accessTokenExpiresAt - Date.now()) / 1000),
            ),
          }
        : {}),
    };
  }

  private configuredAuthorizationMetadata() {
    const oauth = this.serverConfig.oauth;
    if (oauth?.authorizationServerMetadata !== undefined)
      return oauthServerMetadataSchema.parse(oauth.authorizationServerMetadata);
    const authorizationEndpoint = oauth?.authorizationEndpoint;
    if (this.personal && authorizationEndpoint && oauth?.tokenEndpoint) {
      return oauthServerMetadataSchema.parse({
        issuer: oauth.dynamicRegistration?.issuer ?? new URL(authorizationEndpoint).origin,
        authorization_endpoint: authorizationEndpoint,
        token_endpoint: oauth.tokenEndpoint,
        response_types_supported: ['code'],
      });
    }
    return undefined;
  }

  private openApiOAuthParameters() {
    const oauth = this.serverConfig.oauth;
    const clientInformation = this.clientInformation();
    const metadata = this.configuredAuthorizationMetadata();
    if (!oauth || !clientInformation || !metadata || !this.personal)
      throw new Error('OpenAPI personal OAuth requires a configured client and endpoints');
    return {
      metadata,
      clientInformation,
      ...(oauth.resource ? { resource: oauth.resource } : {}),
    };
  }

  async startOpenApiAuthorization(): Promise<void> {
    const parameters = this.openApiOAuthParameters();
    const state = await this.state();
    const { authorizationUrl, codeVerifier } = await startAuthorization(
      parameters.metadata.issuer,
      {
        ...parameters,
        redirectUrl: this.redirectUrl,
        scope: this.serverConfig.oauth?.scopes?.join(' '),
        state,
      },
    );
    await this.settings.updatePendingAuthorization(this.serverName, {
      state,
      codeVerifier,
      authorizationUrl: applyAuthorizationParams(
        authorizationUrl,
        this.serverConfig.oauth?.authorizationParams,
      ).href,
      issuer: parameters.metadata.issuer,
      issRequired: parameters.metadata.authorization_response_iss_parameter_supported === true,
      clientContinuation: this.explicitAuthorization?.clientContinuation,
    });
  }

  async startMcpAuthorization(): Promise<void> {
    const serverUrl = this.serverConfig.url;
    if (!this.explicitAuthorization || !serverUrl)
      throw new Error('Missing explicit OAuth flow or resource URL');
    this.requireDiscoveredMetadata = true;
    try {
      await auth(this, {
        serverUrl,
        scope: this.serverConfig.oauth?.scopes?.join(' '),
        forceReauthorization: true,
        fetchFn: await createOAuthFetch(this.serverConfig, { explicitAuthorization: true }),
      });
    } finally {
      this.requireDiscoveredMetadata = false;
    }
  }

  async finishOpenApiAuthorization(code: string, iss?: string): Promise<void> {
    const parameters = this.openApiOAuthParameters();
    const pending = this.serverConfig.oauth?.pendingAuthorization;
    if (!pending?.codeVerifier || !pending.authorizationUrl)
      throw new Error('Missing OpenAPI authorization session');
    await this.saveTokens(
      await fetchToken(this, parameters.metadata.issuer, {
        metadata: parameters.metadata,
        resource: parameters.resource,
        authorizationCode: code,
        iss,
        fetchFn: await createOAuthFetch(this.serverConfig, { rejectRedirects: true }),
      }),
    );
  }

  tokens(): Promise<StoredOAuthTokens | undefined> {
    return this.explicitAuthorization ? Promise.resolve(undefined) : this.getTokens();
  }

  async openApiAccessToken(rejectedAccessToken?: string): Promise<string> {
    const token = (await this.getTokens(rejectedAccessToken))?.access_token;
    if (!token) throw personalAuthorizationRequired(this.serverName);
    return token;
  }

  private async getTokens(rejectedAccessToken?: string): Promise<StoredOAuthTokens | undefined> {
    if (isReplicaMode()) {
      const latest = await this.settings.loadServerConfig(this.serverName);
      if (!latest) return undefined;
      this.serverConfig = await expandServerConfig(latest);
    }
    const oauth = this.serverConfig.oauth;
    if (
      !oauth?.accessToken ||
      (oauth.accessToken !== rejectedAccessToken &&
        (oauth.accessTokenExpiresAt === undefined || oauth.accessTokenExpiresAt > Date.now()))
    )
      return this.storedTokens();
    if (!oauth.refreshToken) {
      if (this.serverConfig.type === 'openapi')
        throw personalAuthorizationRequired(this.serverName);
      throw new Error('OAuth access token expired; reconnect');
    }
    if (!this.renewal) {
      const renew = async () => {
        const oauth = this.serverConfig.oauth;
        if (!oauth?.tokenIssuer || !oauth.refreshToken) {
          if (this.personal) throw personalAuthorizationRequired(this.serverName);
          throw new Error('Missing OAuth issuer or refresh token; reconnect');
        }
        if (this.serverConfig.type === 'openapi') {
          const parameters = this.openApiOAuthParameters();
          if (oauth.tokenIssuer !== parameters.metadata.issuer)
            throw personalAuthorizationRequired(this.serverName);
          await this.saveTokens(
            await refreshAuthorization(parameters.metadata.issuer, {
              ...parameters,
              refreshToken: oauth.refreshToken,
              allowInsecureTokenEndpoint: this.allowInsecureTokenEndpoint.bind(this),
              fetchFn: await createOAuthFetch(this.serverConfig, { rejectRedirects: true }),
            }),
          );
          return;
        }
        if (!this.serverConfig.url) throw new Error('Missing OAuth resource URL');
        // SDK issuer annotation re-saves tokens; do not turn remaining lifetime into a new expiry.
        const provider = new Proxy(this, {
          get: (target, property) => {
            if (property === 'tokens')
              return () => {
                const stored = this.storedTokens();
                if (!stored) return undefined;
                const { expires_in: _expiry, ...tokens } = stored;
                return tokens;
              };
            const value = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const fetchFn = await createOAuthFetch(this.serverConfig);
        const result = await auth(provider, {
          serverUrl: this.serverConfig.url,
          fetchFn: this.personal?.wrapFetch(fetchFn) ?? fetchFn,
        });
        if (result !== 'AUTHORIZED') throw new Error('OAuth authorization required; reconnect');
      };
      this.renewal = withReplicaLock(
        JSON.stringify(['oauth', this.serverName, this.personal?.username || 'shared']),
        async () => {
          if (isReplicaMode() && !this.personal) {
            const latest = await this.settings.loadServerConfig(this.serverName);
            if (!latest) throw new Error('Server no longer exists');
            this.serverConfig = await expandServerConfig(latest);
            const expiry = this.serverConfig.oauth?.accessTokenExpiresAt;
            if (expiry === undefined || expiry > Date.now()) return;
          }
          await (this.personal ? this.personal.renewTokens(renew) : renew());
        },
      );
    }
    const renewal = this.renewal;
    try {
      await renewal;
      if (this.personal) this.serverConfig = this.personal.config;
      return this.storedTokens();
    } finally {
      if (this.renewal === renewal) this.renewal = undefined;
    }
  }

  /**
   * Save OAuth tokens
   * Called by SDK after successful token exchange or refresh
   */
  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    if (this.serverConfig.type === 'openapi' && tokens.token_type.toLowerCase() !== 'bearer')
      throw new Error('OpenAPI personal OAuth requires a Bearer access token');
    if (
      tokens.expires_in !== undefined &&
      (!Number.isFinite(tokens.expires_in) || tokens.expires_in < 0)
    )
      throw new Error('Invalid OAuth token expiry');
    const currentOAuth = this.serverConfig.oauth;
    const accessTokenChanged = currentOAuth?.accessToken !== tokens.access_token;
    // SDK discovery can stamp an existing access-only token before redirect.
    // This is not a new grant. Keep the discovery state needed by the callback.
    if (
      (this._discoveryState || currentOAuth?.refreshToken) &&
      !this.exchangingAuthorizationCode &&
      !accessTokenChanged &&
      !currentOAuth?.tokenIssuer &&
      tokens.issuer &&
      tokens.refresh_token === undefined
    ) {
      return;
    }
    const accessTokenExpiresAt =
      tokens.expires_in !== undefined
        ? Date.now() + tokens.expires_in * 1000
        : accessTokenChanged
          ? null
          : undefined;
    const expiryChanged =
      accessTokenExpiresAt !== undefined &&
      currentOAuth?.accessTokenExpiresAt !== (accessTokenExpiresAt ?? undefined);
    const pending = currentOAuth?.pendingAuthorization;
    const replacingGrant = this.exchangingAuthorizationCode;
    const refreshTokenProvided = tokens.refresh_token !== undefined || replacingGrant;
    const refreshTokenChanged =
      refreshTokenProvided && currentOAuth?.refreshToken !== tokens.refresh_token;
    const clearPending = Boolean(
      pending && (!this.personal || !pending.state || replacingGrant || !currentOAuth?.accessToken),
    );

    const tokenIssuer = tokens.issuer ?? (clearPending ? pending?.issuer : undefined);
    const issuerChanged = tokenIssuer !== undefined && currentOAuth?.tokenIssuer !== tokenIssuer;
    if (
      !issuerChanged &&
      !accessTokenChanged &&
      !refreshTokenChanged &&
      !expiryChanged &&
      !clearPending
    ) {
      return;
    }

    logger.log('Saving OAuth tokens', {
      serverName: this.serverName,
      hasAccessToken: Boolean(tokens.access_token),
      hasRefreshToken: Boolean(tokens.refresh_token),
    });

    const updatedConfig = await this.settings.persistTokens(this.serverName, {
      ...(tokenIssuer ? { tokenIssuer } : {}),
      accessToken: tokens.access_token,
      accessTokenExpiresAt,
      refreshToken: refreshTokenProvided ? (tokens.refresh_token ?? null) : undefined,
      clearPendingAuthorization: clearPending,
    });

    if (updatedConfig) {
      this.serverConfig = updatedConfig;
    }

    this._codeVerifier = undefined;
    this._currentState = undefined;
    this._discoveryState = undefined;
    this._issuer = undefined;
    this._issRequired = undefined;
    this.exchangingAuthorizationCode = false;

    const serverInfo = this.personal ? undefined : getServerByName(this.serverName);
    if (serverInfo) {
      // The flow fields (authorizationUrl/state) are consumed once tokens are
      // saved; keep clearing them. A token the authorization server just
      // issued is not yet proof that the upstream accepts it — a refreshed
      // grant can still be rejected (e.g. insufficient_scope) — so a changed
      // token resets the runtime authorization state to 'unknown' until real
      // upstream evidence arrives (#1801).
      serverInfo.oauth = {
        ...serverInfo.oauth,
        authorizationUrl: undefined,
        state: undefined,
        authorizationState: 'unknown',
      };
    }

    logger.log('Saved OAuth tokens', { serverName: this.serverName });
  }

  // Capture the SDK's actual discovery result before redirecting. Keep this
  // snapshot with the pending flow so callback validation survives restarts.
  saveDiscoveryState(state: OAuthDiscoveryState): void {
    if (this.requireDiscoveredMetadata && !state.authorizationServerMetadata) {
      throw new OAuthDiscoveryUnavailableError('No OAuth authorization server metadata discovered');
    }
    this._discoveryState = state;
    const metadata = state.authorizationServerMetadata;
    this._issuer = metadata?.issuer;
    this._issRequired = Boolean(
      metadata &&
        'authorization_response_iss_parameter_supported' in metadata &&
        metadata.authorization_response_iss_parameter_supported === true,
    );
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    if (this._discoveryState) return this._discoveryState;

    const storedConfig = this.explicitAuthorization
      ? undefined
      : await this.settings.loadServerConfig(this.serverName);
    const pending = storedConfig?.oauth?.pendingAuthorization;
    // A refresh must not use the authority for a pending replacement flow.
    // Callbacks consume state before the exchange, then use the pending snapshot.
    const state =
      this.personal && pending?.state && storedConfig?.oauth?.accessToken
        ? undefined
        : pending?.discoveryState;
    if (state && storedConfig) {
      this.serverConfig = this.personal ? storedConfig : await expandServerConfig(storedConfig);
      this.saveDiscoveryState(state);
    }
    if (state) return state;

    const metadata = this.configuredAuthorizationMetadata();
    if (metadata) {
      // Seed the authority only; the SDK still discovers and validates the MCP resource.
      const override: OAuthDiscoveryState = {
        authorizationServerUrl: metadata.issuer,
        authorizationServerMetadata: metadata,
      };
      this.saveDiscoveryState(override);
      return override;
    }
    return undefined;
  }

  /**
   * Redirect to authorization URL
   * In a server environment, we can't directly redirect the user
   * Instead, we store the URL in ServerInfo for the frontend to access
   */
  async redirectToAuthorization(url: URL): Promise<void> {
    url = applyAuthorizationParams(url, this.serverConfig.oauth?.authorizationParams);
    logger.log('OAuth authorization required', { serverName: this.serverName });
    let state = url.searchParams.get('state') || undefined;

    if (!state) {
      state = await this.state();
      url.searchParams.set('state', state);
    } else {
      this._currentState = state;
    }

    const authorizationUrl = url.toString();

    // Serialize the persist + ServerInfo publication: a concurrent connect()
    // for the same server must not overwrite `pendingAuthorization` (state,
    // codeVerifier) in the middle of this flow. The in-flight flow holds the
    // per-server OAuth lock until its callback's token exchange completes.
    await this.withOAuthFlowLock(async () => {
      if (this.explicitAuthorization?.isCurrent?.() === false) {
        logger.log('Skipping OAuth authorization for a superseded connection', {
          serverName: this.serverName,
        });
        return;
      }

      try {
        const pendingUpdate: Partial<NonNullable<ServerConfig['oauth']>['pendingAuthorization']> = {
          authorizationUrl,
          discoveryState: this._discoveryState,
          issuer: this._issuer ?? this.serverConfig.oauth?.dynamicRegistration?.issuer,
          issRequired: this._issRequired,
          state,
        };

        if (this._codeVerifier) {
          pendingUpdate.codeVerifier = this._codeVerifier;
        }

        if (this.explicitAuthorization) {
          pendingUpdate.clientContinuation = this.explicitAuthorization.clientContinuation;
        }
        const pendingClientScope = this.pendingClient?.scope?.trim();
        const updatedConfig = this.pendingClient
          ? await this.settings.updatePendingAuthorization(this.serverName, pendingUpdate, {
              clientId: this.pendingClient.client_id,
              clientSecret: this.pendingClient.client_secret,
              clientIdIsMetadataDocument: this.pendingClient.client_id === this.clientMetadataUrl,
              scopes:
                pendingClientScope && pendingClientScope.length > 0
                  ? pendingClientScope.split(/\s+/).filter((value) => value.length > 0)
                  : this.serverConfig.oauth?.scopes,
            })
          : await this.settings.updatePendingAuthorization(this.serverName, pendingUpdate);
        if (updatedConfig) {
          this.serverConfig = updatedConfig;
        }
      } catch (error) {
        logger.error('Failed to persist pending OAuth authorization state', {
          serverName: this.serverName,
          error,
        });
        throw error;
      }

      // A reconnect can replace the connection while the write above is in flight.
      if (this.explicitAuthorization?.isCurrent?.() === false) {
        logger.log('Skipping OAuth authorization publish for a superseded connection', {
          serverName: this.serverName,
        });
        return;
      }

      // Store the authorization URL in ServerInfo for the frontend to access
      const serverInfo = this.personal ? undefined : getServerByName(this.serverName);
      if (serverInfo) {
        // Keep serverInfo.config in sync with the freshly persisted pending
        // authorization (new state + createdAt). The OAuth callback's TTL check
        // (isOAuthStateCurrent) reads createdAt from serverInfo.config, not from
        // this provider's private this.serverConfig. Without this, serverInfo.config
        // keeps whatever stale pendingAuthorization snapshot was loaded at server
        // init/last reconnect, so the TTL check compares against an ever-older
        // timestamp and eventually rejects fresh, well-within-TTL callbacks as
        // "expired" even though serverInfo.oauth.state matches correctly.
        if (this.serverConfig) {
          serverInfo.config = this.serverConfig;
        }
        // A flow started for an already-connected server (#1801) keeps the
        // connected status: flipping it to oauth_required would misreport a
        // healthy connection and disrupt existing sessions.
        if (!this.explicitAuthorization?.keepConnectedStatus) {
          serverInfo.status = 'oauth_required';
        }
        serverInfo.oauth = {
          // Preserve runtime fields such as authorizationState: a connected
          // server's badge must survive a new authorization URL (#1801).
          ...serverInfo.oauth,
          authorizationUrl,
          issuer: this._issuer ?? this.serverConfig.oauth?.dynamicRegistration?.issuer,
          issRequired: this._issRequired,
          state,
          // codeVerifier is intentionally NOT stored on serverInfo.oauth: it is a
          // PKCE credential, and storing it on the long-lived ServerInfo taints the
          // whole object (CodeQL js/clear-text-logging), flagging every log that
          // touches serverInfo.name. The verifier lives on this provider's private
          // _codeVerifier and the DAO's pendingAuthorization.codeVerifier. See #1029.
          // Flag when a static clientId is configured (which suppresses dynamic client
          // registration). Such a client is registered on the provider with its own
          // redirect URI allow-list, which frequently does NOT include this hub's callback,
          // producing an "invalid redirect_uri" 400 at the provider's authorize endpoint.
          // The frontend uses this to hint the user to remove clientId and let MCPHub self-register.
          // A document URL the hub published for itself is not such a client: its redirect
          // URIs are this hub's own callback, and against a CIMD-only authorization server
          // there is no registration endpoint to fall back to, so the hint cannot apply.
          clientIdConfigured: Boolean(
            this.serverConfig?.oauth?.clientId &&
              this.serverConfig.oauth.clientIdIsMetadataDocument !== true,
          ),
        };
        logger.log('Stored OAuth authorization URL in server info', {
          serverName: this.serverName,
        });
      } else {
        logger.warn('Server info not found while storing OAuth authorization URL', {
          serverName: this.serverName,
        });
      }
    });

    // Throw error to indicate authorization is needed
    // The error will be caught in the connection flow and handled appropriately
    throw new OAuthAuthorizationRequiredError(
      `OAuth authorization required for server ${this.serverName}. Please complete OAuth flow via web UI.`,
    );
  }

  /**
   * Save PKCE code verifier for later use in token exchange
   */
  async saveCodeVerifier(verifier: string): Promise<void> {
    this._codeVerifier = verifier;
    if (this.explicitAuthorization) return;
    try {
      // Persist the verifier together with its state so state + codeVerifier
      // always move as a pair: a concurrent flow can replace both (the stale
      // callback then fails its state check) but can never store a verifier
      // for one state alongside another state's verifier.
      const updatedConfig = await this.withOAuthFlowLock(() =>
        this.settings.updatePendingAuthorization(this.serverName, {
          codeVerifier: verifier,
          ...(this._currentState ? { state: this._currentState } : {}),
        }),
      );
      if (updatedConfig) {
        this.serverConfig = updatedConfig;
      }
    } catch (error) {
      logger.error('Failed to persist OAuth code verifier', {
        serverName: this.serverName,
        error,
      });
    }
    logger.log('Saved OAuth code verifier', { serverName: this.serverName });
  }

  /**
   * Retrieve PKCE code verifier for token exchange
   */
  async codeVerifier(): Promise<string> {
    return this.withOAuthFlowLock(async () => {
      const storedConfig = await this.settings.loadServerConfig(this.serverName);
      const pending = storedConfig?.oauth?.pendingAuthorization;

      // Bind the verifier to the in-flight state: if another flow overwrote
      // pendingAuthorization, this provider's in-memory verifier belongs to a
      // stale state and must not be handed to a token exchange for the new
      // one (`invalid_grant: Invalid PKCE code_verifier`).
      if (pending?.state && this._currentState && pending.state !== this._currentState) {
        this._codeVerifier = undefined;
      }
      if (this._codeVerifier) {
        this.exchangingAuthorizationCode = true;
        return this._codeVerifier;
      }

      // The provider's own flow was superseded by another one: the stored
      // verifier belongs to the new state, so exchanging this provider's code
      // with it would fail (or bind the wrong pair). Refuse instead of falling
      // back to it. A provider with no state of its own (e.g. after a restart)
      // may still recover the stored pair.
      if (pending?.state && this._currentState && pending.state !== this._currentState) {
        throw new Error(
          `OAuth state for server ${this.serverName} was superseded by another authorization flow`,
        );
      }

      const storedVerifier = pending?.codeVerifier;

      if (storedVerifier) {
        if (storedConfig) {
          this.serverConfig = this.personal ? storedConfig : await expandServerConfig(storedConfig);
        }
        this._codeVerifier = storedVerifier;
        this.exchangingAuthorizationCode = true;
        return storedVerifier;
      }

      throw new Error(`No code verifier stored for server: ${this.serverName}`);
    });
  }

  /**
   * Invalidate cached OAuth credentials when the SDK detects they are no longer valid.
   * This keeps stored configuration in sync and forces a fresh authorization flow.
   */
  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
  ): Promise<void> {
    if (this.explicitAuthorization || (this.personal && this.exchangingAuthorizationCode))
      throw new Error('Unable to complete OAuth authorization');
    if (scope === 'discovery' || scope === 'verifier' || scope === 'all') {
      this._discoveryState = undefined;
      this._issuer = undefined;
      this._issRequired = undefined;
    }
    const storedConfig = await this.settings.loadServerConfig(this.serverName);

    if (!storedConfig?.oauth) {
      if (scope === 'verifier' || scope === 'all') {
        this._codeVerifier = undefined;
      }
      return;
    }

    let currentConfig = storedConfig as ServerConfigWithOAuth;
    const assignUpdatedConfig = (updated?: ServerConfigWithOAuth) => {
      if (updated) {
        currentConfig = updated;
        this.serverConfig = updated;
      } else {
        this.serverConfig = currentConfig;
      }
    };

    assignUpdatedConfig(currentConfig);
    let changed = false;

    if (scope === 'tokens' || scope === 'all') {
      if (currentConfig.oauth.accessToken || currentConfig.oauth.refreshToken) {
        const updated = await this.settings.clearOAuthData(this.serverName, 'tokens');
        assignUpdatedConfig(updated);
        changed = true;
        logger.warn('Cleared OAuth tokens', { serverName: this.serverName });
      }
    }

    if (scope === 'client' || scope === 'all') {
      const supportsDynamicClient = currentConfig.oauth.dynamicRegistration?.enabled === true;

      if (
        supportsDynamicClient &&
        (currentConfig.oauth.clientId || currentConfig.oauth.clientSecret)
      ) {
        if (!this.personal) removeRegisteredClient(this.serverName);
        const updated = await this.settings.clearOAuthData(this.serverName, 'client');
        assignUpdatedConfig(updated);
        changed = true;
        logger.warn('Cleared OAuth client registration', { serverName: this.serverName });
      }
    }

    if (scope === 'discovery' && currentConfig.oauth.pendingAuthorization) {
      assignUpdatedConfig(await this.settings.clearOAuthData(this.serverName, 'discovery'));
    }

    if (scope === 'verifier' || scope === 'all') {
      this._codeVerifier = undefined;
      this._currentState = undefined;
      if (currentConfig.oauth.pendingAuthorization) {
        const updated = await this.settings.clearOAuthData(this.serverName, 'verifier');
        assignUpdatedConfig(updated);
        changed = true;
      }
    }

    if (changed) {
      this._currentState = undefined;
      const serverInfo = this.personal ? undefined : getServerByName(this.serverName);
      if (serverInfo) {
        serverInfo.status = 'oauth_required';
        serverInfo.oauth = undefined;
      }
    }
  }
}

const prepopulateScopesIfMissing = async (
  serverName: string,
  serverConfig: ServerConfig,
): Promise<void> => {
  // `[]` means resolved-to-no-scopes; a missing `oauth` block means never resolved, so
  // discovery must still run before the first registration too (#1227).
  if (serverConfig.oauth?.scopes !== undefined) {
    return;
  }

  if (!serverConfig.url) {
    return;
  }

  try {
    const scopes = await fetchScopesFromServer(
      serverConfig.url,
      await createOAuthFetch(serverConfig),
    );
    // `scopes !== undefined`: persist and honor an explicitly empty result too (see #1227).
    if (scopes !== undefined) {
      // Update the in-memory config first: if the DAO write below throws, this connection
      // attempt still proceeds with the correct scopes instead of requesting no scope.
      if (!serverConfig.oauth) {
        serverConfig.oauth = {};
      }
      serverConfig.oauth.scopes = scopes;

      const store = personalOAuthContexts.get(serverConfig) || sharedOAuthSettings;
      const updatedConfig = await store.mutateOAuthSettings(serverName, ({ oauth }) => {
        oauth.scopes = scopes;
      });

      if (updatedConfig) {
        logger.log('Stored auto-detected OAuth scopes during provider initialization', {
          serverName,
          scopes,
        });
      }
    }
  } catch (error) {
    logger.warn('Failed to auto-detect OAuth scopes during provider initialization', {
      serverName,
      error,
    });
  }
};

const hasAuthorizationHeader = (headers?: Record<string, string>): boolean => {
  if (!headers) {
    return false;
  }
  return Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
};

/**
 * Create an OAuth provider for a server if OAuth is configured
 *
 * @param serverName - Name of the server
 * @param serverConfig - Server configuration
 * @returns OAuthClientProvider instance or undefined if OAuth not configured
 */
const createOAuthProviderUnlocked = async (
  serverName: string,
  serverConfig: ServerConfig,
): Promise<OAuthClientProvider | undefined> => {
  const oauth = serverConfig.oauth;
  if (oauth?.enabled === false) {
    return undefined;
  }
  if (hasPersonalOAuth(serverConfig) && !personalOAuthContexts.has(serverConfig))
    throw personalAuthorizationRequired(serverName);

  // Create a provider when OAuth is explicitly configured, OR when the server
  // has no static Authorization header. The SDK's StreamableHTTPClientTransport
  // only intercepts a 401 OAuth challenge when an authProvider is attached, so a
  // URL-only remote server needs a provider up front for 401-driven auto-discovery
  // to run. A server whose auth is a static Authorization header / API key is left
  // alone so that header is preserved verbatim (see #1013, #1045).
  const hasOAuthConfig = Boolean(
    oauth &&
      (oauth.identityMode === 'personal' ||
        oauth.clientId ||
        oauth.accessToken ||
        oauth.refreshToken ||
        oauth.authorizationServerMetadata ||
        oauth.authorizationParams ||
        oauth.authorizationEndpoint ||
        oauth.tokenEndpoint ||
        oauth.dynamicRegistration?.enabled ||
        oauth.dynamicRegistration?.issuer ||
        oauth.dynamicRegistration?.registrationEndpoint),
  );

  if (!hasOAuthConfig && hasAuthorizationHeader(serverConfig.headers)) {
    return undefined;
  }

  // Discover and persist scopes before the first registration attempt, not only on later ones.
  await prepopulateScopesIfMissing(serverName, serverConfig);

  // Initialize OAuth for the server (performs registration if needed)
  // This ensures the client is registered before the SDK tries to use it
  try {
    if (!hasPersonalOAuth(serverConfig)) await initializeOAuthForServer(serverName, serverConfig);
  } catch (error) {
    logger.warn('Failed to initialize OAuth for server', { serverName, error });
    // Continue anyway - the SDK might be able to handle it
  }

  // Create and return the provider using the factory method
  const provider = await MCPHubOAuthProvider.create(serverName, serverConfig);

  logger.log('Created OAuth provider', JSON.stringify({ serverName }));
  return provider;
};

export const createOAuthProvider = (
  name: string,
  definition: ServerConfig,
): Promise<OAuthClientProvider | undefined> =>
  withReplicaLock(
    JSON.stringify(['oauth', name, personalOAuthContexts.get(definition)?.username || 'shared']),
    () => createOAuthProviderUnlocked(name, definition),
  );
