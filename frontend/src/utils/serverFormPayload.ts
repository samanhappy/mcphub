import type { EnvVar, ServerConfig, ServerFormData, ServerValueKeys } from '../types';
import { normalizeTags } from './serverTags';

type ServerType = NonNullable<ServerConfig['type']>;

interface BuildServerPayloadInput {
  formData: ServerFormData;
  serverType: ServerType;
  envVars: EnvVar[];
  headerVars: EnvVar[];
  originalKeys?: ServerValueKeys;
}

const buildKeyValueRecord = (vars: EnvVar[]): Record<string, string> => {
  return Object.fromEntries(
    vars.filter(({ key, retain, missing }) => key.trim() && !retain && !missing)
      .map(({ key, value }) => [key.trim(), value]),
  );
};

const parseCommaSeparatedList = (value?: string): string[] => {
  if (!value) {
    return [];
  }

  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
};

const normalizeSharedUsers = (usernames?: string[]): string[] => {
  return Array.from(
    new Set(
      (usernames || [])
        .map((username) => username.trim())
        .filter((username) => username.length > 0),
    ),
  );
};

const buildOptions = (options?: ServerFormData['options']) => {
  const nextOptions: NonNullable<ServerFormData['options']> = {};

  // Always echo the timeout, even when it equals the 60000 default: dropping it
  // makes the payload differ from a stored explicit `timeout: 60000` and trips
  // the backend's "connection changed" fast-path check on unrelated edits. The
  // backend comparison normalizes the default timeout, so an explicit 60000 and
  // an absent one compare as equal.
  if (typeof options?.timeout === 'number' && !Number.isNaN(options.timeout)) {
    nextOptions.timeout = options.timeout;
  }

  if (typeof options?.resetTimeoutOnProgress === 'boolean') {
    nextOptions.resetTimeoutOnProgress = options.resetTimeoutOnProgress;
  }

  if (options?.maxTotalTimeout) {
    nextOptions.maxTotalTimeout = options.maxTotalTimeout;
  }

  if (options?.maxBufferSize !== undefined) {
    if (!Number.isSafeInteger(options.maxBufferSize) || options.maxBufferSize <= 0) {
      throw new Error('options.maxBufferSize must be a positive safe integer in bytes');
    }
    nextOptions.maxBufferSize = options.maxBufferSize;
  }

  return nextOptions;
};

const buildOAuthConfig = (
  oauth?: ServerFormData['oauth'],
  allowDisable = true,
): Partial<NonNullable<ServerConfig['oauth']>> => {
  if (!oauth) {
    return {};
  }

  if (allowDisable && oauth.enabled === false) {
    return { enabled: false };
  }

  const nextOAuth: Partial<NonNullable<ServerConfig['oauth']>> = {};
  if (oauth.identityMode) nextOAuth.identityMode = oauth.identityMode;
  if (oauth.allowInsecureTokenEndpoint !== undefined) {
    nextOAuth.allowInsecureTokenEndpoint = oauth.allowInsecureTokenEndpoint;
  }
  const clientId = oauth.clientId?.trim();
  const clientSecret = oauth.clientSecret?.trim();
  const scopes = oauth.scopes?.trim();
  const accessToken = oauth.accessToken?.trim();
  const refreshToken = oauth.refreshToken?.trim();
  const authorizationEndpoint = oauth.authorizationEndpoint?.trim();
  const tokenEndpoint = oauth.tokenEndpoint?.trim();
  const resource = oauth.resource?.trim();

  if (clientId) nextOAuth.clientId = clientId;
  if (clientSecret) nextOAuth.clientSecret = clientSecret;
  if (scopes) {
    const parsedScopes = scopes
      .split(/[\s,]+/)
      .map((scope) => scope.trim())
      .filter((scope) => scope.length > 0);

    if (parsedScopes.length > 0) {
      nextOAuth.scopes = parsedScopes;
    }
  }
  if (accessToken && oauth.identityMode !== 'personal') {
    nextOAuth.accessToken = accessToken;
    if (oauth.accessTokenExpiresAt !== undefined)
      nextOAuth.accessTokenExpiresAt = oauth.accessTokenExpiresAt;
  }
  if (refreshToken && oauth.identityMode !== 'personal') nextOAuth.refreshToken = refreshToken;
  if (authorizationEndpoint) nextOAuth.authorizationEndpoint = authorizationEndpoint;
  if (tokenEndpoint) nextOAuth.tokenEndpoint = tokenEndpoint;
  if (resource) nextOAuth.resource = resource;
  if (oauth.authorizationParams && Object.keys(oauth.authorizationParams).length > 0)
    nextOAuth.authorizationParams = oauth.authorizationParams;

  // Faithful pass-through of the non-editable OAuth sub-fields: the
  // `dynamicRegistration` sub-object (RFC7591) plus `revocationEndpoint`
  // (RFC 7009) and `redirectUri`. They are never rendered in the form, only
  // round-tripped, and the backend `normalizeOAuth`
  // (src/utils/serverConfigPersistence.ts) whitelist preserves them (#1193),
  // so a faithful re-emission survives persistence. The three fields are
  // declared once on `ServerFormData['oauth']` (frontend/src/types/index.ts),
  // so they can be read directly here; a key is only emitted when the form
  // actually carries it.
  if (oauth.authorizationRelay) nextOAuth.authorizationRelay = oauth.authorizationRelay;
  if (oauth.authorizationServerMetadata) {
    nextOAuth.authorizationServerMetadata = oauth.authorizationServerMetadata;
  }
  if (oauth.dynamicRegistration) {
    nextOAuth.dynamicRegistration = oauth.dynamicRegistration;
  }
  if (oauth.revocationEndpoint) {
    nextOAuth.revocationEndpoint = oauth.revocationEndpoint;
  }
  if (oauth.redirectUri) {
    nextOAuth.redirectUri = oauth.redirectUri;
  }

  // The default shared identity label alone does not configure OAuth. Keep
  // the empty object so editing can still explicitly clear previous settings.
  if (nextOAuth.identityMode === 'shared' && Object.keys(nextOAuth).length === 1) {
    delete nextOAuth.identityMode;
  }

  return nextOAuth;
};

