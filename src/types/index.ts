import type { UpstreamResourceTemplate } from './resourceTemplate.js';
import type { SkillsDeliveryMode } from './hostedSkill.js';
import type { FakeIpException } from './network.js';
import type { ToolPolicyRule, PolicyDecision } from './toolPolicy.js';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  RequestOptions,
  type OAuthDiscoveryState,
} from '@modelcontextprotocol/client';
import { SmartRoutingConfig } from '../utils/smartRouting.js';

export interface CapabilitySnapshot {
  serverName: string;
  principal: string;
  fingerprint: string;
  capturedAt: string;
  tools: import('@modelcontextprotocol/client').Tool[];
}

export interface CapabilityCacheStatus {
  state: 'fresh' | 'stale' | 'missing';
  capturedAt?: string;
}

// User interface
export interface IUser {
  disabled?: boolean;
  /** Last suspension time and dashboard session generation. */
  suspendedAt?: string;
  userGroups?: string[];
  username: string;
  password: string;
  isAdmin?: boolean;
  allowStdioInstall?: boolean;
  email?: string | null;
  ssoUserId?: string | null;
  /** Stable identity for per-principal paths (DB users); never rendered. */
  id?: string;
  /** File-mode stable salt for per-principal paths; generated on first use. */
  stagingSalt?: string;
}

export const MANUAL_USER_GROUP_SOURCE = 'manual';
export const SETTINGS_SYNC_USER_GROUP_SOURCE = 'settings_sync';

