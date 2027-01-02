import { readServerValueKeys, SERVER_VALUE_FIELDS } from './serverValueVisibility.js';
import { oauthServerMetadataSchema, validateAuthorizationRelay } from './oauthServerMetadata.js';
import { validateAuthorizationParams } from './oauthAuthorizationParams.js';
import { resolveUpstreamProtocolMode } from './mcpProtocol.js';
import { validateCredentialTemplate } from './credentialTemplate.js';
import { validateMaxBufferSize } from './stdioOptions.js';
import { ServerConfigValidationError } from './serverConfigValidation.js';
import {
  assertStagingConfigConsistent,
  normalizeServerStaging,
  normalizeToolFileStaging,
} from './fileStagingConfig.js';
// The hub's virtual staging tools own this namespace; an upstream tool with the
// same name would be silently shadowed at list time and the staging tool
// disabled (#1056, R12).
import { STAGING_TOOL_PREFIX } from '../services/fileStaging/tools.js';
import { ServerConfig, GraphQLOperationConfig } from '../types/index.js';
import { logger } from './logger.js';

const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 60000;

const positiveKeepAliveInterval = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_KEEP_ALIVE_INTERVAL_MS;

const trimToUndefined = (value?: string): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const normalizeRecord = (value?: Record<string, string>): Record<string, string> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const entries = Object.entries(value)
    .map(([key, recordValue]) => [key.trim(), recordValue] as const)
    .filter(([key]) => key.length > 0);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};

const normalizeStringArray = (value?: string[]): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const normalized = value.map((item) => item.trim()).filter((item) => item.length > 0);
  return normalized.length > 0 ? normalized : undefined;
};

// Optional metadata links (#1495). Only absolute http(s) URLs are accepted so
// the dashboard never renders a link that cannot open; anything else fails
// loudly instead of being silently dropped like a free-form note.
export const METADATA_URL_MAX_LENGTH = 2048;

// `new URL("https:docs.example.com")` parses without a base, but the stored
// string is not what the browser resolves: used as an href on an HTTPS page it
// becomes "https://hub.example/docs.example.com". Demand the "//" so the value
// we keep means the same thing wherever it is read back.
const ABSOLUTE_METADATA_URL = /^https?:\/\//i;

const normalizeMetadataUrl = (field: string, value: unknown): string | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new ServerConfigValidationError(`${field} must be a string URL`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.length > METADATA_URL_MAX_LENGTH) {
    throw new ServerConfigValidationError(
      `${field} must be at most ${METADATA_URL_MAX_LENGTH} characters`,
    );
  }
  if (!ABSOLUTE_METADATA_URL.test(trimmed)) {
    throw new ServerConfigValidationError(`${field} must be an absolute http(s) URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ServerConfigValidationError(`${field} must be an absolute http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ServerConfigValidationError(`${field} must be an absolute http(s) URL`);
  }
  if (!parsed.hostname) {
    throw new ServerConfigValidationError(`${field} must be an absolute http(s) URL`);
  }
  return trimmed;
};

const warnedStoredMetadataUrls = new Set<string>();

// Hand-edited settings are dropped per field instead of failing the whole read:
// one bad URL must not make every server unreadable. The warning is deduplicated
// per server and value so a repeatedly-read bad file logs once.
export const readStoredMetadataUrl = (
  serverName: string,
  field: string,
  value: unknown,
): string | undefined => {
  try {
    return normalizeMetadataUrl(field, value);
  } catch (error) {
    const warningKey = `${serverName}\u0000${field}\u0000${JSON.stringify(value)}`;
    if (!warnedStoredMetadataUrls.has(warningKey)) {
      warnedStoredMetadataUrls.add(warningKey);
      logger.warn(
        `Ignoring invalid ${field} for server "${serverName}": ${
          error instanceof Error ? error.message : 'invalid value'
        }`,
      );
    }
    return undefined;
  }
};

export const SERVER_TAG_MAX_LENGTH = 64;

export const normalizeTagText = (tag: string): string => tag.trim().replace(/\s+/g, ' ');

/**
 * Normalize and deduplicate a tag list case-insensitively while preserving the
 * first-seen display casing. Non-array inputs and non-string/empty entries are
 * safely ignored for read/filter paths; strict persistence validation remains
 * in `normalizeServerTags`.
 */
export const normalizeTagList = (value: unknown): string[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') {
      continue;
    }
    const tag = normalizeTagText(raw);
    if (!tag) {
      continue;
    }
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tags.push(tag);
    }
  }
  return tags;
};

export const normalizeServerTags = (value: unknown): string[] | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((tag) => typeof tag === 'string')) {
    throw new ServerConfigValidationError('tags must be an array of strings');
  }

  for (const raw of value) {
    if (normalizeTagText(raw).length > SERVER_TAG_MAX_LENGTH) {
      throw new ServerConfigValidationError(
        `tags must be at most ${SERVER_TAG_MAX_LENGTH} characters`,
      );
    }
  }
  const tags = normalizeTagList(value);
  return tags.length > 0 ? tags : undefined;
};