const buildOpenApiConfig = (formData: ServerFormData): NonNullable<ServerConfig['openapi']> => {
  const openapi: NonNullable<ServerConfig['openapi']> = {
    version: formData.openapi?.version || '3.1.0',
    passthroughHeaders: parseCommaSeparatedList(formData.openapi?.passthroughHeaders),
    cookieSession: formData.openapi?.cookieSession === true ? true : undefined,
  };
  const oauth2TokenUrl = formData.openapi?.oauth2TokenUrl?.trim();
  const oauth2ClientId = formData.openapi?.oauth2ClientId?.trim();
  const oauth2ClientSecret = formData.openapi?.oauth2ClientSecret?.trim();
  const oauth2Token = formData.openapi?.oauth2Token?.trim();

  if (formData.openapi?.inputMode === 'url') {
    openapi.url = formData.openapi?.url || '';
  } else if (formData.openapi?.inputMode === 'schema' && formData.openapi?.schema) {
    try {
      openapi.schema = JSON.parse(formData.openapi.schema);
    } catch {
      throw new Error('Invalid JSON schema format');
    }
  }

  if (
    formData.oauth?.identityMode !== 'personal' &&
    formData.openapi?.securityType &&
    formData.openapi.securityType !== 'none'
  ) {
    openapi.security = {
      type: formData.openapi.securityType,
      ...(formData.openapi.securityType === 'apiKey' && {
        apiKey: {
          name: formData.openapi.apiKeyName || '',
          in: formData.openapi.apiKeyIn || 'header',
          value: formData.openapi.apiKeyValue || '',
        },
      }),
      ...(formData.openapi.securityType === 'http' && {
        http: {
          scheme: formData.openapi.httpScheme || 'bearer',
          credentials: formData.openapi.httpCredentials || '',
        },
      }),
      ...(formData.openapi.securityType === 'oauth2' && {
        oauth2: {
          ...(oauth2TokenUrl && {
            tokenUrl: oauth2TokenUrl,
          }),
          ...(oauth2ClientId && {
            clientId: oauth2ClientId,
          }),
          ...(oauth2ClientSecret && {
            clientSecret: oauth2ClientSecret,
          }),
          ...(oauth2Token && {
            token: oauth2Token,
            ...(typeof formData.openapi.oauth2ExpiresAt === 'number' && {
              expiresAt: formData.openapi.oauth2ExpiresAt,
            }),
          }),
        },
      }),
      ...(formData.openapi.securityType === 'openIdConnect' && {
        openIdConnect: {
          url: formData.openapi.openIdConnectUrl || '',
          token: formData.openapi.openIdConnectToken || '',
        },
      }),
    };
  }

  // Omitted spec security inherits API credentials. Explicit `none` downloads anonymously.
  const specSecurityType = formData.openapi?.specSecurityType;
  if (specSecurityType) {
    openapi.specSecurity = {
      type: specSecurityType,
      ...(specSecurityType === 'apiKey' && {
        apiKey: {
          name: formData.openapi?.specApiKeyName || '',
          in: formData.openapi?.specApiKeyIn || 'header',
          value: formData.openapi?.specApiKeyValue || '',
        },
      }),
      ...(specSecurityType === 'http' && {
        http: {
          scheme: formData.openapi?.specHttpScheme || 'basic',
          credentials: formData.openapi?.specHttpCredentials || '',
        },
      }),
      ...(specSecurityType === 'oauth2' && {
        oauth2: {
          token: formData.openapi?.specOauth2Token || '',
        },
      }),
    };
  }

  return openapi;
};

