import type { SkillsDeliveryMode } from '../../../src/types/hostedSkill';
// Server status types
export type ServerStatus = 'connecting' | 'connected' | 'disconnected' | 'oauth_required';

// Market server types
export interface MarketServerRepository {
  type: string;
  url: string;
}

export interface MarketServerAuthor {
  name: string;
}

export type MarketServerInstallation =
  | {
      type: 'http';
      url: string;
      headers?: Record<string, string>;
    }
  | {
      type: 'stdio' | 'npm' | 'uvx' | 'docker' | 'cli' | 'python' | 'custom';
      command: string;
      args: string[];
      env?: Record<string, string>;
    };

export interface MarketServerArgument {
  description: string;
  required: boolean;
  example: string;
}

export interface MarketServerExample {
  title: string;
  description: string;
  prompt: string;
}

export interface MarketServerTool {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
}

export type MarketServerCapability = 'apps' | 'skills' | 'events';

export interface MarketServer {
  name: string;
  display_name: string;
  description: string;
  repository: MarketServerRepository;
  homepage: string;
  author: MarketServerAuthor;
  license: string;
  categories: string[];
  tags: string[];
  capabilities?: MarketServerCapability[];
  examples: MarketServerExample[];
  installations: {
    [key: string]: MarketServerInstallation;
  };
  arguments: Record<string, MarketServerArgument>;
  tools: MarketServerTool[];
  is_official?: boolean;
}

export type ChangelogCategory = 'feature' | 'fix' | 'breaking' | 'security';

export interface ChangelogEntry {
  product: 'mcphub';
  version: string;
  tagName: string;
  publishedAt: string;
  url: string;
  changelogUrl: string;
  title: string;
  summary: string;
  highlights: string[];
  fixes: string[];
  breakingChanges: string[];
  upgradeNotes: string[];
  categories: ChangelogCategory[];
  locale: 'en' | 'zh';
  bodyMarkdown: string;
  isStructured: boolean;
}

export interface ChangelogUpdateInfo {
  latestVersion: string | null;
  hasUpdate: boolean;
  entries: ChangelogEntry[];
  totalUpdateCount: number;
  changelogUrl: string;
  allChangelogUrl: string;
  source: 'mcphub-web' | 'npm-fallback' | 'disabled';
}

// Hub-wide file staging settings (#1056)
/**
 * Mirrors `FileStagingSettings` in `src/types/index.ts`. Kept as a local copy
 * because importing the backend module drags the whole `src/` graph into the
 * frontend typecheck (see the openapi errors it produces). Keep the two in
 * sync when adding a setting.
 */
export interface FileStagingConfig {
  enabled: boolean;
  maxFileBytes: number;
  inlineMaxBytes: number;
  perUserQuotaBytes: number;
  globalQuotaBytes: number;
  ttlHours: number;
  downloadTtlSeconds: number;
  uploadTtlSeconds: number;
  maxFilesPerUser: number;
  cleanupIntervalMinutes: number;
}

// Tool input schema types
export interface ToolInputSchema {
  type: string;
  properties?: Record<string, unknown>;
  required?: string[];
}

// Tool types
export interface Tool {
  name: string;
  description: string;
  defaultDescription?: string;
  hasDescriptionOverride?: boolean;
  tags?: string[];
  hiddenParams?: string[];
  disableResultCompression?: boolean;
  fileStaging?: { enabled: boolean; inputParams?: string[]; outputParams?: string[] };
  inputSchema: ToolInputSchema;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  enabled?: boolean;
}

// Prompt types
export interface Prompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{
    name: string;
    title?: string;
    description?: string;
    required?: boolean;
  }>;
  enabled?: boolean;
}

// Resource types
export interface Resource {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  enabled?: boolean;
}

// Built-in prompt argument definition
export interface PromptArgument {
  name: string;
  title?: string;
  description?: string;
  required?: boolean;
}

// Built-in prompt defined via configuration
export interface BuiltinPrompt {
  /** null or omitted publishes globally; an empty list publishes nowhere. */
  groupIds?: string[] | null;
  id: string;
  name: string;
  title?: string;
  description?: string;
  template: string;
  arguments?: PromptArgument[];
  enabled?: boolean;
}

// Built-in resource defined via configuration
export interface BuiltinResource {
  /** null or omitted publishes globally; an empty list publishes nowhere. */
  groupIds?: string[] | null;
  id: string;
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
  content: string;
  enabled?: boolean;
}