const warnedStoredTags = new Set<string>();

export const readStoredServerTags = (serverName: string, value: unknown): string[] | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }

  const entries: unknown[] = Array.isArray(value) ? value : [];
  const valid = entries.filter(
    (tag): tag is string =>
      typeof tag === 'string' && normalizeTagText(tag).length <= SERVER_TAG_MAX_LENGTH,
  );
  if (!Array.isArray(value) || valid.length !== entries.length) {
    const warningKey = `${serverName}\u0000${JSON.stringify(value)}`;
    if (!warnedStoredTags.has(warningKey)) {
      warnedStoredTags.add(warningKey);
      logger.warn(
        `Ignoring invalid tags for server "${serverName}": tags must be an array of strings of at most ${SERVER_TAG_MAX_LENGTH} characters`,
      );
    }
  }
  return normalizeServerTags(valid);
};

const warnedStoredToolTags = new Set<string>();

export const readStoredToolTags = (
  serverName: string,
  toolName: string,
  value: unknown,
): string[] | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }

  const entries: unknown[] = Array.isArray(value) ? value : [];
  const valid = entries.filter(
    (tag): tag is string =>
      typeof tag === 'string' && normalizeTagText(tag).length <= SERVER_TAG_MAX_LENGTH,
  );
  if (!Array.isArray(value) || valid.length !== entries.length) {
    const warningKey = `${serverName}\u0000${toolName}\u0000${JSON.stringify(value)}`;
    if (!warnedStoredToolTags.has(warningKey)) {
      warnedStoredToolTags.add(warningKey);
      logger.warn(
        `Ignoring invalid tags for tool "${toolName}" on server "${serverName}": tags must be an array of strings of at most ${SERVER_TAG_MAX_LENGTH} characters`,
      );
    }
  }
  return normalizeServerTags(valid);
};

export const readStoredToolsTags = (
  serverName: string,
  tools: ServerConfig['tools'] | null | undefined,
): ServerConfig['tools'] | undefined => {
  if (!tools || typeof tools !== 'object' || Array.isArray(tools)) {
    return tools ?? undefined;
  }

  let changed = false;
  const sanitizedEntries: Array<[string, ToolConfig]> = [];
  for (const [toolName, toolConfig] of Object.entries(tools)) {
    if (
      !toolConfig ||
      typeof toolConfig !== 'object' ||
      Array.isArray(toolConfig) ||
      toolConfig.tags === undefined
    ) {
      sanitizedEntries.push([toolName, toolConfig]);
      continue;
    }

    const sanitizedTags = readStoredToolTags(serverName, toolName, toolConfig.tags);
    changed = true;
    const { tags: _ignored, ...rest } = toolConfig;
    sanitizedEntries.push([
      toolName,
      sanitizedTags !== undefined ? { ...rest, tags: sanitizedTags } : (rest as ToolConfig),
    ]);
  }

  return changed ? Object.fromEntries(sanitizedEntries) : tools;
};

const normalizeSharedUsers = (value?: string[]): string[] | undefined => {
  const normalized = normalizeStringArray(value);
  return normalized ? Array.from(new Set(normalized)) : undefined;
};

// Unlike normalizeStringArray, this preserves an explicitly empty array instead of collapsing
// it to `undefined`. For oauth.scopes, `[]` is a meaningful, distinct value from "not
// configured" (it says the upstream server uses no OAuth scopes at all) and downstream OAuth
// registration/authorization logic relies on being able to tell the two apart (see #1227) —
// collapsing `[]` to `undefined` here silently discarded that signal on every save.
const normalizeOAuthScopes = (value?: string[]): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.map((item) => item.trim()).filter((item) => item.length > 0);
};

/**
 * Unpacks the startOnDemand/idleTimeoutMs values mirrored into the `options`
 * blob by normalizeOptions() (see below) back to top-level fields, stripping
 * the mirrored keys out of the returned `options` so they don't leak into
 * plain MCP RequestOptions or resurface as file/API noise. Shared by both
 * ServerDaoDbImpl (unpacks on every DB read) and ServerDaoImpl (unpacks on
 * every JSON-file read), so both storage backends behave identically instead
 * of only stripping the mirrored keys in database mode.
 */
export const unpackStartOnDemandOptions = (
  options: ServerConfig['options'] | undefined,
): {
  options: ServerConfig['options'] | undefined;
  startOnDemand: boolean | undefined;
  idleTimeoutMs: number | undefined;
} => {
  if (!options) {
    return { options: undefined, startOnDemand: undefined, idleTimeoutMs: undefined };
  }

  const {
    startOnDemand: rawStartOnDemand,
    idleTimeoutMs: rawIdleTimeoutMs,
    ...rest
  } = options as Record<string, unknown>;

  return {
    options: Object.keys(rest).length > 0 ? (rest as ServerConfig['options']) : undefined,
    startOnDemand: rawStartOnDemand === true ? true : undefined,
    idleTimeoutMs: typeof rawIdleTimeoutMs === 'number' ? rawIdleTimeoutMs : undefined,
  };
};