const buildGraphQLConfig = (formData: ServerFormData): NonNullable<ServerConfig['graphql']> => {
  const graphql: NonNullable<ServerConfig['graphql']> = {
    passthroughHeaders: parseCommaSeparatedList(formData.graphql?.passthroughHeaders),
  };

  if (formData.graphql?.schemaInputMode === 'path') {
    graphql.schemaPath = formData.graphql.schemaPath?.trim() || '';
  } else {
    graphql.schema = formData.graphql?.schema || '';
  }

  // The root bounds every file-backed source, so an operation that reads from a
  // file needs it even when the schema itself is inline.
  const root = formData.graphql?.root?.trim();
  if (root) {
    graphql.root = root;
  }

  const operations = (formData.graphql?.operations ?? []).map((operation) => ({
    ...(operation.inputMode === 'path'
      ? { path: operation.path?.trim() || undefined }
      : { document: operation.document?.trim() || undefined }),
    description: operation.description?.trim() || undefined,
  }));
  if (operations.length > 0) {
    graphql.operations = operations;
  }

  const securityType = formData.graphql?.securityType;
  if (securityType && securityType !== 'none') {
    const oauth2TokenUrl = formData.graphql?.oauth2TokenUrl?.trim();
    const oauth2ClientId = formData.graphql?.oauth2ClientId?.trim();
    const oauth2ClientSecret = formData.graphql?.oauth2ClientSecret?.trim();
    const oauth2Token = formData.graphql?.oauth2Token?.trim();

    graphql.security = {
      type: securityType,
      ...(securityType === 'apiKey' && {
        apiKey: {
          name: formData.graphql?.apiKeyName || '',
          in: formData.graphql?.apiKeyIn || 'header',
          value: formData.graphql?.apiKeyValue || '',
        },
      }),
      ...(securityType === 'http' && {
        http: {
          scheme: formData.graphql?.httpScheme || 'bearer',
          credentials: formData.graphql?.httpCredentials || '',
        },
      }),
      ...(securityType === 'oauth2' && {
        oauth2: {
          ...(oauth2TokenUrl && { tokenUrl: oauth2TokenUrl }),
          ...(oauth2ClientId && { clientId: oauth2ClientId }),
          ...(oauth2ClientSecret && { clientSecret: oauth2ClientSecret }),
          ...(oauth2Token && {
            token: oauth2Token,
            ...(typeof formData.graphql?.oauth2ExpiresAt === 'number' && {
              expiresAt: formData.graphql.oauth2ExpiresAt,
            }),
          }),
        },
      }),
      ...(securityType === 'openIdConnect' && {
        openIdConnect: {
          url: formData.graphql?.openIdConnectUrl || '',
          token: formData.graphql?.openIdConnectToken || '',
        },
      }),
    };
  }

  return graphql;
};

const buildRouteConfig = (formData: ServerFormData): NonNullable<ServerConfig['route']> => {
  const members: Record<string, string> = {};
  for (const entry of formData.route?.members ?? []) {
    const synonym = entry.synonym.trim();
    const serverName = entry.serverName.trim();
    if (synonym && serverName) {
      members[synonym] = serverName;
    }
  }
  const defaultRoute = formData.route?.defaultRoute?.trim();
  return {
    primary: formData.route?.primary?.trim() || '',
    requireIdentical: formData.route?.requireIdentical !== false,
    ...(defaultRoute ? { defaultRoute } : {}),
    members,
  };
};