// Proxychains4 configuration for STDIO servers (Linux/macOS only)
export interface ProxychainsConfig {
  enabled?: boolean; // Enable/disable proxychains4 proxy routing
  type?: 'socks4' | 'socks5' | 'http'; // Proxy protocol type
  host?: string; // Proxy server hostname or IP address
  port?: number; // Proxy server port
  username?: string; // Proxy authentication username (optional)
  password?: string; // Proxy authentication password (optional)
  configPath?: string; // Path to custom proxychains4 configuration file (optional)
}

export interface CredentialSlot {
  target: 'env' | 'headers' | 'args' | 'url';
  allowed?: string[];
  name: string;
  label?: string;
  prefix?: string;
}

export interface MyCredentialBinding {
  serverName: string;
  credentialTemplate: CredentialSlot[];
  configured: boolean;
  configuredSlots: string[];
  valuePreviews?: Record<string, string>;
  updatedAt: string | null;
}

export interface ServerRouteConfig {
  primary: string;
  requireIdentical?: boolean;
  defaultRoute?: string;
  members: Record<string, string>;
}

export type RouteMemberCheckStatus = 'ok' | 'error' | 'unavailable';

export interface RouteMemberStatus {
  synonym: string;
  serverName?: string;
  isPrimary: boolean;
  status: RouteMemberCheckStatus;
  reason?: string;
  checkedAt: string;
}

export interface RouteValidationStatus {
  status: 'ok' | 'error';
  primary?: string;
  primarySynonym?: string;
  requireIdentical: boolean;
  defaultRoute?: string;
  reason?: string;
  checkedAt: string;
  members: RouteMemberStatus[];
}

// Server config types
export interface ServerConfig {
  id?: string;
  credentialTemplate?: CredentialSlot[];
  type?: 'stdio' | 'sse' | 'streamable-http' | 'openapi' | 'graphql' | 'route';
  description?: string;
  tags?: string[];
  repositoryUrl?: string; // Optional link to the server's source repository (#1495)
  documentationUrl?: string; // Optional link to the server's documentation (#1495)
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  visibleValues?: ServerValueKeys;
  hiddenValues?: ServerValueKeys;
  retainValues?: ServerValueKeys;
  removeValues?: ServerValueKeys;
  expectedVisibleValues?: ServerValueKeys;
  passthroughHeaders?: string[];
  enabled?: boolean;
  // Per-server visibility for non-admin users.
  visibility?: 'private' | 'group' | 'public';
  sharedWithUserGroups?: string[];
  sharedWithUsers?: string[];
  proxySkills?: boolean;
  protocolNegotiation?: 'auto' | 'legacy'; // STDIO and Streamable HTTP default to auto except for legacy elicitation relays.
  enableKeepAlive?: boolean; // Enable remote health checks; disconnected remote servers always retry
  keepAliveInterval?: number; // Health check interval in milliseconds (default: 60000ms)
  perSessionClient?: boolean; // Create a dedicated upstream client per downstream session instead of sharing one connection (for stateful servers like Playwright)
  // On-demand spawning: start the stdio process only when a tool call arrives,
  // and shut it down automatically after a period of inactivity (stdio only).
  startOnDemand?: boolean;
  idleTimeoutMs?: number; // Milliseconds of inactivity before shutting down (default: 300_000)
  tools?: Record<string, { enabled: boolean; description?: string; tags?: string[]; hiddenParams?: string[]; fileStaging?: { enabled: boolean; inputParams?: string[]; outputParams?: string[] } }>; // Tool-specific configurations with enable/disable state and custom descriptions
  staging?: { shared?: boolean; adapter?: 'ssh' }; // File staging trust (#1056)
  prompts?: Record<string, { enabled: boolean; description?: string }>; // Prompt-specific configurations with enable/disable state and custom descriptions
  resources?: Record<string, { enabled: boolean; description?: string }>; // Resource-specific configurations with enable/disable state and custom descriptions
  options?: {
    timeout?: number; // Request timeout in milliseconds
    resetTimeoutOnProgress?: boolean; // Reset timeout on progress notifications
    maxTotalTimeout?: number; // Maximum total timeout in milliseconds
    maxBufferSize?: number; // Stdio read buffer limit in bytes
  }; // MCP request options configuration
  // Proxychains4 proxy configuration for STDIO servers (Linux/macOS only, Windows not supported)
  proxy?: ProxychainsConfig;
  // OAuth authentication for upstream MCP servers
  oauth?: {
    enabled?: boolean; // Set false to disable OAuth discovery and send only configured headers
    identityMode?: 'shared' | 'personal';
    allowInsecureTokenEndpoint?: boolean; // Admin-only HTTP token endpoint exception
    clientId?: string; // OAuth client ID
    clientSecret?: string; // OAuth client secret
    redirectUri?: string; // Preferred redirect URI for authorization requests and registration
    scopes?: string[]; // Required OAuth scopes
    accessTokenExpiresAt?: number;
    accessToken?: string; // Pre-obtained access token (if available)
    refreshToken?: string; // Refresh token for renewing access
    dynamicRegistration?: {
      enabled?: boolean; // Enable/disable dynamic registration
      issuer?: string; // OAuth issuer URL for discovery
      registrationEndpoint?: string; // Direct registration endpoint URL
      metadata?: {
        client_name?: string;
        client_uri?: string;
        logo_uri?: string;
        scope?: string;
        redirect_uris?: string[];
        grant_types?: string[];
        response_types?: string[];
        token_endpoint_auth_method?: string;
        contacts?: string[];
        software_id?: string;
        software_version?: string;
        [key: string]: any;
      };
      initialAccessToken?: string;
    };
    resource?: string; // OAuth resource parameter (RFC8707)
    authorizationRelay?: { allowedRedirectOrigins: string[] };
    authorizationParams?: Record<string, string>;
    authorizationServerMetadata?: {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      response_types_supported: string[];
      code_challenge_methods_supported?: string[];
      token_endpoint_auth_methods_supported?: string[];
      scopes_supported?: string[];
      registration_endpoint?: string;
      revocation_endpoint?: string;
      authorization_response_iss_parameter_supported?: boolean;
      [key: string]: unknown;
    };
    authorizationEndpoint?: string; // Authorization endpoint (authorization code flow)
    tokenEndpoint?: string; // Token endpoint for exchanging authorization codes for tokens
    revocationEndpoint?: string; // Token revocation endpoint (RFC 7009)
    pendingAuthorization?: {
      authorizationUrl?: string;
      state?: string;
      codeVerifier?: string;
      createdAt?: number;
    };
  };
  // OpenAPI specific configuration
  openapi?: {
    url?: string; // OpenAPI specification URL
    schema?: Record<string, any>; // Complete OpenAPI JSON schema
    version?: string; // OpenAPI version (default: '3.1.0')
    security?: OpenAPISecurityConfig; // Security configuration for API calls
    // Credential used only to download the spec document when it authenticates
    // differently from the API (#1079); falls back to `security`.
    specSecurity?: OpenAPISecurityConfig;
    passthroughHeaders?: string[]; // Header names to pass through from tool call requests to upstream OpenAPI endpoints
    cookieSession?: boolean; // Opt-in: capture upstream Set-Cookie and replay on later calls, isolated per downstream MCP session
  };
  // GraphQL specific configuration (#1657). Only predefined query operations
  // are exposed; mutations and subscriptions are rejected.
  graphql?: {
    schema?: string; // Inline GraphQL schema document (SDL)
    schemaPath?: string; // Schema document path, resolved inside `root`
    root?: string; // Directory boundary for `schemaPath` and operation paths
    operations?: GraphQLOperationConfig[];
    security?: OpenAPISecurityConfig;
    passthroughHeaders?: string[];
  };
  route?: ServerRouteConfig;
}