/**
 * Merges startOnDemand/idleTimeoutMs into an `options` blob for storage,
 * without touching/re-validating any other keys already present in
 * `options` (unlike normalizeOptions() below, which only forwards a fixed
 * whitelist). Used by ServerDaoDbImpl itself as a persistence-layer safety
 * net: normalizeServerConfigForPersistence() is the primary place that does
 * this, but direct DAO callers may bypass it, so the DAO mirrors the fields
 * unconditionally to guarantee they're never silently dropped in database
 * mode regardless of how the DAO was invoked.
 */
export const mirrorStartOnDemandIntoOptions = (
  options: ServerConfig['options'] | undefined,
  startOnDemand: boolean | undefined,
  idleTimeoutMs: number | undefined,
): ServerConfig['options'] | undefined => {
  const merged: Record<string, unknown> = { ...(options as Record<string, unknown> | undefined) };
  delete merged.startOnDemand;
  delete merged.idleTimeoutMs;

  if (startOnDemand === true) {
    merged.startOnDemand = true;
  }

  if (typeof idleTimeoutMs === 'number' && !Number.isNaN(idleTimeoutMs) && idleTimeoutMs > 0) {
    merged.idleTimeoutMs = idleTimeoutMs;
  }

  return Object.keys(merged).length > 0 ? (merged as ServerConfig['options']) : undefined;
};