export const buildServerPayload = ({
  formData,
  serverType,
  envVars,
  headerVars,
  originalKeys,
}: BuildServerPayloadInput) => {
  const env = buildKeyValueRecord(envVars);
  const headers = buildKeyValueRecord(headerVars);
  const options = buildOptions(formData.options);
  const description = formData.description?.trim() || '';

  const config: Partial<ServerConfig> = {
    type: serverType,
    description,
    tags: normalizeTags(formData.tags),
    // Optional metadata links (#1495). The backend validates the URL shape, so an
    // empty field is sent as undefined to clear a previously stored link.
    repositoryUrl: formData.repositoryUrl?.trim() || undefined,
    documentationUrl: formData.documentationUrl?.trim() || undefined,
    options,
    visibility: formData.visibility ?? 'private',
    sharedWithUserGroups:
      formData.visibility === 'group'
        ? normalizeSharedUsers(formData.sharedWithUserGroups)
        : undefined,
    sharedWithUsers:
      formData.visibility === 'group' ? normalizeSharedUsers(formData.sharedWithUsers) : undefined,
    allowGroupGrants: formData.allowGroupGrants === true,
    credentialTemplate: formData.credentialTemplate?.map(({ prefix, ...slot }) => {
      const target =
        serverType === 'stdio'
          ? slot.target === 'args'
            ? 'args'
            : 'env'
          : slot.target === 'url'
            ? 'url'
            : 'headers';
      // A prefix only applies to header slots; an empty input clears it.
      return { ...slot, target, ...(target === 'headers' && prefix ? { prefix } : {}) };
    }),
    perSessionClient: formData.perSessionClient === true ? true : undefined,
    startOnDemand: formData.startOnDemand === true ? true : undefined,
    idleTimeoutMs:
      formData.startOnDemand === true || formData.credentialTemplate?.length
        ? (formData.idleTimeoutMs ?? 300000)
        : undefined,
    // Round-trip the stored proxychains config (no in-form editor) so an edit
    // of any other field does not drop it and force an avoidable reload.
    proxy: formData.proxy,
    // Per-tool file staging (#1056) is edited on individual ToolCards; keep it
    // intact when editing other server fields. Server-level staging only applies
    // to stdio servers and is edited in Runtime & Advanced.
    tools: formData.tools,
    staging: serverType === 'stdio' && formData.staging?.adapter ? formData.staging : undefined,
  };

  if (serverType === 'route') {
    config.route = buildRouteConfig(formData);
  } else if (serverType === 'graphql') {
    config.url = formData.graphql?.endpoint?.trim() || '';
    config.headers = headers;
    config.graphql = buildGraphQLConfig(formData);
  } else if (serverType === 'openapi') {
    config.headers = headers;
    config.openapi = buildOpenApiConfig(formData);
    if (formData.oauth?.identityMode === 'personal')
      config.oauth = buildOAuthConfig(formData.oauth, false);
  } else if (serverType === 'sse' || serverType === 'streamable-http') {
    const keepAliveEnabled = formData.keepAlive?.enabled === true;

    config.proxySkills = serverType === 'streamable-http' ? formData.proxySkills : undefined;
    config.protocolNegotiation =
      serverType === 'streamable-http' ? formData.protocolNegotiation : undefined;
    config.url = formData.url.trim();
    config.env = env;
    config.headers = headers;
    config.passthroughHeaders = parseCommaSeparatedList(formData.passthroughHeaders);
    config.oauth = buildOAuthConfig(formData.oauth);
    config.enableKeepAlive = keepAliveEnabled;
    config.keepAliveInterval = keepAliveEnabled ? formData.keepAlive?.interval || 60000 : undefined;
  } else {
    config.protocolNegotiation = formData.protocolNegotiation;
    config.command = formData.command.trim();
    config.args = formData.args;
    config.env = env;
  }

  for (const [field, rows] of [['env', envVars], ['headers', headerVars]] as const) {
    if (config[field] === undefined) continue;
    const visible = rows.filter((row) => row.visible && !row.missing && row.key.trim())
      .map((row) => row.key.trim());
    const retained = rows.filter((row) => row.retain && row.key.trim()).map((row) => row.key);
    if (visible.length) (config.visibleValues ??= {})[field] = visible;
    if (retained.length) (config.retainValues ??= {})[field] = retained;
    if (originalKeys) {
      const currentKeys = new Set(rows.map((row) => row.retain ? row.key : row.key.trim()));
      (config.removeValues ??= {})[field] = (originalKeys[field] ?? [])
        .filter((key) => !currentKeys.has(key));
      config.visibleValues ??= {};
    }
  }

  return {
    name: formData.name.trim(),
    config,
  };
};