// One predefined GraphQL operation exposed as a tool (#1657). Exactly one of
// `document` (inline) or `path` (file inside `graphql.root`) must be set.
export interface GraphQLOperationConfig {
  document?: string;
  path?: string;
  description?: string; // Tool description override; the operation name stays the tool name
}

// OpenAPI Security Configuration
export interface OpenAPISecurityConfig {
  type: 'none' | 'apiKey' | 'http' | 'oauth2' | 'openIdConnect';
  // API Key authentication
  apiKey?: {
    name: string; // Header/query/cookie name
    in: 'header' | 'query' | 'cookie';
    value: string; // The API key value
  };
  // HTTP authentication (Basic, Bearer, etc.)
  http?: {
    scheme: 'basic' | 'bearer' | 'digest'; // HTTP auth scheme
    bearerFormat?: string; // Bearer token format (e.g., JWT)
    credentials?: string; // Base64 encoded credentials for basic auth or bearer token
  };
  // OAuth2 (simplified - mainly for bearer tokens)
  oauth2?: {
    tokenUrl?: string; // Token endpoint for client credentials flow
    clientId?: string;
    clientSecret?: string;
    scopes?: string[]; // Required scopes
    token?: string; // Pre-obtained access token
    expiresAt?: number; // Access token expiration timestamp in milliseconds
  };
  // OpenID Connect
  openIdConnect?: {
    url: string; // OpenID Connect discovery URL
    clientId?: string;
    clientSecret?: string;
    token?: string; // Pre-obtained ID token
  };
}