const normalizeOptions = (
  options?: ServerConfig['options'],
  startOnDemand?: boolean,
  idleTimeoutMs?: number,
): ServerConfig['options'] | undefined => {
  const normalized: NonNullable<ServerConfig['options']> = {};

  if (options) {
    const maxBufferSize = validateMaxBufferSize(options.maxBufferSize);
    if (maxBufferSize !== undefined) normalized.maxBufferSize = maxBufferSize;
    if (typeof options.timeout === 'number' && !Number.isNaN(options.timeout)) {
      normalized.timeout = options.timeout;
    }

    if (typeof options.resetTimeoutOnProgress === 'boolean') {
      normalized.resetTimeoutOnProgress = options.resetTimeoutOnProgress;
    }

    if (typeof options.maxTotalTimeout === 'number' && !Number.isNaN(options.maxTotalTimeout)) {
      normalized.maxTotalTimeout = options.maxTotalTimeout;
    }
  }

  // startOnDemand/idleTimeoutMs (#1012) are exposed as top-level ServerConfig
  // fields everywhere else in the codebase (mcpService.ts reads
  // config.startOnDemand / config.idleTimeoutMs directly), but the database-backed
  // ServerDaoDbImpl has no dedicated columns for them and previously dropped both
  // fields silently on every save when running with DB_URL configured (the default
  // production deployment mode) - see ServerDaoDbImpl create()/update(), which only
  // ever whitelisted the fixed set of known Server entity columns. Piggybacking
  // them onto the existing schema-less `options` JSON blob column persists them
  // without requiring a database migration. ServerDaoDbImpl.mapToServerConfig()
  // unpacks them back out to top-level fields on read.
  if (startOnDemand === true) {
    normalized.startOnDemand = true;
  }

  if (typeof idleTimeoutMs === 'number' && !Number.isNaN(idleTimeoutMs) && idleTimeoutMs > 0) {
    normalized.idleTimeoutMs = idleTimeoutMs;
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

export const normalizeOAuth = (
  oauth?: ServerConfig['oauth'],
): ServerConfig['oauth'] | undefined => {
  if (!oauth) {
    return undefined;
  }

  const normalized: NonNullable<ServerConfig['oauth']> = {};
  const authorizationParams = validateAuthorizationParams(oauth.authorizationParams);
  if (authorizationParams) normalized.authorizationParams = authorizationParams;

  if (oauth.enabled !== undefined) {
    if (typeof oauth.enabled !== 'boolean') {
      throw new ServerConfigValidationError('oauth.enabled must be a boolean');
    }
    if (oauth.enabled === false) {
      normalized.enabled = false;
    }
  }

  if (oauth.identityMode !== undefined) {
    if (!['shared', 'personal'].includes(oauth.identityMode))
      throw new ServerConfigValidationError('Invalid OAuth identity mode');
    normalized.identityMode = oauth.identityMode;
  }

  if (oauth.allowInsecureTokenEndpoint !== undefined) {
    if (typeof oauth.allowInsecureTokenEndpoint !== 'boolean') {
      throw new ServerConfigValidationError('oauth.allowInsecureTokenEndpoint must be a boolean');
    }
    normalized.allowInsecureTokenEndpoint = oauth.allowInsecureTokenEndpoint;
  }

  if (oauth.authorizationServerMetadata !== undefined) {
    const result = oauthServerMetadataSchema.safeParse(oauth.authorizationServerMetadata);
    if (!result.success) {
      throw new ServerConfigValidationError(
        `Invalid oauth.authorizationServerMetadata: ${result.error.message}`,
      );
    }
    normalized.authorizationServerMetadata = result.data;
  }

  if (oauth.authorizationRelay !== undefined) {
    try {
      validateAuthorizationRelay(oauth);
    } catch {
      throw new ServerConfigValidationError(
        'Invalid oauth.authorizationRelay: requires personal OAuth, explicit server metadata and HTTPS redirect origins',
      );
    }
    normalized.authorizationRelay = structuredClone(oauth.authorizationRelay);
  }

  const clientId = trimToUndefined(oauth.clientId);
  const clientSecret = trimToUndefined(oauth.clientSecret);
  const accessToken = trimToUndefined(oauth.accessToken);
  const refreshToken = trimToUndefined(oauth.refreshToken);
  const authorizationEndpoint = trimToUndefined(oauth.authorizationEndpoint);
  const tokenEndpoint = trimToUndefined(oauth.tokenEndpoint);
  const resource = trimToUndefined(oauth.resource);
  const redirectUri = trimToUndefined(oauth.redirectUri);
  const revocationEndpoint = trimToUndefined(oauth.revocationEndpoint);
  const scopes = normalizeOAuthScopes(oauth.scopes);

  if (clientId) normalized.clientId = clientId;
  // clientIdIsMetadataDocument is deliberately absent from this whitelist: it is
  // runtime state MCPHub writes about its own client, never a declaration, so an
  // incoming payload may not assert it. A full-config write over an existing
  // server carries it from the stored side instead - see
  // applyStoredMetadataDocumentMarker below.
  if (clientSecret) normalized.clientSecret = clientSecret;
  if (scopes !== undefined) normalized.scopes = scopes;
  if (accessToken) normalized.accessToken = accessToken;
  if (
    accessToken &&
    typeof oauth.accessTokenExpiresAt === 'number' &&
    Number.isFinite(oauth.accessTokenExpiresAt)
  )
    normalized.accessTokenExpiresAt = oauth.accessTokenExpiresAt;
  if (refreshToken) normalized.refreshToken = refreshToken;
  if (authorizationEndpoint) normalized.authorizationEndpoint = authorizationEndpoint;
  if (tokenEndpoint) normalized.tokenEndpoint = tokenEndpoint;
  if (resource) normalized.resource = resource;
  // redirectUri and revocationEndpoint were missing from this whitelist, so any save
  // (dashboard edit, Duplicate, API write) silently stripped them. Both are consumed
  // downstream: redirectUri feeds oauthRedirectUri.ts's preferred redirect URI for
  // dynamic client registration and authorization URLs, and revocationEndpoint drives
  // upstreamOAuthDisconnectService.ts's token revocation on disconnect. Keep them (the
  // frontend side of this same PR mirrors them back for fidelity).
  if (redirectUri) normalized.redirectUri = redirectUri;
  if (revocationEndpoint) normalized.revocationEndpoint = revocationEndpoint;

  if (oauth.dynamicRegistration) {
    normalized.dynamicRegistration = oauth.dynamicRegistration;
  }

  if (oauth.pendingAuthorization) {
    normalized.pendingAuthorization = oauth.pendingAuthorization;
  }

  // Match dashboard saves and empty OAuth configs so legacy default labels do
  // not appear to change the connection or discard bindings during a rename.
  if (normalized.identityMode === 'shared' && Object.keys(normalized).length === 1) {
    return undefined;
  }
  if (normalized.enabled === false && normalized.identityMode === 'shared') {
    delete normalized.identityMode;
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

const normalizeOpenApi = (
  openapi?: ServerConfig['openapi'],
): ServerConfig['openapi'] | undefined => {
  if (!openapi) {
    return undefined;
  }

  const normalized: NonNullable<ServerConfig['openapi']> = {};

  const url = trimToUndefined(openapi.url);
  const passthroughHeaders = normalizeStringArray(openapi.passthroughHeaders);

  if (url) {
    normalized.url = url;
  }

  if (openapi.schema) {
    normalized.schema = openapi.schema;
  }

  if (trimToUndefined(openapi.version)) {
    normalized.version = trimToUndefined(openapi.version);
  }

  if (openapi.security) {
    normalized.security = openapi.security;
  }

  if (openapi.specSecurity) {
    normalized.specSecurity = openapi.specSecurity;
  }

  if (passthroughHeaders) {
    normalized.passthroughHeaders = passthroughHeaders;
  }

  if (openapi.cookieSession === true) {
    normalized.cookieSession = true;
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

const normalizeGraphQl = (
  graphql?: ServerConfig['graphql'],
): ServerConfig['graphql'] | undefined => {
  if (!graphql) {
    return undefined;
  }

  const normalized: NonNullable<ServerConfig['graphql']> = {};

  const schema = trimToUndefined(graphql.schema);
  const schemaPath = trimToUndefined(graphql.schemaPath);
  const root = trimToUndefined(graphql.root);
  const passthroughHeaders = normalizeStringArray(graphql.passthroughHeaders);

  if (schema) {
    normalized.schema = schema;
  }

  if (schemaPath) {
    normalized.schemaPath = schemaPath;
  }

  if (root) {
    normalized.root = root;
  }

  if (graphql.security) {
    normalized.security = graphql.security;
  }

  if (passthroughHeaders) {
    normalized.passthroughHeaders = passthroughHeaders;
  }

  // An entry that names neither a document nor a path is not an operation; it is
  // dropped here so the client reports "exactly one of" against what was stored
  // rather than against an empty placeholder.
  const operations = Array.isArray(graphql.operations)
    ? graphql.operations
        .map((operation) => {
          const entry: GraphQLOperationConfig = {};
          const document = trimToUndefined(operation?.document);
          const operationPath = trimToUndefined(operation?.path);
          const description = trimToUndefined(operation?.description);
          if (document) {
            entry.document = document;
          }
          if (operationPath) {
            entry.path = operationPath;
          }
          if (description) {
            entry.description = description;
          }
          return entry;
        })
        .filter((entry) => Object.keys(entry).length > 0)
    : undefined;

  if (operations?.length) {
    normalized.operations = operations;
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

const normalizeRoute = (route?: ServerConfig['route']): ServerConfig['route'] | undefined => {
  if (!route || typeof route !== 'object') {
    return undefined;
  }

  const primary = trimToUndefined(route.primary);
  const defaultRoute = trimToUndefined(route.defaultRoute);
  const members: Record<string, string> = {};
  if (route.members && typeof route.members === 'object' && !Array.isArray(route.members)) {
    for (const [rawKey, rawServer] of Object.entries(route.members)) {
      const key = trimToUndefined(rawKey);
      const serverName = trimToUndefined(rawServer);
      if (key && serverName) {
        members[key] = serverName;
      }
    }
  }

  if (!primary && Object.keys(members).length === 0 && !defaultRoute) {
    return undefined;
  }

  return {
    primary: primary ?? '',
    requireIdentical: route.requireIdentical !== false,
    ...(defaultRoute ? { defaultRoute } : {}),
    members,
  };
};

const inferServerType = (config: ServerConfig): NonNullable<ServerConfig['type']> | undefined => {
  if (config.type) {
    return config.type;
  }

  if (config.route?.primary || (config.route?.members && Object.keys(config.route.members).length > 0)) {
    return 'route';
  }

  if (config.openapi?.url || config.openapi?.schema) {
    return 'openapi';
  }

  if (config.graphql?.schema || config.graphql?.schemaPath || config.graphql?.operations?.length) {
    return 'graphql';
  }

  if (config.url) {
    return 'sse';
  }

  if (config.command || (Array.isArray(config.args) && config.args.length > 0)) {
    return 'stdio';
  }

  return undefined;
};

type ToolConfig = NonNullable<ServerConfig['tools']>[string];

/**
 * Normalize one tool config entry. Throws a ServerConfigValidationError when the entry
 * is malformed, when its key claims the hub's reserved staging namespace
 * (#1056, R12), or when its staging params collide with hidden params.
 *
 * Exported so the per-tool staging PATCH applies exactly the same rules as a
 * whole-config save.
 */
export const normalizeToolConfig = (key: string, tool: unknown): ToolConfig => {
  // A tool named like a built-in staging tool would be shadowed at list time,
  // and the staging tool would be disabled: reject the collision instead of
  // silently losing either tool.
  if (key.startsWith(STAGING_TOOL_PREFIX)) {
    throw new ServerConfigValidationError(
      `tool name \`${key}\` is reserved by the hub's built-in staging tools`,
    );
  }
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) {
    throw new ServerConfigValidationError(`tools.${key} must be an object`);
  }
  const entry = tool as ToolConfig;
  if (
    entry.disableResultCompression !== undefined &&
    typeof entry.disableResultCompression !== 'boolean'
  ) {
    throw new ServerConfigValidationError(`tools.${key}.disableResultCompression must be a boolean`);
  }
  const tags = normalizeServerTags(entry.tags);
  const fileStaging = normalizeToolFileStaging(entry.fileStaging, key);
  if (fileStaging?.enabled) {
    const declared = [...(fileStaging.inputParams ?? []), ...(fileStaging.outputParams ?? [])];
    const hidden = entry.hiddenParams ?? [];
    const clash = declared.find((param) => hidden.includes(param));
    if (clash) {
      throw new ServerConfigValidationError(
        `tools.${key}: file staging parameter "${clash}" cannot also be hidden`,
      );
    }
  }
  const { tags: _rawTags, ...rest } = entry;
  const normalized: ToolConfig = { ...rest };
  if (tags !== undefined) {
    normalized.tags = tags;
  }
  if (fileStaging) {
    normalized.fileStaging = fileStaging;
  }
  return normalized;
};

/**
 * Normalize per-tool config, validating the optional `fileStaging` object
 * (#1056) and preserving every other tool field verbatim. Returns undefined
 * when there is nothing to store so an explicit `tools: undefined` is dropped
 * rather than persisted as null.
 */
const normalizeToolsConfig = (
  tools: ServerConfig['tools'],
): ServerConfig['tools'] | undefined => {
  // A nullable simple-json column surfaces as null in DB mode; treat it as absent.
  if (tools === undefined || tools === null) return undefined;
  if (typeof tools !== 'object' || Array.isArray(tools)) {
    throw new ServerConfigValidationError('tools must be an object');
  }
  const normalized: NonNullable<ServerConfig['tools']> = {};
  for (const [key, tool] of Object.entries(tools)) {
    normalized[key] = normalizeToolConfig(key, tool);
  }
  return normalized;
};

/**
 * Carry `oauth.clientIdIsMetadataDocument` from the stored server config onto a
 * full-config write, for as long as it still describes the same client ID.
 *
 * The marker says that `oauth.clientId` is the Client ID Metadata Document URL
 * MCPHub published for itself, which the provider re-derives instead of
 * presenting once the installation stops serving that document. Operator-facing
 * payloads do not carry it - the dashboard rebuilds `oauth` from its own
 * whitelist - and a write replaces the stored `oauth` wholesale, so without this
 * any edit of the server would leave the hub's own document URL behind as what
 * looks like a statically configured client: never re-derived, and flagged to the
 * user as a `clientId` to remove.
 *
 * The stored side is the only source. An incoming marker is always discarded
 * first, so changing `clientId` - or asserting the marker for a client the hub
 * did not publish - cannot inherit it.
 */
export const applyStoredMetadataDocumentMarker = (
  config: ServerConfig,
  stored?: ServerConfig,
): ServerConfig => {
  if (!config.oauth) {
    return config;
  }

  // The form does not own issuer metadata. Only the same stored grant on the
  // same resource and client may retain its issuer across a dashboard edit.
  delete config.oauth.tokenIssuer;
  const previous = stored?.oauth;
  if (
    previous?.tokenIssuer &&
    (previous.accessToken || previous.refreshToken) &&
    config.oauth.accessToken === previous.accessToken &&
    config.oauth.refreshToken === previous.refreshToken &&
    config.oauth.clientId === previous.clientId &&
    config.oauth.resource === previous.resource &&
    config.oauth.identityMode !== 'personal' &&
    previous.identityMode !== 'personal' &&
    config.url === stored?.url &&
    config.type === (stored?.type ?? 'sse')
  ) {
    config.oauth.tokenIssuer = previous.tokenIssuer;
  }

  delete config.oauth.clientIdIsMetadataDocument;

  const storedClientId = stored?.oauth?.clientId;
  if (
    stored?.oauth?.clientIdIsMetadataDocument === true &&
    storedClientId !== undefined &&
    config.oauth.clientId === storedClientId
  ) {
    config.oauth.clientIdIsMetadataDocument = true;
  }

  return config;
};

export const normalizeServerConfigForPersistence = (config: ServerConfig): ServerConfig => {
  const normalizedType = inferServerType(config);
  resolveUpstreamProtocolMode({ ...config, type: normalizedType });
  const description = trimToUndefined(config.description);
  const tags = normalizeServerTags(config.tags);
  const repositoryUrl = normalizeMetadataUrl('repositoryUrl', config.repositoryUrl);
  const documentationUrl = normalizeMetadataUrl('documentationUrl', config.documentationUrl);
  const owner = trimToUndefined(config.owner) ?? config.owner;
  const url = trimToUndefined(config.url);
  const command = trimToUndefined(config.command);
  const args = Array.isArray(config.args) && config.args.length > 0 ? config.args : undefined;
  const env = normalizeRecord(config.env);
  const headers = normalizeRecord(config.headers);
  const passthroughHeaders = normalizeStringArray(config.passthroughHeaders);
  const options = normalizeOptions(
    config.options,
    config.startOnDemand === true,
    config.idleTimeoutMs,
  );
  const oauth = normalizeOAuth(config.oauth);
  if (
    oauth?.authorizationParams &&
    normalizedType !== 'sse' &&
    normalizedType !== 'streamable-http' &&
    !(normalizedType === 'openapi' && oauth.identityMode === 'personal')
  ) {
    throw new ServerConfigValidationError(
      'oauth.authorizationParams requires HTTP MCP or personal OpenAPI OAuth',
    );
  }
  if (
    oauth?.identityMode === 'personal' &&
    (!['sse', 'streamable-http', 'openapi'].includes(normalizedType || '') ||
      oauth.accessToken ||
      oauth.refreshToken ||
      oauth.pendingAuthorization ||
      config.credentialTemplate?.length)
  ) {
    throw new ServerConfigValidationError(
      'Personal OAuth requires an HTTP MCP or OpenAPI server without shared tokens, pending authorization or credential slots',
    );
  }
  const openapi = normalizeOpenApi(config.openapi);
  const graphql = normalizeGraphQl(config.graphql);
  const route = normalizeRoute(config.route);
  if (normalizedType === 'openapi' && oauth?.identityMode === 'personal') {
    if (
      !oauth.clientId ||
      (!oauth.authorizationServerMetadata && !(oauth.authorizationEndpoint && oauth.tokenEndpoint))
    ) {
      throw new ServerConfigValidationError(
        'OpenAPI personal OAuth requires a client ID and authorization and token endpoints',
      );
    }
    if (openapi?.security && openapi.security.type !== 'none')
      throw new ServerConfigValidationError(
        'OpenAPI personal OAuth requires no shared API security',
      );
  }
  const tools = normalizeToolsConfig(config.tools);
  const staging = normalizeServerStaging(config.staging);

  if (config.allowGroupGrants !== undefined && typeof config.allowGroupGrants !== 'boolean') {
    throw new ServerConfigValidationError('allowGroupGrants must be a boolean');
  }

  // Default visibility to 'private' so file-defined and freshly-created servers behave
  // identically to the pre-#817 implicit admin-only behaviour. Operators opt servers in
  // to 'public' or restricted 'group' sharing from the dashboard.
  if (
    config.sharedWithUserGroups != null &&
    (!Array.isArray(config.sharedWithUserGroups) ||
      !config.sharedWithUserGroups.every(
        (name: unknown) => typeof name === 'string' && name.trim().length > 0,
      ))
  ) {
    throw new ServerConfigValidationError(
      'sharedWithUserGroups must be an array of non-empty strings',
    );
  }
  const visibility = config.visibility ?? 'private';
  const sharedWithUsers =
    visibility === 'group' ? normalizeSharedUsers(config.sharedWithUsers) : undefined;

  const normalized: ServerConfig = {
    ...config,
    ...(tools !== undefined ? { tools } : {}),
    ...(staging !== undefined ? { staging } : {}),
    type: normalizedType,
    proxySkills:
      normalizedType === 'streamable-http' && typeof config.proxySkills === 'boolean'
        ? config.proxySkills
        : undefined,
    protocolNegotiation: config.protocolNegotiation ?? undefined,
    credentialTemplate: validateCredentialTemplate({ ...config, type: normalizedType }),
    description,
    tags,
    repositoryUrl,
    documentationUrl,
    owner,
    visibility,
    sharedWithUsers,
    sharedWithUserGroups:
      visibility === 'group' ? normalizeSharedUsers(config.sharedWithUserGroups) : undefined,
    // Keep an explicit boolean so turning the opt-in off overwrites a stored true.
    allowGroupGrants: config.allowGroupGrants === true,
    options,
    perSessionClient: config.perSessionClient === true ? true : undefined,
    // The dashboard sends `startOnDemand: undefined` when the toggle is off, which
    // JSON.stringify strips from the PUT body. Without an explicit key here the
    // DAO update's shallow merge ({...existing, ...updates}) treats the field as
    // "unchanged", so a previously-enabled on-demand server could never be turned
    // off - the toggle would still read enabled after save. Emit an explicit key
    // (matching perSessionClient above) so the old `true` is overwritten. See #1032.
    startOnDemand: config.startOnDemand === true ? true : undefined,
    // Keep the top-level value consistent with what actually gets mirrored into
    // `options` above: an invalid/non-positive idleTimeoutMs is dropped instead
    // of surviving as a meaningless top-level 0/NaN value that only JSON-mode
    // storage would otherwise preserve verbatim.
    idleTimeoutMs:
      typeof config.idleTimeoutMs === 'number' &&
      !Number.isNaN(config.idleTimeoutMs) &&
      config.idleTimeoutMs > 0
        ? config.idleTimeoutMs
        : undefined,
  };

  // Runtime-only fields surfaced on the API response (npx/uvx package version
  // and update hint, #1166) must never be persisted into the config blob, even
  // if a client round-trips the fetched config verbatim.
  const responseFields = normalized as ServerConfig & {
    hiddenValues?: unknown;
    retainValues?: unknown;
    removeValues?: unknown;
    expectedVisibleValues?: unknown;
  };
  delete responseFields.hiddenValues;
  delete responseFields.retainValues;
  delete responseFields.removeValues;
  delete responseFields.expectedVisibleValues;
  const visibleValues = readServerValueKeys(config.visibleValues ?? undefined);
  for (const field of SERVER_VALUE_FIELDS) {
    const keys = visibleValues[field]?.filter((key) =>
      Object.prototype.hasOwnProperty.call((field === 'env' ? env : headers) ?? {}, key),
    );
    if (keys?.length) visibleValues[field] = keys;
    else delete visibleValues[field];
  }
  if (config.visibleValues !== undefined) normalized.visibleValues = visibleValues;
  delete (normalized as unknown as Record<string, unknown>).packageVersion;
  delete (normalized as unknown as Record<string, unknown>).latestVersion;
  delete (normalized as unknown as Record<string, unknown>).updateAvailable;
  // A DB simple-json NULL and an explicit `undefined` both mean "absent"; keep
  // the key out of the object so a DAO update cannot null the column.
  if (tools === undefined) delete (normalized as unknown as Record<string, unknown>).tools;
  if (staging === undefined) delete (normalized as unknown as Record<string, unknown>).staging;

  // An explicit `tools: undefined` / `staging: undefined` must normalize to an
  // absent key: the DAO updates only properties the caller owns, and writing
  // null would erase stored config instead of preserving it.
  if (normalized.tools === undefined) delete normalized.tools;
  if (normalized.staging === undefined) delete normalized.staging;
  assertStagingConfigConsistent(normalized);

  if (normalizedType === 'openapi') {
    normalized.url = undefined;
    normalized.command = undefined;
    normalized.args = undefined;
    normalized.env = undefined;
    normalized.headers = headers;
    normalized.passthroughHeaders = undefined;
    normalized.oauth =
      oauth?.enabled !== false && oauth?.identityMode === 'personal' ? oauth : undefined;
    normalized.enableKeepAlive = undefined;
    normalized.keepAliveInterval = undefined;
    normalized.openapi = openapi;
    normalized.route = undefined;
    return normalized;
  }

  if (normalizedType === 'graphql') {
    normalized.url = url;
    normalized.command = undefined;
    normalized.args = undefined;
    normalized.env = undefined;
    normalized.headers = headers;
    normalized.passthroughHeaders = undefined;
    normalized.oauth = undefined;
    normalized.enableKeepAlive = undefined;
    normalized.keepAliveInterval = undefined;
    normalized.openapi = undefined;
    normalized.graphql = graphql;
    normalized.route = undefined;
    return normalized;
  }

  if (normalizedType === 'route') {
    if (!route?.primary) {
      throw new ServerConfigValidationError('Route server requires route.primary');
    }
    const memberEntries = Object.entries(route.members);
    if (memberEntries.length === 0) {
      throw new ServerConfigValidationError('Route server requires at least one member in route.members');
    }
    // The key is sent in the X-MCP-Route header, so it has to survive as a header value.
    const invalidKey = memberEntries.find(([key]) => !/^[\x20-\x7e]+$/.test(key))?.[0];
    if (invalidKey !== undefined) {
      throw new ServerConfigValidationError(
        `Route key '${invalidKey}' must use printable ASCII characters only`,
      );
    }
    const memberServerNames = new Set(memberEntries.map(([, serverName]) => serverName));
    if (!memberServerNames.has(route.primary)) {
      throw new ServerConfigValidationError(
        `Route primary server '${route.primary}' must be listed in route.members`,
      );
    }
    if (route.defaultRoute && !Object.prototype.hasOwnProperty.call(route.members, route.defaultRoute)) {
      throw new ServerConfigValidationError(
        `Route defaultRoute '${route.defaultRoute}' must match a key in route.members`,
      );
    }
    normalized.url = undefined;
    normalized.command = undefined;
    normalized.args = undefined;
    normalized.env = undefined;
    normalized.headers = undefined;
    normalized.passthroughHeaders = undefined;
    normalized.oauth = undefined;
    normalized.enableKeepAlive = undefined;
    normalized.keepAliveInterval = undefined;
    normalized.openapi = undefined;
    normalized.graphql = undefined;
    normalized.route = route;
    return normalized;
  }

  if (normalizedType === 'sse' || normalizedType === 'streamable-http') {
    const keepAliveEnabled = config.enableKeepAlive === true;

    normalized.url = url;
    normalized.command = undefined;
    normalized.args = undefined;
    normalized.env = env;
    normalized.headers = headers;
    normalized.passthroughHeaders = passthroughHeaders;
    normalized.oauth = oauth;
    normalized.enableKeepAlive = keepAliveEnabled;
    normalized.keepAliveInterval = keepAliveEnabled
      ? positiveKeepAliveInterval(config.keepAliveInterval)
      : undefined;
    normalized.openapi = undefined;
    normalized.route = undefined;
    return normalized;
  }

  normalized.url = undefined;
  normalized.command = command;
  normalized.args = args;
  normalized.env = env;
  normalized.headers = undefined;
  normalized.passthroughHeaders = undefined;
  normalized.oauth = undefined;
  normalized.enableKeepAlive = undefined;
  normalized.keepAliveInterval = undefined;
  normalized.openapi = undefined;
  normalized.graphql = undefined;
  normalized.route = undefined;

  return normalized;
};