export interface IUserGroup {
  id: string;
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface IUserGroupMembership {
  username: string;
  userId?: string;
  groupId: string;
  source: string;
  grantedBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface IUserGroupSummary extends IUserGroup {
  memberCount: number;
}

export interface IUserGroupMemberSummary {
  username: string;
  email?: string | null;
  disabled?: boolean;
  sources: string[];
}

export type { SkillsDeliveryMode } from './hostedSkill.js';

// Group interface for server grouping
export interface IGroup {
  visibility?: 'private' | 'group' | 'public';
  sharedWithUserGroups?: string[];
  sharedWithUsers?: string[];
  id: string; // Unique UUID for the group
  name: string; // Display name of the group
  description?: string; // Optional description of the group
  instructions?: string; // Sent as the MCP initialize instructions on this group's routes
  pluginName?: string;
  skillsDelivery?: SkillsDeliveryMode; // How Skills are delivered on this group's routes (default: 'native')
  servers: string[] | IGroupServerConfig[]; // Array of server names or server configurations that belong to this group
  owner?: string; // Owner of the group, defaults to 'admin' user
}

// Server configuration within a group - supports tool selection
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

// OAuth Provider Configuration for MCP Authorization Server
export interface OAuthProviderConfig {
  enabled?: boolean; // Enable/disable OAuth provider
  issuerUrl: string; // Authorization server's issuer identifier (e.g., 'http://auth.external.com')
  baseUrl?: string; // Base URL for the authorization server metadata endpoints (defaults to issuerUrl)
  serviceDocumentationUrl?: string; // URL for human-readable OAuth documentation
  scopesSupported?: string[]; // List of OAuth scopes supported
  endpoints: {
    authorizationUrl: string; // External OAuth authorization endpoint
    tokenUrl: string; // External OAuth token endpoint
    revocationUrl?: string; // External OAuth revocation endpoint (optional)
  };
  // Token verification function details
  verifyAccessToken?: {
    endpoint?: string; // Optional: External endpoint to verify access tokens
    headers?: Record<string, string>; // Optional: Headers for token verification requests
  };
  // Client management
  clients?: Array<{
    client_id: string; // Client identifier
    redirect_uris: string[]; // Allowed redirect URIs for this client
    scopes?: string[]; // Scopes this client can request
  }>;
}

export interface BetterAuthProviderToggle {
  enabled?: boolean; // Enable/disable the provider
}

export interface BetterAuthOidcProviderConfig extends BetterAuthProviderToggle {
  providerId?: string; // Provider identifier used by Better Auth generic OAuth plugin
  discoveryUrl?: string; // OIDC discovery URL for a local issuer
  emailClaim?: string; // Top-level ID token claim for the OIDC email
  logoutRedirectUrl?: string; // Public URL registered with the issuer for post-logout redirection
  scopes?: string[]; // Requested scopes for login
  pkce?: boolean; // Enable/disable PKCE for the provider
  prompt?:
    | 'none'
    | 'login'
    | 'create'
    | 'consent'
    | 'select_account'
    | 'select_account consent'
    | 'login consent';
}

export interface BetterAuthConfig {
  enabled?: boolean; // Enable/disable Better Auth integration
  baseUrl?: string; // Public base URL used to build Better Auth redirect URIs
  basePath?: string; // Base path to mount Better Auth handler
  trustedOrigins?: string[]; // Explicitly trusted origins for social/OIDC login requests
  disableAutoCreate?: boolean; // When true, SSO login will not auto-create new users
  disablePasswordLogin?: boolean; // When true and an SSO provider is enabled, username/password login is refused
  allowedEmailDomains?: string[]; // When non-empty, SSO sign-in requires a verified email in one of these domains
  providers?: {
    google?: BetterAuthProviderToggle;
    github?: BetterAuthProviderToggle;
    oidc?: BetterAuthOidcProviderConfig;
  };
}

export type ForwardAuthMode = 'jwks';

export interface ForwardAuthJwksConfig {
  uri?: string; // JWKS endpoint of the upstream identity provider (https required)
  issuer?: string; // Expected `iss` claim; tokens with this issuer are verified and never fall back
  audience?: string | string[]; // Accepted `aud` claim value(s)
  algorithms?: string[]; // Allowed asymmetric algorithms (default: RS256, ES256)
  tokenHeader?: string; // Header carrying the JWT, raw or as `Bearer <jwt>` (default: the bearer auth header)
}

export interface ForwardAuthConfig {
  enabled?: boolean; // Enable/disable trusting identity from an upstream gateway (default: false)
  mode?: ForwardAuthMode; // Verification mode; only 'jwks' is supported
  jwks?: ForwardAuthJwksConfig;
  usernameClaim?: string; // Claim used for the local username of new users (default: preferred_username)
  emailClaim?: string; // Claim used for the email of new users (default: email)
  autoCreate?: boolean; // Create a local non-admin user on first sight of an identity (default: true)
}

export type ToolResultCompressionStrategy = 'auto' | 'json' | 'log' | 'search' | 'diff' | 'text';

export interface ToolResultCompressionConfig {
  enabled?: boolean;
  minTokens?: number;
  maxOutputTokens?: number;
  strategy?: ToolResultCompressionStrategy;
  // Text blocks carrying encoded binary data (base64) are never compressed,
  // because a shortened payload is corrupt. Up to this size they pass through
  // unchanged; above it the result becomes an error that asks for smaller reads.
  binaryPayloadMaxTokens?: number;
  // Server names whose tool results are never compressed.
  excludedServers?: string[];
}

export type { ToolPolicyRule, PolicyDecision } from './toolPolicy.js';

export interface ToolPolicyAudit extends PolicyDecision {
  serverId?: string;
  groupId?: string;
}

/**
 * Global file staging settings (#1056). Disabled by default; PR1 exposes them
 * through the API only, the dashboard UI ships in PR2.
 */
export interface FileStagingSettings {
  enabled: boolean;
  maxFileBytes: number;
  inlineMaxBytes: number;
  perUserQuotaBytes: number;
  globalQuotaBytes: number;
  ttlHours: number;
  downloadTtlSeconds: number;
  /** Lifetime of a one-time browser upload link (#1056 PR2). */
  uploadTtlSeconds: number;
  maxFilesPerUser: number;
  cleanupIntervalMinutes: number;
}

export type BrandingAssetKind = 'logo' | 'favicon';

export interface BrandingAssetMetadata {
  kind: BrandingAssetKind;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  updatedAt: string;
}

export interface BrandingAssetRecord extends BrandingAssetMetadata {
  data: Buffer;
}

export interface PublicBrandingAsset {
  url: string;
  sha256: string;
  mimeType: string;
}

export interface PublicBrandingAssets {
  logo: PublicBrandingAsset | null;
  favicon: PublicBrandingAsset | null;
}

export interface SystemConfig {
  dashboardName?: string;
  toolPolicies?: ToolPolicyRule[];
  network?: {
    allowedCidrs?: string[]; // Admin-managed ranges reachable by non-admin-owned upstreams.
    fakeIpExceptions?: FakeIpException[];
  };
  routing?: {
    events?: import('./mcpEvents.js').McpEventsSettings;
    enableGlobalRoute?: boolean; // Controls whether the /sse endpoint without group is enabled
    globalRouteInstructions?: string; // Optional MCP initialize instructions for unified routes (/mcp, /sse, $smart)
    groupServerNameConflict?: 'deny' | 'prefer-group';
    enableGroupNameRoute?: boolean; // Controls whether group routing by name is allowed
    enableBearerAuth?: boolean; // Controls whether MCP endpoints require bearer authentication
    bearerAuthKey?: string; // Legacy bearer auth key (used for one-time migration)
    bearerAuthHeaderName?: string; // Header name used to receive bearer credentials for MCP/API requests (default: 'Authorization')
    allowAuthorizationPassthrough?: boolean; // Admin opt-in; requires a separate MCPHub auth header.
    jsonBodyLimit?: string; // JSON request body size limit used by Express parser (default: '1mb'), including OpenAPI schema uploads
    skipAuth?: boolean; // Controls whether the dashboard requires login
  };
  install?: {
    skillImportProxy?: string; // direct, server, or an HTTP(S) proxy URL
    gitMarketplaceProxy?: string; // direct, server, or an HTTP(S) proxy URL
    allowUserSkillImport?: boolean; // Allow non-admin users to import Skills (default: false)
    pythonIndexUrl?: string; // Python package repository URL (UV_DEFAULT_INDEX)
    npmRegistry?: string; // NPM registry URL (npm_config_registry)
    baseUrl?: string; // Base URL for group card copy operations
    baseUrlConfigured?: boolean; // Response only: true when baseUrl comes from settings or INSTALL_BASE_URL
  };
  smartRouting?: SmartRoutingConfig;
  toolResultCompression?: ToolResultCompressionConfig;
  normalizeToolNames?: boolean; // Opt-in OpenAI-compatible downstream tool names (default: false)
  nameSeparator?: string; // Separator used between server name and tool/prompt name (default: '-')
  oauth?: OAuthProviderConfig; // OAuth provider configuration for upstream MCP servers
  oauthServer?: OAuthServerConfig; // OAuth authorization server configuration for MCPHub itself
  enableSessionRebuild?: boolean; // Controls whether server session rebuild is enabled
  auth?: {
    allowRegistration?: boolean; // Allow public local account registration (default: false)
    betterAuth?: BetterAuthConfig; // Better Auth integration configuration
    forwardAuth?: ForwardAuthConfig; // Trust identity asserted by an upstream gateway (JWKS-verified JWT)
  };
  discovery?: {
    // Public unauthenticated read-only discovery API for the local market catalog.
    // When enabled, exposes /discovery/servers and /.well-known/mcp-marketplace so
    // external MCP clients (e.g. OpenClaw, Claude Desktop installers) can find and
    // install servers programmatically. Off by default to avoid leaking catalog data.
    enabled?: boolean;
  };
  activityLog?: {
    // Whether to persist the full tool call input/output payload in activity logs.
    // Tool payloads are stored verbatim (no field-level redaction); deployments that
    // treat tool arguments as sensitive can turn this off to store metadata only.
    // Defaults to true.
    storeToolPayload?: boolean;
  };
  audit?: {
    retentionDays?: number;
  };
  fileStaging?: FileStagingSettings;
  adminMcp?: AdminMcpSettings;
}

/**
 * Admin MCP endpoint (`/mcp-admin`, ADR 0007): the management plane over MCP.
 * Off by default; `readOnly` hides every write tool.
 */
export interface AdminMcpSettings {
  enabled?: boolean; // Serve the endpoint (default: false; MCPHUB_ADMIN_MCP overrides)
  readOnly?: boolean; // List and allow read tools only (default: true)
  envOverridden?: boolean; // Response only: MCPHUB_ADMIN_MCP decides `enabled`
  hosted?: boolean; // Response only: hosted mode never serves the endpoint
}

export interface UserConfig {
  routing?: Record<string, any>; // User-specific routing configuration
  [key: string]: any; // Allow additional dynamic properties
}

// OAuth Client for MCPHub's own authorization server
export interface IOAuthClient {
  clientId: string; // OAuth client ID
  clientSecret?: string; // Plaintext OAuth client secret (only on creation/legacy unmigrated records)
  clientSecretHash?: string; // SHA-256 hex digest of clientSecret stored at rest
  name: string; // Human-readable client name
  redirectUris: string[]; // Allowed redirect URIs
  grants: string[]; // Allowed grant types (e.g., ['authorization_code', 'refresh_token'])
  scopes?: string[]; // Allowed scopes for this client
  owner?: string; // Owner of the OAuth client, defaults to 'admin' user
  clientIdIssuedAt?: number; // Unix timestamp (seconds) when the client was registered (RFC 7591 client_id_issued_at)
  metadata?: {
    // RFC 7591 Client Metadata
    application_type?: 'web' | 'native'; // Application type
    response_types?: string[]; // OAuth response types
    token_endpoint_auth_method?: string; // Token endpoint authentication method
    contacts?: string[]; // Array of contact emails
    logo_uri?: string; // URL of the client logo
    client_uri?: string; // URL of the client's homepage
    policy_uri?: string; // URL of the client's policy document
    tos_uri?: string; // URL of the client's terms of service
    jwks_uri?: string; // URL of the client's JSON Web Key Set
    jwks?: object; // Client's JSON Web Key Set
  };
}

export interface OAuthClientApproval {
  id: string;
  username: string;
  sessionVersion: string;
  clientId: string;
  clientFingerprint: string;
  redirectUri: string;
  resource: string;
  scopes: string[];
  approvedAt: string;
  expiresAt: string;
}

/**
 * A WebAuthn credential (passkey) registered to a local dashboard user. Runtime
 * state like OAuth approvals: kept out of declarative settings and exports.
 */
export interface UserPasskey {
  id: string;
  username: string;
  /** Base64URL credential ID reported by the authenticator. */
  credentialId: string;
  /** Base64URL COSE public key. */
  publicKey: string;
  counter: number;
  transports?: string[] | null;
  /** Base64URL WebAuthn user handle, shared by all passkeys of one user. */
  userHandle: string;
  /** RP ID the credential is scoped to. */
  rpId: string;
  /**
   * The owner's session version at registration. Like JWTs and OAuth grants, a
   * passkey stops working when the password changes or the account is recreated.
   */
  sessionVersion: string;
  name: string;
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  createdAt: string;
  lastUsedAt?: string | null;
}

/**
 * TOTP two-factor authentication state for a local dashboard user. Runtime
 * state like passkeys: kept out of declarative settings and exports.
 */
export interface UserTotp {
  username: string;
  /** AES-256-GCM encrypted base32 TOTP secret. */
  secret: string;
  /** SHA-256 hex digests of single-use recovery codes. */
  recoveryCodeHashes: string[];
  /** Highest TOTP time-step already accepted, preventing same-step replay. */
  lastUsedStep?: number | null;
  /** Consecutive failed 2FA verification attempts. */
  failedAttempts: number;
  /** ISO timestamp until which 2FA verification is temporarily locked out. */
  lockedUntil?: string | null;
  /** The owner's session version at enrollment. */
  sessionVersion: string;
  createdAt: string;
  lastUsedAt?: string | null;
}

// OAuth Authorization Code (for MCPHub's authorization server)
export interface IOAuthAuthorizationCode {
  suspendedAt?: string;
  code: string; // Authorization code
  expiresAt: Date; // Expiration time
  redirectUri: string; // Redirect URI used in the authorization request
  scope?: string; // Granted scopes
  clientId: string; // Client ID
  approvalId?: string; // Revocable consent grant associated with this authorization
  resource?: string; // MCP resource URI authorized by this code
  sessionVersion?: string; // Credential version at authorization
  username: string; // User who authorized
  codeChallenge?: string; // PKCE code challenge
  codeChallengeMethod?: string; // PKCE code challenge method
  familyId?: string; // Per-grant family ID carried to issued tokens for replay/reuse revocation
  usedAt?: Date; // Timestamp when the authorization code was consumed
  compromised?: boolean; // Set when replay is detected so in-flight token issuance is aborted
}

// OAuth Token (for MCPHub's authorization server)
export interface IOAuthToken {
  accessToken?: string; // Plaintext access token (only on issuance/legacy unmigrated records)
  accessTokenHash?: string; // SHA-256 hex digest of accessToken stored at rest
  accessTokenExpiresAt: Date; // Access token expiration
  refreshToken?: string; // Plaintext refresh token (only on issuance/legacy unmigrated records)
  refreshTokenHash?: string; // SHA-256 hex digest of refreshToken stored at rest
  rotatedRefreshTokenHash?: string; // SHA-256 hex digest of rotated-out refreshToken (invisible to legacy readers)
  refreshTokenExpiresAt?: Date; // Refresh token expiration
  scope?: string; // Granted scopes
  clientId: string; // Client ID
  resource?: string; // MCP resource URI this token is authorized to access
  approvalId?: string; // Preserved through refresh-token rotation
  sessionVersion?: string; // Credential version at issuance
  username: string; // Username
  familyId?: string; // Grant family ID shared across refresh-token rotations
  rotatedAt?: Date; // Set when this refresh token has been rotated out (kept for reuse detection)
}

// OAuth Server Configuration
export interface OAuthServerConfig {
  alwaysShowApprovalScreen?: boolean; // Default true; false enables remembered consent
  approvalLifetime?: number; // Fixed consent lifetime in seconds (default 1209600)
  enabled?: boolean; // Enable/disable OAuth authorization server
  accessTokenLifetime?: number; // Access token lifetime in seconds (default: 3600)
  refreshTokenLifetime?: number; // Refresh token lifetime in seconds (default: 1209600 = 14 days)
  authorizationCodeLifetime?: number; // Authorization code lifetime in seconds (default: 300 = 5 minutes)
  requireClientSecret?: boolean; // Whether client secret is required (default: false for PKCE support)
  allowedScopes?: string[]; // List of allowed OAuth scopes (default: ['read', 'write'])
  requireState?: boolean; // Whether the state parameter is required during authorization (default: false)
  dynamicRegistration?: {
    enabled?: boolean; // Enable/disable RFC 7591 dynamic client registration
    allowedGrantTypes?: string[]; // Allowed grant types for dynamic registration (default: ['authorization_code', 'refresh_token'])
    requiresAuthentication?: boolean; // Whether initial registration requires authentication (default: false for public registration)
    clientTtl?: number; // Idle-client cleanup TTL in seconds. Dynamically-registered clients with no live token and no in-progress authorization flow older than this are reaped (default: 2592000 = 30 days; 0 disables cleanup)
  };
  clientIdMetadata?: {
    // Client ID Metadata Documents (CIMD, draft-ietf-oauth-client-id-metadata-document):
    // accept HTTPS-URL-shaped client_ids whose metadata is fetched from the URL itself.
    // Opt-in (default false) because it makes the authorize endpoint fetch attacker-chosen URLs.
    enabled?: boolean;
    cacheTtlMs?: number; // Metadata document cache TTL in milliseconds (default: 3600000)
  };
  /**
   * JWT bearer grant (RFC 7523) for enterprise-managed authorization with
   * identity assertion grants (ID-JAG). Read only from the settings file or
   * OAUTH_JWT_BEARER_* environment variables, never from the dashboard API:
   * a trusted issuer can assert any user in its email domains.
   */
  jwtBearer?: JwtBearerConfig;
}

/** One trusted issuer of identity assertions for the JWT bearer grant. */
export interface JwtBearerIssuerConfig {
  /** Exact issuer URL (https), compared including its path. */
  issuer: string;
  /** client_id values that may present this issuer's assertions. */
  allowedClientIds: string[];
  /**
   * Explicit trust rule for linking an assertion to an existing local user on
   * first use. After the first link, the issuer and subject stay bound to it.
   */
  userMapping: {
    by: 'email';
    /** Lowercase email domains this issuer may assert. */
    emailDomains: string[];
    /** Only link users created through single sign-on (default true). */
    requireSsoUser?: boolean;
  };
  /** Any of these `amr` values must be present; empty means no requirement. */
  requiredAmr?: string[];
  /** Maximum age of `auth_time` in seconds; unset means not checked. */
  maxAuthAgeSeconds?: number;
}

export interface JwtBearerConfig {
  enabled?: boolean;
  issuers?: JwtBearerIssuerConfig[];
  /** Resource URLs tokens may be bound to; an entry ending in `/*` allows every route below it. Empty means `<base>/mcp` only. */
  allowedResources?: string[];
  /** Access token lifetime in seconds (default 3600). No refresh token is issued. */
  accessTokenLifetime?: number;
  /** Accepted signature algorithms (default ES256, RS256); asymmetric only. */
  algorithms?: string[];
}

/**
 * Link between an external identity (issuer + subject) and a local user,
 * created on the first JWT bearer exchange. Runtime state like passkeys: kept
 * out of declarative settings and exports.
 */
export interface ExternalIdentityBinding {
  id: string;
  issuer: string;
  /** SHA-256 hex of the assertion subject. */
  subjectHash: string;
  username: string;
  createdAt: string;
  lastUsedAt?: string | null;
}

// Bearer authentication key configuration
export type BearerKeyAccessType = 'all' | 'groups' | 'servers' | 'custom' | 'exclude';
export type BearerKeyKind = 'system' | 'user';

export interface BearerKey {
  id: string; // Unique identifier for the key
  name: string; // Human readable key name
  token?: string; // Raw token: only present in the creation response (or on legacy, not yet hashed keys)
  tokenHash?: string; // SHA-256 hex of the token; what is stored and compared
  tokenPrefix?: string; // First characters of the token, safe to display
  enabled: boolean; // Whether this key is enabled
  kind?: BearerKeyKind; // Defaults to 'system' for keys created before user-level keys existed
  owner?: string; // Required for user-level keys
  accessType: BearerKeyAccessType; // Access scope type
  allowedGroups?: string[]; // Allowed group names or IDs when accessType === 'groups' or 'custom'
  allowedServers?: string[]; // Server IDs for personal keys, names for system keys
  excludedGroups?: string[]; // Excluded group names when accessType === 'exclude' (system keys only)
  excludedServers?: string[]; // Excluded server names when accessType === 'exclude' (system keys only)
  expiresAt?: string | null; // Optional UTC ISO-8601 expiry timestamp (null/undefined means no expiry)
  lastUsedAt?: string | null; // Optional UTC ISO-8601 timestamp of most recent authorized use
}

// Represents the settings for MCP servers
export interface McpSettings {
  users?: IUser[]; // Array of user credentials and permissions
  userGroups?: IUserGroup[]; // First-class flat user groups for resource sharing
  userGroupMemberships?: IUserGroupMembership[]; // User group membership provenance records
  mcpServers: {
    [key: string]: ServerConfig; // Key-value pairs of server names and their configurations
  };
  groups?: IGroup[]; // Array of server groups
  systemConfig?: SystemConfig; // System-wide configuration settings
  userConfigs?: Record<string, UserConfig>; // User-specific configurations
  oauthClients?: IOAuthClient[]; // OAuth clients for MCPHub's authorization server
  oauthTokens?: IOAuthToken[]; // Persisted OAuth tokens (access + refresh) for authorization server
  bearerKeys?: BearerKey[]; // Bearer authentication keys (multi-key configuration)
  prompts?: BuiltinPrompt[]; // Built-in configuration-driven prompt templates
  resources?: BuiltinResource[]; // Built-in configuration-driven static resources
}

// Proxychains4 configuration for STDIO servers (Linux/macOS only)
export interface ProxychainsConfig {
  enabled?: boolean; // Enable/disable proxychains4 proxy routing
  type?: 'socks4' | 'socks5' | 'http'; // Proxy protocol type
  host?: string; // Proxy server hostname or IP address
  port?: number; // Proxy server port
  username?: string; // Proxy authentication username (optional)
  password?: string; // Proxy authentication password (optional)
  configPath?: string; // Path to custom proxychains4 configuration file (optional, overrides above settings)
}

// Visibility level for a server, used by non-admin filtering. See issue #817.
// 'group' is restricted sharing for explicitly selected users. Group membership
// can extend the same scope in a future change.
export type ServerVisibility = 'private' | 'group' | 'public';

/**
 * Per-tool file staging opt-in (#1056). A tool becomes a staging target only
 * when the server is eligible and `enabled` is true. `inputParams` accept a
 * ready `mcpfile://` ref (read-only tool input); `outputParams` accept a
 * reserved ref that the tool writes to. Params are JSON Schema property names
 * or dot paths for nested objects; they must not overlap.
 */
export interface ToolFileStagingConfig {
  enabled: boolean;
  inputParams?: string[];
  outputParams?: string[];
}

/** Staging adapter a server trusts to enforce a per-principal local root. */
export type StagingAdapterId = 'ssh';

/**
 * Server-level staging trust (#1056). `shared` is admin-only and lets a
 * shared/group/public route use staging; `adapter` is required for any staging
 * (owner-only included). An owner may declare the adapter on their own private
 * server; only an admin may enable `shared`.
 */
export interface ServerStagingConfig {
  shared?: boolean;
  adapter?: StagingAdapterId;
}

export interface CredentialSlot {
  target: 'env' | 'headers' | 'args' | 'url';
  allowed?: string[];
  name: string;
  label?: string;
  // Headers only: literal text sent before the bound value unless the value already starts with it.
  prefix?: string;
}

export interface StoredCredentialBinding {
  serverName: string;
  username: string;
  encryptedValues: string;
  updatedAt: string;
}

// Configuration details for an individual server
export interface PendingPersonalOAuthContinuation {
  clientId: string;
  redirectUri: string;
  responseType: string;
  scope?: string;
  state?: string;
  resource: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  username: string;
  sessionVersion: string;
  suspendedAt?: string;
  approvalId?: string;
  approvalContext?: {
    redirectUri: string;
    resource: string;
  };
  browserNonceHash: string;
  expiresAt: number;
}

export type ServerValueKeys = Partial<Record<'env' | 'headers', string[]>>;

export interface ServerConfig {
  /** Set by the hub for stdio configured by a non-admin. */
  requiresStdioOwnerGrant?: boolean;
  id?: string; // Stable policy identity; runtime routing remains name-based.
  credentialTemplate?: CredentialSlot[]; // Metadata only; every slot requires a personal binding.
  staging?: ServerStagingConfig; // Server-level file staging trust (#1056); adapter required, shared is admin-only.
  type?: 'stdio' | 'sse' | 'streamable-http' | 'openapi' | 'graphql' | 'route'; // Type of server
  description?: string; // Optional server note/description for management UI
  tags?: string[];
  repositoryUrl?: string; // Optional link to the server's source repository (#1495)
  documentationUrl?: string; // Optional link to the server's documentation (#1495)
  url?: string; // URL for SSE or streamable HTTP servers
  command?: string; // Command to execute for stdio-based servers
  args?: string[]; // Arguments for the command
  visibleValues?: ServerValueKeys;
  env?: Record<string, string>; // Environment variables
  headers?: Record<string, string>; // HTTP headers for SSE/streamable-http/openapi servers
  passthroughHeaders?: string[]; // Header names to pass through from MCP requests to upstream SSE/streamable-http servers
  enabled?: boolean; // Flag to enable/disable the server
  owner?: string; // Owner of the server, defaults to 'admin' user
  // Per-server visibility for non-admin users.
  //   'private' — only the owner (or admins) can see this server. Default.
  //   'public'  — every authenticated user can see this server.
  //   'group'   — selected users and user-group members can see this server.
  // See issues #817 and #1037.
  visibility?: ServerVisibility;
  sharedWithUserGroups?: string[];
  sharedWithUsers?: string[]; // Local MCPHub usernames allowed when visibility is 'group'.
  proxySkills?: boolean;
  protocolNegotiation?: 'auto' | 'legacy'; // STDIO and Streamable HTTP default to auto except for legacy elicitation relays.
  enableKeepAlive?: boolean; // Enable remote health checks; disconnected remote servers always retry
  keepAliveInterval?: number; // Health check interval in milliseconds (default: 60000ms for SSE servers)
  tools?: Record<
    string,
    {
      enabled: boolean;
      description?: string;
      tags?: string[];
      hiddenParams?: string[];
      fileStaging?: ToolFileStagingConfig;
      disableResultCompression?: boolean;
    }
  >; // Tool-specific configurations: enable/disable state, custom description, tool-level tags, top-level input parameters hidden from models, optional file staging (#1056)
  prompts?: Record<string, { enabled: boolean; description?: string }>; // Prompt-specific configurations with enable/disable state and custom descriptions
  resources?: Record<string, { enabled: boolean; description?: string }>; // Resource-specific configurations with enable/disable state and custom descriptions
  options?: Partial<
    Pick<RequestOptions, 'timeout' | 'resetTimeoutOnProgress' | 'maxTotalTimeout'>
  > & {
    maxBufferSize?: number; // Stdio read buffer limit in bytes; omitted uses the SDK default (10 MiB).
    // Internal persistence carriers for startOnDemand/idleTimeoutMs (see below). The
    // database-backed ServerDao has no dedicated columns for those two fields, so
    // serverConfigPersistence.ts piggybacks them onto this schema-less JSON blob
    // and ServerDaoDbImpl unpacks them back to the top-level fields on read.
    // Application code should read/write config.startOnDemand / config.idleTimeoutMs
    // directly rather than these mirrored keys.
    startOnDemand?: boolean;
    idleTimeoutMs?: number;
  }; // MCP request options configuration
  // Proxychains4 proxy configuration for STDIO servers (Linux/macOS only, Windows not supported)
  proxy?: ProxychainsConfig;
  // OAuth authentication for upstream MCP servers
  oauth?: {
    // Explicit per-server OAuth toggle. Default (omitted or true) allows
    // automatic 401-driven OAuth discovery; set false to disable OAuth and
    // send only configured headers (e.g., x-api-key).
    enabled?: boolean;
    identityMode?: 'shared' | 'personal';
    // Admin-only, default false: permit HTTP token exchange/refresh for this upstream.
    allowInsecureTokenEndpoint?: boolean;
    // Static client configuration (traditional OAuth flow)
    clientId?: string; // OAuth client ID
    // Set by MCPHub itself when `clientId` is its own Client ID Metadata Document
    // URL (SEP-991), never by an operator configuring a client. That URL is derived
    // from the installation Base URL, so it must be re-derived - not presented - as
    // soon as the hub would publish a different one, or none at all.
    clientIdIsMetadataDocument?: boolean;
    clientSecret?: string; // OAuth client secret
    redirectUri?: string; // Preferred redirect URI for authorization requests and registration
    scopes?: string[]; // Required OAuth scopes
    accessToken?: string; // Pre-obtained access token (if available)
    tokenIssuer?: string;
    accessTokenExpiresAt?: number; // Absolute access token expiry in milliseconds
    refreshToken?: string; // Refresh token for renewing access

    // Dynamic client registration (RFC7591)
    // If not explicitly configured, will auto-detect via WWW-Authenticate header on 401 responses
    dynamicRegistration?: {
      enabled?: boolean; // Enable/disable dynamic registration (default: auto-detect on 401)
      issuer?: string; // OAuth issuer URL for discovery (e.g., 'https://auth.example.com')
      registrationEndpoint?: string; // Direct registration endpoint URL (if discovery is not used)
      metadata?: {
        // Client metadata for registration (RFC7591 section 2)
        client_name?: string; // Human-readable client name
        client_uri?: string; // URL of client's home page
        logo_uri?: string; // URL of client's logo
        scope?: string; // Space-separated list of scope values
        redirect_uris?: string[]; // Array of redirect URIs
        grant_types?: string[]; // Array of OAuth 2.0 grant types (e.g., ['authorization_code', 'refresh_token'])
        response_types?: string[]; // Array of OAuth 2.0 response types (e.g., ['code'])
        token_endpoint_auth_method?: string; // Token endpoint authentication method (e.g., 'client_secret_basic', 'none')
        contacts?: string[]; // Array of contact email addresses
        software_id?: string; // Unique identifier for the client software
        software_version?: string; // Version of the client software
        [key: string]: any; // Additional metadata fields
      };
      // Optional: Initial access token for protected registration endpoints
      initialAccessToken?: string;
    };

    // MCP resource parameter (RFC8707) - the canonical URI of the MCP server
    resource?: string; // e.g., 'https://mcp.example.com/mcp'

    // Explicit authorization-server metadata replaces SDK discovery for this upstream.
    authorizationServerMetadata?: NonNullable<OAuthDiscoveryState['authorizationServerMetadata']>;
    authorizationRelay?: { allowedRedirectOrigins: string[] };
    authorizationParams?: Record<string, string>;
    // Authorization endpoint for user authorization (for authorization code flow)
    authorizationEndpoint?: string;
    // Token endpoint for exchanging authorization codes for tokens
    tokenEndpoint?: string;
    // Token revocation endpoint for upstream OAuth providers (RFC 7009)
    revocationEndpoint?: string;
    // Pending OAuth session metadata for PKCE/state recovery between restarts
    pendingAuthorization?: {
      browserNonceHash?: string;
      authorizationUrl?: string;
      issuer?: string;
      issRequired?: boolean;
      state?: string;
      codeVerifier?: string;
      discoveryState?: OAuthDiscoveryState;
      createdAt?: number;
      clientContinuation?: PendingPersonalOAuthContinuation;
    };
  };
  perSessionClient?: boolean; // Dedicated upstream client per legacy session or explicit modern client state
  // On-demand spawning: start the stdio process only when a tool call arrives,
  // and shut it down automatically after a period of inactivity.
  // This reduces persistent memory usage for rarely-used servers.
  // Only effective for stdio-type servers; HTTP/SSE servers are unaffected.
  startOnDemand?: boolean; // When true, skip startup connect and spawn lazily on first tool call
  idleTimeoutMs?: number; // Milliseconds of inactivity before shutting down (default: 300_000 = 5 min)
  // OpenAPI specific configuration
  openapi?: {
    url?: string; // OpenAPI specification URL
    schema?: Record<string, any>; // Complete OpenAPI JSON schema
    version?: string; // OpenAPI version (default: '3.1.0')
    security?: OpenAPISecurityConfig; // Security configuration for API calls
    // Authentication for the specification download. Omission inherits API
    // authentication. Explicit `none` skips credentials and static headers.
    // OAuth2/OpenID Connect require a pre-obtained token for the document.
    specSecurity?: OpenAPISecurityConfig;
    passthroughHeaders?: string[]; // Header names to pass through from tool call requests to upstream OpenAPI endpoints
    cookieSession?: boolean; // Capture/replay cookies per legacy session or explicit modern client state
  };
  // GraphQL specific configuration (#1657). Only predefined query operations
  // are exposed; mutations and subscriptions are rejected.
  graphql?: {
    schema?: string; // Inline GraphQL schema document (SDL)
    schemaPath?: string; // Schema document path, resolved inside `root`
    root?: string; // Directory boundary for `schemaPath` and operation paths
    operations?: GraphQLOperationConfig[]; // Predefined operations exposed as MCP tools
    security?: OpenAPISecurityConfig; // Security configuration for endpoint calls
    passthroughHeaders?: string[]; // Header names to pass through from tool call requests to the endpoint
  };
  // Route-context configuration for selecting among identical MCP servers via X-MCP-Route (#1961)
  route?: ServerRouteConfig;
}

export interface ServerRouteConfig {
  primary: string; // Real server name whose tools/list and serverInfo serve as the reference
  requireIdentical?: boolean; // Strict identity check against primary (defaults to true)
  defaultRoute?: string; // Optional explicit default route synonym when X-MCP-Route is omitted
  members: Record<string, string>; // Map of X-MCP-Route synonym -> real server name
}

export type RouteMemberCheckStatus = 'ok' | 'error' | 'unavailable';

export interface RouteMemberStatus {
  synonym: string;
  serverName: string;
  isPrimary: boolean;
  status: RouteMemberCheckStatus;
  reason?: string;
  checkedAt: string;
}

export interface RouteValidationStatus {
  status: 'ok' | 'error';
  primary: string;
  primarySynonym?: string;
  requireIdentical: boolean;
  defaultRoute?: string;
  reason?: string;
  checkedAt: string;
  members: RouteMemberStatus[];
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
    value?: string; // The API key value (may be empty until the user supplies it)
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

// Runtime-only upstream capability projections for the dashboard. Never
// persisted or round-tripped into a ServerConfig.
export interface UpstreamCapabilitySummary {
  skills?: boolean;
  events?: boolean;
  tasks?: boolean;
  apps?: boolean;
}

export interface UpstreamSkillSummary {
  uri: string;
  name: string;
  description?: string;
}

export interface UpstreamEventSummary {
  name: string;
  description?: string;
  delivery: string[];
}

// What is known about upstream OAuth authorization, kept apart from the
// transport's connection status (#1801). `unknown` covers every inconclusive
// case (no probe run, network timeout, bare 403 policy denial) and must never
// be rendered as a re-auth prompt.
export type UpstreamAuthorizationState = 'authorized' | 'unauthorized' | 'unknown';

// Information about a server's status and tools
export interface ServerInfo {
  capabilityCache?: CapabilityCacheStatus;
  name: string; // Unique name of the server
  protocolVersion?: string; // Negotiated MCP protocol version for the current connection
  requestScoped?: boolean; // Upstream connections exist only during authorized requests
  // Principal whose per-user runtime this is (#1056); set only on personal
  // runtimes, never persisted, and used to give staged stdio children the
  // matching per-principal cwd on reconnect.
  principalUsername?: string;
  serverInfoName?: string; // Upstream serverInfo.name reported during MCP initialization
  version?: string; // Upstream server version reported during MCP initialization
  awaitingValues?: boolean; // Imported without values it needs; not connected until edited or restarted
  routeStatus?: RouteValidationStatus; // Live member validation state for type='route' servers (#1961)
  // Resolved package version for stdio servers launched via npx/uvx (see #1166).
  // Read from the runner's install cache (npm _npx / uv tool environments),
  // distinct from `version` which is what the server reports about itself.
  packageVersion?: string;
  // Newest version the configured registry offers for this npx/uvx package
  // (see #1166). Only present once the registry has been queried.
  latestVersion?: string;
  // True when the registry has a newer version than the installed one.
  updateAvailable?: boolean;
  instructions?: string; // Upstream server instructions reported during MCP initialization
  owner?: string; // Owner of the server, defaults to 'admin' user
  visibility?: ServerVisibility; // Carried over from ServerConfig so dataService.filterData can apply #817 visibility rules at runtime.
  sharedWithUserGroups?: string[];
  sharedWithUsers?: string[]; // Carried over for restricted user-sharing authorization.
  status: 'connected' | 'connecting' | 'disconnected' | 'oauth_required'; // Current connection status
  error: string | null; // Error message if any
  tools: Tool[]; // List of tools available on the server
  prompts: Prompt[]; // List of prompts available on the server
  resources: Resource[]; // List of resources available on the server
  resourceTemplates?: UpstreamResourceTemplate[]; // Last listed resource templates; undefined until a listing succeeds
  resourceTemplateCount?: number; // Dashboard projection after discovery permissions and resource settings
  supportsResourceSubscribe?: boolean; // Runtime-only cached upstream resources.subscribe capability
  capabilitySummary?: UpstreamCapabilitySummary; // Runtime-only upstream extension capabilities declared at connect
  upstreamSkills?: UpstreamSkillSummary[]; // Last listed upstream skill catalog; display only
  upstreamEvents?: UpstreamEventSummary[]; // Last listed upstream event catalog; display only
  client?: Client; // Client instance for communication (MCP clients)
  transport?: SSEClientTransport | StdioClientTransport | StreamableHTTPClientTransport; // Transport mechanism used
  openApiClient?: any; // OpenAPI client instance for openapi type servers
  graphqlClient?: any; // GraphQL client instance for graphql type servers (#1657)
  options?: RequestOptions; // Options for requests
  createTime: number; // Timestamp of when the server was created
  enabled?: boolean; // Flag to indicate if the server is enabled
  recovery?: { attempts: number; lastAttemptAt?: number; nextAttemptAt?: number };
  keepAliveIntervalId?: NodeJS.Timeout; // Timer ID for keep-alive ping interval
  config?: ServerConfig; // Reference to the original server configuration for OpenAPI passthrough headers
  // On-demand spawning runtime state
  spawningPromise?: Promise<void>; // Singleton promise: concurrent callers await this instead of double-spawning
  /**
   * Bumped on every reconnect. A cold start captures the value it began with
   * and refuses to publish its client/status once the entry has moved on, so a
   * superseded spawn cannot resurrect the pre-reconnect runtime (#1056).
   */
  runtimeGeneration?: number;
  /**
   * The in-flight connect for this entry, if any. `reconnectServer` returns
   * before the handshake finishes, so a caller that must know whether the
   * child actually came up awaits this instead of reading `status` once.
   */
  connectingPromise?: Promise<void>;
  activeToolCalls?: number; // Calls holding the on-demand runtime awake, including cold starts
  idleTimeoutId?: NodeJS.Timeout; // Timer ID for idle-shutdown (cleared/reset on each tool call)
  lastUsedAt?: number; // Timestamp of last tool call (ms since epoch)
  oauth?: {
    identityMode?: 'shared' | 'personal';
    // OAuth authorization state
    issuer?: string;
    issRequired?: boolean;
    authorizationUrl?: string; // OAuth authorization URL for user to visit
    state?: string; // OAuth state parameter for CSRF protection
    connected?: boolean; // True when stored upstream OAuth tokens exist
    clientIdConfigured?: boolean; // True when a static oauth.clientId is set (dynamic registration is suppressed).
    // What is known about upstream authorization, kept apart from the transport's
    // connection status (#1801). `authorized` means a protected call succeeded with
    // the stored credentials; `unauthorized` means a protected call was rejected with
    // 401; `unknown` covers every inconclusive case and must never be rendered as a
    // re-auth prompt.
    authorizationState?: UpstreamAuthorizationState;
    // When set, a preconfigured client's redirect-URI allow-list may not include this hub's callback,
    // causing the upstream authorize endpoint to reject with "invalid redirect_uri". Surfaced so the UI
    // can hint the user to remove clientId and let MCPHub self-register (DCR).
  };
}

// Details about a tool available on the server
export interface Tool {
  name: string; // Name of the tool
  title?: string; // Human-readable title
  description: string; // Brief description of the tool
  defaultDescription?: string; // Upstream tool description before any MCPHub override is applied
  hasDescriptionOverride?: boolean; // Whether MCPHub is currently overriding the upstream description
  tags?: string[]; // Tool-own tags (dashboard/API projection and embedding preparation; never sent on MCP tools/list)
  hiddenParams?: string[]; // Configured top-level input parameters hidden from models (dashboard/API projection)
  disableResultCompression?: boolean; // Dashboard/API projection
  fileStaging?: ToolFileStagingConfig; // Configured staging direction for this tool (#1056)
  inputSchema: Record<string, unknown>; // Input schema for the tool
  outputSchema?: Record<string, unknown>; // Optional schema for structured output
  annotations?: Record<string, unknown>; // Standard MCP tool annotations
  execution?: Record<string, unknown>; // Standard MCP execution metadata
  icons?: Array<Record<string, unknown>>; // Standard MCP icons
  _meta?: Record<string, unknown>; // Extension metadata, including MCP Apps metadata
  enabled?: boolean; // Whether the tool is enabled (optional, defaults to true)
}

export interface Prompt {
  name: string; // Name of the prompt
  title?: string; // Title of the prompt
  description?: string; // Brief description of the prompt
  arguments?: PromptArgument[]; // Input schema for the prompt
}

export interface PromptArgument {
  name: string; // Name of the argument
  title?: string; // Title of the argument
  description?: string; // Brief description of the argument
  required?: boolean; // Whether the argument is required
}

// Resource template listed by a connected MCP server
export type { UpstreamResourceTemplate };

// Resource exposed by a connected MCP server
export interface Resource {
  uri: string; // Unique URI of the resource (e.g., 'file:///path' or custom scheme)
  name?: string; // Human-readable name
  title?: string; // Human-readable title
  description?: string; // Brief description of the resource
  mimeType?: string; // MIME type of the resource content
  size?: number; // Resource size in bytes
  annotations?: Record<string, unknown>; // Standard MCP resource annotations
  icons?: Array<Record<string, unknown>>; // Standard MCP icons
  _meta?: Record<string, unknown>; // Extension metadata, including MCP Apps metadata
}

// Built-in prompt defined via configuration
export interface BuiltinPrompt {
  /** null or omitted publishes globally; an empty list publishes nowhere. */
  groupIds?: string[] | null;
  id: string; // Unique identifier (UUID)
  name: string; // Prompt name used in MCP protocol
  title?: string; // Human-readable title
  description?: string; // Brief description
  template: string; // Template body with {{parameter}} placeholders
  arguments?: PromptArgument[]; // Argument definitions matching placeholders
  enabled?: boolean; // Whether this prompt is active (default: true)
}

// Built-in resource defined via configuration
export interface BuiltinResource {
  /** null or omitted publishes globally; an empty list publishes nowhere. */
  groupIds?: string[] | null;
  id: string; // Unique identifier (UUID)
  uri: string; // Resource URI (e.g., 'resource://docs/guide')
  name?: string; // Human-readable name
  description?: string; // Brief description
  mimeType?: string; // MIME type (default: 'text/plain')
  content: string; // Static content of the resource
  enabled?: boolean; // Whether this resource is active (default: true)
}

// Standardized API response structure
export interface ApiResponse<T = unknown> {
  success: boolean; // Indicates if the operation was successful
  message?: string; // Optional message providing additional details
  data?: T; // Optional data payload
}

// Request payload for adding a new server
export interface AddServerRequest {
  name: string; // Name of the server to add
  config: ServerConfig; // Configuration details for the server
}

// Request payload for batch creating servers
export interface BatchCreateServersRequest {
  servers: AddServerRequest[]; // Array of servers to create
}

// Result for a single server in batch operation
export interface BatchServerResult {
  name: string; // Server name
  success: boolean; // Whether the operation succeeded
  message?: string; // Error message if failed
}

// Response for batch create servers operation
export interface BatchCreateServersResponse {
  success: boolean; // Overall operation success (true if at least one server succeeded)
  successCount: number; // Number of servers successfully created
  failureCount: number; // Number of servers that failed
  results: BatchServerResult[]; // Detailed results for each server
}

// Request payload for adding a new group
export interface AddGroupRequest {
  visibility?: IGroup['visibility'];
  sharedWithUserGroups?: string[];
  sharedWithUsers?: string[];
  name: string; // Name of the group to add
  description?: string; // Optional description of the group
  instructions?: string; // Optional MCP initialize instructions for the group's routes
  skillsDelivery?: SkillsDeliveryMode; // How Skills are delivered on this group's routes
  servers?: string[] | IGroupServerConfig[]; // Array of server names or server configurations
}

// Request payload for batch creating groups
export interface BatchCreateGroupsRequest {
  groups: AddGroupRequest[]; // Array of groups to create
}

// Result for a single group in batch operation
export interface BatchGroupResult {
  name: string; // Group name
  success: boolean; // Whether the operation succeeded
  message?: string; // Error message if failed
}

// Response for batch create groups operation
export interface BatchCreateGroupsResponse {
  success: boolean; // Overall operation success (true if at least one group succeeded)
  successCount: number; // Number of groups successfully created
  failureCount: number; // Number of groups that failed
  results: BatchGroupResult[]; // Detailed results for each group
}

// Activity status types
export type ActivityStatus = 'success' | 'error';

// Activity interface for tracking tool calls
export interface IActivity {
  policy?: ToolPolicyAudit;
  id?: string; // Unique identifier (auto-generated for DB)
  timestamp: Date; // When the tool was called
  server: string; // Server name that handled the call
  tool: string; // Tool name that was called
  duration: number; // Duration in milliseconds
  status: ActivityStatus; // Call status
  input?: string; // JSON stringified input arguments
  output?: string; // JSON stringified output result
  group?: string; // Group name if called via group route
  username?: string; // Username associated with the request
  keyId?: string; // Bearer key ID if authenticated with bearer token
  keyName?: string; // Bearer key name for display purposes
  sourceIp?: string; // Source IP address of the caller
  errorMessage?: string; // Error message if status is 'error'
}

// Activity statistics interface
export interface IActivityStats {
  totalCalls: number;
  successCount: number;
  errorCount: number;
  avgDuration: number; // Average duration in milliseconds
}

// Activity search/filter parameters
export interface IActivityFilter {
  server?: string;
  tool?: string;
  status?: ActivityStatus;
  group?: string;
  username?: string;
  keyId?: string;
  keyName?: string;
  startDate?: Date;
  endDate?: Date;
}

// Configuration template for team sharing
export interface ConfigTemplate {
  version: string; // Template format version
  name: string; // Template name
  description?: string; // Template description
  createdAt: string; // ISO date string
  servers: Record<string, TemplateServerConfig>; // Server definitions with secrets stripped
  groups: TemplateGroup[]; // Group definitions
  requiredEnvVars: string[]; // List of environment variable placeholders that need user values
}

// Server config within a template - secrets replaced with placeholders
export interface TemplateServerConfig extends Omit<ServerConfig, 'owner' | 'oauth'> {
  env?: Record<string, string>; // Values are either literal or ${PLACEHOLDER}
  headers?: Record<string, string>;
  oauth?: Omit<NonNullable<ServerConfig['oauth']>, 'pendingAuthorization'>;
}

// Group within a template
export interface TemplateGroup {
  name: string;
  description?: string;
  instructions?: string;
  skillsDelivery?: SkillsDeliveryMode;
  servers: IGroupServerConfig[];
}

// Options for exporting a template
export interface TemplateExportOptions {
  name: string; // Template name
  description?: string; // Template description
  groupIds?: string[]; // Specific group IDs to export (empty = all)
  includeDisabledServers?: boolean; // Include disabled servers (default: false)
  requestingUser?: IUser; // Caller identity; non-admins only export what they can see
}

// Result of importing a template
export interface TemplateImportResult {
  success: boolean;
  serversCreated: number;
  serversSkipped: number; // Already exist
  groupsCreated: number;
  groupsSkipped: number; // Already exist
  requiredEnvVars: string[]; // Env vars that need to be supplied
  details: TemplateImportDetail[];
}

// Detail for a single import item
export interface TemplateImportDetail {
  type: 'server' | 'group';
  name: string;
  action: 'created' | 'skipped' | 'failed';
  message?: string;
  missingEnvVars?: string[]; // Values a created server still needs before it can connect
}

// ─── Context Footprint (token cost) feature ───────────────────────────────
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

/**
 * The effective security requirement a parsed OpenAPI spec declares (#1077).
 *
 * Resolved per OpenAPI 3.x: an operation-level `security` overrides the
 * root-level one for that operation; `security: []` explicitly disables auth.
 * A requirement is an OR-list of named schemes from
 * `components.securitySchemes`; the first alternative MCPHub can represent is
 * returned as `prefill` with structural fields only — a spec can never supply
 * the secret itself, so value / credentials / token are left empty for the
 * user to fill in on the import form.
 */
export interface OpenAPIDeclaredSecurity {
  /** True when the spec declares a resolvable security requirement. */
  declared: boolean;
  /** True when the declared scheme maps onto MCPHub's security model. */
  supported: boolean;
  /** Prefill-able security config (structure only, never secrets). */
  prefill?: OpenAPISecurityConfig;
  /** Human-readable description of the resolved scheme (e.g. "HTTP bearer (JWT)"). */
  summary: string;
  /** Number of OR-alternatives in the resolved requirement (1 = single scheme). */
  alternatives: number;
  /** True when a secret the spec cannot supply is required to call tools. */
  requiresCredentials: boolean;
  /** Why the declared scheme cannot be represented by MCPHub. */
  unsupportedReason?: string;
  /** True when the effective apiKey scheme uses `in: 'cookie'` (cookieSession hint). */
  cookieHint?: boolean;
}

/**
 * Pre-save OpenAPI import preview (#1082): what the generated tool list would
 * look like if this spec were imported, before anything is persisted.
 */
export interface OpenApiToolStats {
  /** Number of tools extractTools() would generate for the spec. */
  toolCount: number;
  /**
   * Byte length of the JSON array of generated tool definitions — a proxy for
   * the tools/list payload size clients receive.
   */
  definitionsBytes: number;
  /** cl100k token estimate across all generated tool definitions. */
  estimatedTokens: number;
  /** Effective security requirement the spec declares, for form prefill (#1077). */
  declaredSecurity?: OpenAPIDeclaredSecurity;
}

/**
 * Pre-save GraphQL import preview (#1657): what the configured schema and
 * operations would generate, before anything is persisted.
 */
export interface GraphQLToolStats {
  /** Number of tools the configured operations would generate. */
  toolCount: number;
  /** Byte length of the JSON array of generated tool definitions. */
  definitionsBytes: number;
  /** cl100k token estimate across all generated tool definitions. */
  estimatedTokens: number;
  /** Non-fatal findings, such as custom scalars with no JSON Schema representation. */
  warnings: string[];
}

/** One-shot updates to currently discovered tools; patterns are not persisted. */
export interface BatchToggleToolsRequest {
  enabled: boolean;
  tools: string[];
}

export interface BatchToggleToolsResponse {
  matchedTools: string[];
  enabled: boolean;
}

export type AuditActorVia =
  | 'jwt'
  | 'bearer'
  | 'forward-auth'
  | 'sso'
  | 'skip-auth'
  | 'password'
  | 'oauth';

export type AuditTargetType =
  | 'server'
  | 'group'
  | 'bearer_key'
  | 'user'
  | 'user_group'
  | 'system_config'
  | 'template'
  | 'skill';

export type AuditOutcome = 'success' | 'failure';

export interface IAuditEvent {
  id: string;
  occurredAt: Date;
  actorUsername: string;
  actorVia: AuditActorVia;
  actorKeyId?: string | null;
  action: string;
  targetType: AuditTargetType;
  targetId: string;
  outcome: AuditOutcome;
  changedFields?: string[] | null;
  detail?: Record<string, string | number | boolean | string[]> | null;
  ip?: string | null;
  requestId?: string | null;
}

export interface IAuditEventFilter {
  actor?: string;
  actionPrefix?: string;
  targetType?: AuditTargetType;
  targetId?: string;
  startDate?: Date;
  endDate?: Date;
}

export interface IAuditCursor {
  occurredAt: Date;
  id: string;
}

export interface IAuditPage {
  data: IAuditEvent[];
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
}