// Server types
export interface Server {
  name: string;
  protocolVersion?: string;
  requestScoped?: boolean;
  version?: string;
  serverInfoName?: string;
  routeStatus?: RouteValidationStatus;
  owner?: string;
  visibility?: 'private' | 'group' | 'public';
  status: ServerStatus;
  error?: string;
  recovery?: { attempts: number; lastAttemptAt?: number; nextAttemptAt?: number };
  tools?: Tool[];
  prompts?: Prompt[];
  resources?: Resource[];
  resourceTemplateCount?: number;
  capabilitySummary?: { skills?: boolean; events?: boolean; tasks?: boolean; apps?: boolean };
  upstreamSkills?: { uri: string; name: string; description?: string }[];
  upstreamEvents?: { name: string; description?: string; delivery: string[] }[];
  config?: ServerConfig;
  enabled?: boolean;
  // Resolved npx/uvx package version + registry update hint for stdio servers
  // (#1166). Runtime state at the top level, like `version`.
  packageVersion?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  oauth?: {
    identityMode?: 'shared' | 'personal';
    authorizationUrl?: string;
    state?: string;
    connected?: boolean;
    clientIdConfigured?: boolean; // A static oauth.clientId is set (dynamic registration suppressed)
    // Upstream authorization knowledge, tracked separately from connection
    // status (#1801). `unknown` means "not verified", never a re-auth prompt.
    authorizationState?: 'authorized' | 'unauthorized' | 'unknown';
  };
}

// Group types
// Group server configuration - supports tool selection
export interface IGroupServerConfig {
  name: string; // Server name
  alias?: string; // Optional exposed name for this server within the group
  preserveToolNames?: boolean; // Expose upstream tool names without a server prefix
  tools?: string[] | 'all'; // Array of specific tool names to include, or 'all' for all tools (default: 'all')
  prompts?: string[] | 'all'; // Array of specific prompt names to include, or 'all' for all prompts (default: 'all')
  resources?: string[] | 'all'; // Array of specific resource URIs to include, or 'all' for all resources (default: 'all')
  skills?: string[] | 'all'; // Array of specific upstream Skill URIs to include, or 'all' for all Skills (default: 'all')
  pinnedTools?: string[]; // Tool names listed next to the meta-tools on $smart/<group> (must also be selected in tools)
}

export interface Group {
  owner?: string;
  visibility?: 'private' | 'group' | 'public';
  sharedWithUserGroups?: string[];
  sharedWithUsers?: string[];
  id: string;
  name: string;
  description?: string;
  instructions?: string;
  pluginName?: string;
  skillsDelivery?: SkillsDeliveryMode;
  servers: string[] | IGroupServerConfig[]; // Supports both old and new format
}

// Environment variable types
export type ServerValueKeys = Partial<Record<'env' | 'headers', string[]>>;

export interface EnvVar {
  key: string;
  value: string;
  visible?: boolean;
  retain?: boolean;
  hidden?: boolean;
  missing?: boolean;
}

// Form data types
export interface ServerFormData {
  proxySkills?: boolean;
  protocolNegotiation?: 'auto' | 'legacy';
  credentialTemplate?: CredentialSlot[];
  name: string;
  description?: string;
  tags?: string[];
  repositoryUrl?: string;
  documentationUrl?: string;
  url: string;
  command: string;
  arguments: string;
  args?: string[]; // Added explicit args field
  type?: 'stdio' | 'sse' | 'streamable-http' | 'openapi' | 'graphql' | 'route'; // Added type field with openapi/graphql/route support
  env: EnvVar[];
  headers: EnvVar[];
  passthroughHeaders?: string;
  // Visibility for non-admin users.
  visibility?: 'private' | 'group' | 'public';
  sharedWithUserGroups?: string[];
  sharedWithUsers?: string[];
  options?: {
    timeout?: number;
    resetTimeoutOnProgress?: boolean;
    maxTotalTimeout?: number;
    maxBufferSize?: number;
  };
  // Proxychains4 proxy configuration for STDIO servers (Linux/macOS only).
  // Round-tripped from the stored config so an edit does not drop it.
  proxy?: ProxychainsConfig;
  // Per-tool file staging and the server staging declaration (#1056).
  // Round-tripped from the stored config: the form has no editors for them
  // yet, but saving any other field must not silently disable staging.
  tools?: ServerConfig['tools'];
  staging?: ServerConfig['staging'];
  keepAlive?: {
    enabled?: boolean;
    interval?: number;
  };
  // Create a dedicated upstream client per downstream session (stateful servers)
  perSessionClient?: boolean;
  // On-demand spawning (stdio only): start the process on first tool call and
  // shut it down after a period of inactivity.
  startOnDemand?: boolean;
  idleTimeoutMs?: number;
  oauth?: {
    enabled?: boolean;
    identityMode?: 'shared' | 'personal';
    clientId?: string;
    allowInsecureTokenEndpoint?: boolean;
    clientSecret?: string;
    scopes?: string;
    accessTokenExpiresAt?: number;
    accessToken?: string;
    refreshToken?: string;
    authorizationRelay?: { allowedRedirectOrigins: string[] };
    authorizationParams?: Record<string, string>;
    authorizationServerMetadata?: NonNullable<ServerConfig['oauth']>['authorizationServerMetadata'];
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
    resource?: string;
    // Round-trip-only OAuth sub-fields (#1193). The form has no editors for
    // them, so the edit/duplicate flows carry the stored values through
    // `ServerFormData` to the submit payload instead of dropping them.
    // Declared once here and typed by indexed access into the frontend
    // `ServerConfig['oauth']` contract, which mirrors the backend
    // `ServerConfig['oauth']` (src/types/index.ts) field for field, so the two
    // shapes cannot drift and `buildServerPayload`'s `Partial<ServerConfig>`
    // return type stays assignment-compatible without casts.
    // Note: `dynamicRegistration` is the RFC7591 sub-object (not a boolean).
    dynamicRegistration?: NonNullable<ServerConfig['oauth']>['dynamicRegistration'];
    redirectUri?: NonNullable<ServerConfig['oauth']>['redirectUri'];
    revocationEndpoint?: NonNullable<ServerConfig['oauth']>['revocationEndpoint'];
  };
  // OpenAPI specific fields
  openapi?: {
    url?: string;
    schema?: string; // JSON schema as string for form input
    inputMode?: 'url' | 'schema'; // Mode to determine input type
    version?: string;
    securityType?: 'none' | 'apiKey' | 'http' | 'oauth2' | 'openIdConnect';
    // API Key fields
    apiKeyName?: string;
    apiKeyIn?: 'header' | 'query' | 'cookie';
    apiKeyValue?: string;
    // HTTP auth fields
    httpScheme?: 'basic' | 'bearer' | 'digest';
    httpCredentials?: string;
    // OAuth2 fields
    oauth2TokenUrl?: string;
    oauth2ClientId?: string;
    oauth2ClientSecret?: string;
    oauth2Token?: string;
    oauth2ExpiresAt?: number;
    // OpenID Connect fields
    openIdConnectUrl?: string;
    openIdConnectClientId?: string;
    openIdConnectClientSecret?: string;
    openIdConnectToken?: string;
    // Spec-download security fields (openapi.specSecurity, #1079). oauth2 is
    // limited to a static token (dynamic fetch only exists for the main
    // `security`); the stored config otherwise accepts the full
    // OpenAPISecurityConfig via JSON import.
    specSecurityType?: 'none' | 'apiKey' | 'http' | 'oauth2';
    specApiKeyName?: string;
    specApiKeyIn?: 'header' | 'query' | 'cookie';
    specApiKeyValue?: string;
    specHttpScheme?: 'basic' | 'bearer';
    specHttpCredentials?: string;
    specOauth2Token?: string;
    // Passthrough headers
    passthroughHeaders?: string; // Comma-separated list of header names
    cookieSession?: boolean; // Opt-in dynamic cookie session handling
  };
  // GraphQL specific fields (#1657)
  graphql?: {
    endpoint?: string; // GraphQL endpoint URL
    schemaInputMode?: 'inline' | 'path';
    schema?: string; // Inline SDL
    schemaPath?: string;
    root?: string;
    // One entry per predefined operation. `inputMode` selects which of
    // document/path is sent, so the form can never produce both.
    operations?: Array<{
      inputMode?: 'inline' | 'path';
      document?: string;
      path?: string;
      description?: string;
    }>;
    securityType?: 'none' | 'apiKey' | 'http' | 'oauth2' | 'openIdConnect';
    apiKeyName?: string;
    apiKeyIn?: 'header' | 'query' | 'cookie';
    apiKeyValue?: string;
    httpScheme?: 'basic' | 'bearer' | 'digest';
    httpCredentials?: string;
    oauth2TokenUrl?: string;
    oauth2ClientId?: string;
    oauth2ClientSecret?: string;
    oauth2Token?: string;
    oauth2ExpiresAt?: number;
    openIdConnectUrl?: string;
    openIdConnectToken?: string;
    passthroughHeaders?: string; // Comma-separated list of header names
  };
  // Route-context specific fields (#1961)
  route?: {
    primary: string;
    requireIdentical: boolean;
    defaultRoute: string;
    members: Array<{
      synonym: string;
      serverName: string;
    }>;
  };
}

// Group form data types
export interface GroupFormData {
  visibility?: Group['visibility'];
  sharedWithUserGroups?: string[];
  sharedWithUsers?: string[];
  name: string;
  description: string;
  instructions: string;
  skillsDelivery: SkillsDeliveryMode;
  servers: string[] | IGroupServerConfig[]; // Updated to support new format
}

// API response types
export interface ApiResponse<T = any> {
  success: boolean;
  message?: string;
  data?: T;
  errors?: string[];
}

export interface UserGroupSummary {
  id: string;
  name: string;
  description?: string;
  memberCount: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface UserGroupMemberSummary {
  username: string;
  email?: string | null;
  disabled?: boolean;
  sources: string[];
}

// Bearer authentication key configuration (frontend view model)
export type BearerKeyAccessType = 'all' | 'groups' | 'servers' | 'custom' | 'exclude';
export type BearerKeyKind = 'system' | 'user';

export interface BearerKey {
  id: string;
  name: string;
  token: string;
  enabled: boolean;
  kind?: BearerKeyKind;
  owner?: string;
  accessType: BearerKeyAccessType;
  allowedGroups?: string[];
  allowedServers?: string[];
  excludedGroups?: string[];
  excludedServers?: string[];
  expiresAt?: string | null;
  lastUsedAt?: string | null;
}

export interface BearerKeyWritePayload extends Partial<Omit<BearerKey, 'id' | 'token' | 'lastUsedAt'>> {
  expiresInDays?: number | null;
}

// Auth types
export interface IUser {
  username: string;
  isAdmin?: boolean;
  allowStdioInstall?: boolean;
  permissions?: string[];
  /** How the current session authenticated, e.g. 'sso' or 'password'. */
  authVia?: string;
}

// User management types
export interface User {
  disabled?: boolean;
  userGroups?: string[];
  username: string;
  isAdmin: boolean;
  allowStdioInstall?: boolean;
  email?: string;
}

export interface UserFormData {
  username: string;
  password: string;
  /** Supplied by the active role provider, never by a form field. */
  isAdmin?: boolean;
  allowStdioInstall?: boolean;
  email?: string;
}

export interface UserUpdateData {
  disabled?: boolean;
  userGroups?: string[];
  isAdmin?: boolean;
  allowStdioInstall?: boolean;
  newPassword?: string;
  email?: string;
}

export interface UserStats {
  totalUsers: number;
  adminUsers: number;
  regularUsers: number;
}

export interface AuthState {
  isAuthenticated: boolean;
  user: IUser | null;
  loading: boolean;
  error: string | null;
}

export interface LoginCredentials {
  username: string;
  password: string;
}

export interface RegisterCredentials extends LoginCredentials {
  isAdmin?: boolean;
}

export interface ChangePasswordCredentials {
  currentPassword: string;
  newPassword: string;
}

export interface AuthResponse {
  success: boolean;
  token?: string;
  user?: IUser;
  message?: string;
  code?: string;
  isUsingDefaultPassword?: boolean;
  requiresTwoFactor?: boolean;
  twoFactorToken?: string;
  methods?: ('totp' | 'recovery')[];
  recoveryCodesRemaining?: number;
  lockedUntil?: string;
}

// Official Registry types (from registry.modelcontextprotocol.io)
export interface RegistryVariable {
  choices?: string[];
  default?: string;
  description?: string;
  format?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  value?: string;
}

export interface RegistryVariables {
  [key: string]: RegistryVariable;
}

export interface RegistryEnvironmentVariable {
  choices?: string[];
  default?: string;
  description?: string;
  format?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  name: string;
  value?: string;
  variables?: RegistryVariables;
}

export interface RegistryPackageArgument {
  choices?: string[];
  default?: string;
  description?: string;
  format?: string;
  isRepeated?: boolean;
  isRequired?: boolean;
  isSecret?: boolean;
  name: string;
  type?: string;
  value?: string;
  valueHint?: string;
  variables?: RegistryVariables;
}

export interface RegistryTransportHeader {
  choices?: string[];
  default?: string;
  description?: string;
  format?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  name: string;
  value?: string;
  variables?: RegistryVariables;
}

export interface RegistryTransport {
  headers?: RegistryTransportHeader[];
  type: string;
  url?: string;
}

export interface RegistryPackage {
  environmentVariables?: RegistryEnvironmentVariable[];
  fileSha256?: string;
  identifier: string;
  packageArguments?: RegistryPackageArgument[];
  registryBaseUrl?: string;
  registryType: string;
  runtimeArguments?: RegistryPackageArgument[];
  runtimeHint?: string;
  transport?: RegistryTransport;
  version?: string;
}

export interface RegistryRemote {
  headers?: RegistryTransportHeader[];
  type: string;
  url: string;
}

export interface RegistryRepository {
  id?: string;
  source?: string;
  subfolder?: string;
  url?: string;
}

export interface RegistryIcon {
  mimeType: string;
  sizes?: string[];
  src: string;
  theme?: string;
}

export interface RegistryServerData {
  $schema?: string;
  _meta?: {
    'io.modelcontextprotocol.registry/publisher-provided'?: Record<string, any>;
  };
  description: string;
  icons?: RegistryIcon[];
  name: string;
  packages?: RegistryPackage[];
  remotes?: RegistryRemote[];
  repository?: RegistryRepository;
  title: string;
  version: string;
  websiteUrl?: string;
}

export interface RegistryOfficialMeta {
  isLatest?: boolean;
  publishedAt?: string;
  status?: string;
  updatedAt?: string;
}

export interface RegistryServerEntry {
  _meta?: {
    'io.modelcontextprotocol.registry/official'?: RegistryOfficialMeta;
  };
  server: RegistryServerData;
}

export interface RegistryMetadata {
  count: number;
  nextCursor?: string;
}

export interface RegistryServersResponse {
  metadata: RegistryMetadata;
  servers: RegistryServerEntry[];
}

export interface RegistryServerVersionsResponse {
  metadata: RegistryMetadata;
  servers: RegistryServerEntry[];
}

export interface RegistryServerVersionResponse {
  _meta?: {
    'io.modelcontextprotocol.registry/official'?: RegistryOfficialMeta;
  };
  server: RegistryServerData;
}

// Activity types for tool call tracking
export type ActivityStatus = 'success' | 'error';

export interface Activity {
  id: string;
  timestamp: string;
  server: string;
  tool: string;
  duration: number;
  status: ActivityStatus;
  input?: string;
  output?: string;
  group?: string;
  username?: string;
  keyId?: string;
  keyName?: string;
  sourceIp?: string;
  errorMessage?: string;
}

export interface ActivityStats {
  totalCalls: number;
  successCount: number;
  errorCount: number;
  avgDuration: number;
}

export interface ActivityFilter {
  server?: string;
  tool?: string;
  status?: ActivityStatus;
  group?: string;
  username?: string;
  keyId?: string;
  keyName?: string;
  startDate?: string;
  endDate?: string;
}

export interface ActivityFilterOptions {
  servers: string[];
  tools: string[];
  groups: string[];
  usernames: string[];
  keyNames: string[];
}

// Configuration template types for team sharing
export interface ConfigTemplate {
  version: string;
  name: string;
  description?: string;
  createdAt: string;
  servers: Record<string, TemplateServerConfig>;
  groups: TemplateGroup[];
  requiredEnvVars: string[];
}

export interface TemplateServerConfig {
  type?: ServerConfig['type'];
  description?: string;
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  passthroughHeaders?: string[];
  enabled?: boolean;
  proxySkills?: boolean;
  protocolNegotiation?: 'auto' | 'legacy'; // STDIO and Streamable HTTP default to auto except for legacy elicitation relays.
  enableKeepAlive?: boolean;
  keepAliveInterval?: number;
  tools?: Record<string, { enabled: boolean; description?: string }>;
  prompts?: Record<string, { enabled: boolean; description?: string }>;
  resources?: Record<string, { enabled: boolean; description?: string }>;
  options?: ServerConfig['options'];
  proxy?: ProxychainsConfig;
  oauth?: {
    enabled?: boolean;
    identityMode?: 'shared' | 'personal';
    clientId?: string;
    allowInsecureTokenEndpoint?: boolean;
    clientSecret?: string;
    scopes?: string[];
    accessToken?: string;
    refreshToken?: string;
    dynamicRegistration?: {
      enabled?: boolean;
      issuer?: string;
      registrationEndpoint?: string;
      metadata?: {
        client_name?: string;
        client_uri?: string;
        logo_uri?: string;
        scope?: string;
        redirect_uris?: string[];
        grant_types?: string[];
        response_types?: string[];
        token_endpoint_auth_method?: string;
        contacts?: string[];
        software_id?: string;
        software_version?: string;
        [key: string]: any;
      };
      initialAccessToken?: string;
    };
    resource?: string;
    authorizationRelay?: { allowedRedirectOrigins: string[] };
    authorizationParams?: Record<string, string>;
    authorizationServerMetadata?: NonNullable<ServerConfig['oauth']>['authorizationServerMetadata'];
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
  };
  openapi?: {
    url?: string;
    schema?: Record<string, any>;
    version?: string;
    security?: OpenAPISecurityConfig;
    specSecurity?: OpenAPISecurityConfig; // Spec-download credential (#1079)
    passthroughHeaders?: string[];
  };
  graphql?: {
    schema?: string;
    schemaPath?: string;
    root?: string;
    operations?: GraphQLOperationConfig[];
    security?: OpenAPISecurityConfig;
    passthroughHeaders?: string[];
  };
  route?: ServerRouteConfig;
}

export interface TemplateGroup {
  name: string;
  description?: string;
  servers: IGroupServerConfig[];
}

export interface TemplateImportResult {
  success: boolean;
  serversCreated: number;
  serversSkipped: number;
  groupsCreated: number;
  groupsSkipped: number;
  requiredEnvVars: string[];
  details: TemplateImportDetail[];
}

export interface TemplateImportDetail {
  type: 'server' | 'group';
  name: string;
  action: 'created' | 'skipped' | 'failed';
  message?: string;
  missingEnvVars?: string[];
}

// Context Footprint cost DTOs
export interface ItemCost {
  kind: 'tool' | 'prompt' | 'resource';
  name: string;
  cost: number;
  enabled: boolean;
}

export interface ServerCost {
  name: string;
  connected: boolean;
  exposed: number;
  gross: number;
  items: ItemCost[];
}

export interface SmartRoutingCost {
  base: number;
  progressiveDisclosure: number;
}

export interface GroupCost {
  id: string;
  name: string;
  connectedCount: number;
  totalCount: number;
  direct: { exposed: number; gross: number };
  smartRouting: SmartRoutingCost | null;
}

// Effective security requirement a parsed OpenAPI spec declares (#1077).
// Structural fields only — the spec can never supply the secret itself.
export interface OpenAPIDeclaredSecurity {
  declared: boolean;
  supported: boolean;
  prefill?: {
    type: 'none' | 'apiKey' | 'http' | 'oauth2' | 'openIdConnect';
    apiKey?: { name: string; in: 'header' | 'query' | 'cookie' };
    http?: { scheme: 'basic' | 'bearer' | 'digest'; bearerFormat?: string };
    oauth2?: { tokenUrl?: string };
    openIdConnect?: { url?: string };
  };
  summary: string;
  alternatives: number;
  requiresCredentials: boolean;
  unsupportedReason?: string;
  cookieHint?: boolean;
}

// Pre-save OpenAPI import preview (#1082)
export interface OpenApiToolStats {
  toolCount: number;
  definitionsBytes: number;
  estimatedTokens: number;
  declaredSecurity?: OpenAPIDeclaredSecurity;
}

// Pre-save GraphQL import preview (#1657)
export interface GraphQLToolStats {
  toolCount: number;
  definitionsBytes: number;
  estimatedTokens: number;
  warnings: string[];
}

export interface Passkey {
  id: string;
  name: string;
  rpId: string;
  createdAt: string;
  lastUsedAt: string | null;
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
}

export interface OAuthApproval {
  id: string;
  clientId: string;
  scopes: string[];
  redirectUri: string;
  resource?: string;
  approvedAt: string;
  expiresAt: string;
}

// Configuration & access audit trail types (#1530)
export type AuditActorVia =
  | 'jwt'
  | 'bearer'
  | 'sso'
  | 'forward-auth'
  | 'skip-auth'
  | 'password'
  | 'oauth';

export type AuditTargetType =
  | 'server'
  | 'group'
  | 'bearer_key'
  | 'user'
  | 'system_config'
  | 'template'
  | 'skill';

export type AuditOutcome = 'success' | 'failure';

export type AuditDetailValue = string | number | boolean | string[];

export interface AuditEvent {
  id: string;
  occurredAt: string;
  actorUsername: string;
  actorVia: AuditActorVia | string;
  actorKeyId?: string | null;
  action: string;
  targetType: AuditTargetType | string;
  targetId: string;
  outcome: AuditOutcome | string;
  changedFields?: string[] | null;
  detail?: Record<string, AuditDetailValue> | null;
  ip?: string | null;
  requestId?: string | null;
}

export interface AuditEventFilter {
  actor?: string;
  actionPrefix?: string;
  targetType?: AuditTargetType | '';
  targetId?: string;
  startDate?: string;
  endDate?: string;
}

export interface AuditPagination {
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface AuditCleanupResult {
  deletedCount: number;
  retentionDays: number;
  skipped?: boolean;
}
