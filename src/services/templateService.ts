import { SERVER_VALUE_FIELDS, visibleServerValueKeys } from '../utils/serverValueVisibility.js';
import { authorizationService } from './authorizationService.js';
import {
  ConfigTemplate,
  TemplateServerConfig,
  TemplateGroup,
  TemplateExportOptions,
  TemplateImportResult,
  TemplateImportDetail,
  IGroup,
  IGroupServerConfig,
  ServerConfig,
} from '../types/index.js';
import { isSkillsDeliveryMode } from '../types/hostedSkill.js';
import { validateAuthorizationParams } from '../utils/oauthAuthorizationParams.js';
import { getServerDao, getGroupDao } from '../dao/index.js';
import { withDatabaseSavepoint } from '../db/transactionContext.js';
import type { ServerConfigWithName } from '../dao/ServerDao.js';
import { getPrivilegedServerConfigError, isStdioServerConfig } from '../utils/serverConfigValidation.js';
import { normalizeServerConfigForPersistence } from '../utils/serverConfigPersistence.js';
import { validateServerName } from '../utils/serverNameValidation.js';
import { getGroupNameError } from '../utils/groupAccess.js';
import { createGroup } from './groupService.js';
import { addServer } from './mcpService.js';
import { getDataService } from './services.js';
import { findMissingVariables } from './serverConfigEnvironment.js';
import { getRouteReferenceError, routesLast } from './routeReferences.js';
import type { IUser } from '../types/index.js';

const TEMPLATE_VERSION = '1.0';

type TemplateOAuthConfig = NonNullable<TemplateServerConfig['oauth']>;
type TemplateOpenApiConfig = NonNullable<TemplateServerConfig['openapi']>;
type TemplateOpenApiSecurityConfig = NonNullable<TemplateOpenApiConfig['security']>;
type TemplateGraphQLConfig = NonNullable<TemplateServerConfig['graphql']>;

function extractPlaceholderName(value: string): string | null {
  const match = value.match(/^\$\{(.+)\}$/);
  return match ? match[1] : null;
}

function extractStandaloneVariable(value: string): string | undefined {
  // Braced references use an exact lookup key. Only bare names use the shell-style grammar.
  const match = /^\$(?:\{([^}]+)\}|([A-Z_][A-Z0-9_]*))$/.exec(value);
  return match?.[0] === value ? match[1] ?? match[2] : undefined;
}

function toPlaceholderName(value: string, fallback: string): string {
  const normalized = value
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized || fallback;
}

function sanitizeSecretValue(
  value: string,
  placeholder: string,
): {
  sanitizedValue: string;
  placeholder: string;
} {
  const existingPlaceholder = extractPlaceholderName(value);
  if (existingPlaceholder) {
    return {
      sanitizedValue: value,
      placeholder: existingPlaceholder,
    };
  }

  return {
    sanitizedValue: `\${${placeholder}}`,
    placeholder,
  };
}

function cloneJsonObject<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function exportServerValues(
  values: Record<string, string>,
  visibleKeys: string[],
  prefix: string,
  generated: Set<string>,
) {
  const visible = new Set(visibleKeys);
  const placeholders: string[] = [];
  const sanitized = Object.fromEntries(
    Object.entries(values).map(([key, value]) => {
      if (visible.has(key)) {
        const placeholder = extractStandaloneVariable(value);
        if (placeholder) placeholders.push(placeholder);
        return [key, value];
      }
      const base = `${prefix}_${toPlaceholderName(key, 'KEY')}`;
      let placeholder = base;
      for (let suffix = 2; generated.has(placeholder); suffix += 1) {
        placeholder = `${base}_${suffix}`;
      }
      generated.add(placeholder);
      placeholders.push(placeholder);
      return [key, `\${${placeholder}}`];
    }),
  );
  return { sanitized, placeholders };
}

function stripProxySecrets(proxy: NonNullable<ServerConfig['proxy']>): {
  sanitized: NonNullable<TemplateServerConfig['proxy']>;
  placeholders: string[];
} {
  const sanitized: NonNullable<TemplateServerConfig['proxy']> = { ...proxy };
  const placeholders: string[] = [];

  if (proxy.password) {
    const { sanitizedValue, placeholder } = sanitizeSecretValue(proxy.password, 'PROXY_PASSWORD');
    sanitized.password = sanitizedValue;
    placeholders.push(placeholder);
  }

  return { sanitized, placeholders };
}

function stripOAuthSecrets(oauth: NonNullable<ServerConfig['oauth']>): {
  sanitized: TemplateOAuthConfig;
  placeholders: string[];
} {
  const sanitized: TemplateOAuthConfig = {};
  const placeholders: string[] = [];

  if (oauth.enabled === false) sanitized.enabled = false;
  if (oauth.identityMode) sanitized.identityMode = oauth.identityMode;
  if (oauth.authorizationRelay)
    sanitized.authorizationRelay = structuredClone(oauth.authorizationRelay);
  const authorizationParams = validateAuthorizationParams(oauth.authorizationParams);
  if (authorizationParams) sanitized.authorizationParams = authorizationParams;
  if (oauth.authorizationServerMetadata) {
    sanitized.authorizationServerMetadata = structuredClone(oauth.authorizationServerMetadata);
  }
  if (oauth.clientId) sanitized.clientId = oauth.clientId;
  if (oauth.allowInsecureTokenEndpoint !== undefined) {
    sanitized.allowInsecureTokenEndpoint = oauth.allowInsecureTokenEndpoint;
  }
  if (oauth.scopes) sanitized.scopes = [...oauth.scopes];
  if (oauth.resource) sanitized.resource = oauth.resource;
  if (oauth.authorizationEndpoint) sanitized.authorizationEndpoint = oauth.authorizationEndpoint;
  if (oauth.tokenEndpoint) sanitized.tokenEndpoint = oauth.tokenEndpoint;
  if (oauth.revocationEndpoint) sanitized.revocationEndpoint = oauth.revocationEndpoint;

  if (oauth.clientSecret) {
    const { sanitizedValue, placeholder } = sanitizeSecretValue(
      oauth.clientSecret,
      'OAUTH_CLIENT_SECRET',
    );
    sanitized.clientSecret = sanitizedValue;
    placeholders.push(placeholder);
  }

  if (oauth.accessToken) {
    const { sanitizedValue, placeholder } = sanitizeSecretValue(
      oauth.accessToken,
      'OAUTH_ACCESS_TOKEN',
    );
    sanitized.accessToken = sanitizedValue;
    placeholders.push(placeholder);
  }

  if (oauth.refreshToken) {
    const { sanitizedValue, placeholder } = sanitizeSecretValue(
      oauth.refreshToken,
      'OAUTH_REFRESH_TOKEN',
    );
    sanitized.refreshToken = sanitizedValue;
    placeholders.push(placeholder);
  }

  if (oauth.dynamicRegistration) {
    sanitized.dynamicRegistration = {};
    if (oauth.dynamicRegistration.enabled !== undefined) {
      sanitized.dynamicRegistration.enabled = oauth.dynamicRegistration.enabled;
    }
    if (oauth.dynamicRegistration.issuer) {
      sanitized.dynamicRegistration.issuer = oauth.dynamicRegistration.issuer;
    }
    if (oauth.dynamicRegistration.registrationEndpoint) {
      sanitized.dynamicRegistration.registrationEndpoint =
        oauth.dynamicRegistration.registrationEndpoint;
    }
    if (oauth.dynamicRegistration.metadata) {
      sanitized.dynamicRegistration.metadata = cloneJsonObject(oauth.dynamicRegistration.metadata);
    }
    if (oauth.dynamicRegistration.initialAccessToken) {
      const { sanitizedValue, placeholder } = sanitizeSecretValue(
        oauth.dynamicRegistration.initialAccessToken,
        'OAUTH_INITIAL_ACCESS_TOKEN',
      );
      sanitized.dynamicRegistration.initialAccessToken = sanitizedValue;
      placeholders.push(placeholder);
    }
  }

  return { sanitized, placeholders };
}

function stripOpenApiSecuritySecrets(
  security: NonNullable<NonNullable<ServerConfig['openapi']>['security']>,
  // Placeholder prefix, so `security` and `specSecurity` (#1079) secrets map
  // to distinct required env vars instead of one var filling both slots.
  placeholderPrefix = 'OPENAPI',
): {
  sanitized: TemplateOpenApiSecurityConfig;
  placeholders: string[];
} {
  const sanitized: TemplateOpenApiSecurityConfig = { type: security.type };
  const placeholders: string[] = [];

  if (security.apiKey) {
    sanitized.apiKey = {
      name: security.apiKey.name,
      in: security.apiKey.in,
      value: security.apiKey.value,
    };
    if (security.apiKey.value) {
      const { sanitizedValue, placeholder } = sanitizeSecretValue(
        security.apiKey.value,
        toPlaceholderName(security.apiKey.name, `${placeholderPrefix}_API_KEY`),
      );
      sanitized.apiKey.value = sanitizedValue;
      placeholders.push(placeholder);
    }
  }

  if (security.http) {
    sanitized.http = {
      scheme: security.http.scheme,
    };
    if (security.http.bearerFormat) {
      sanitized.http.bearerFormat = security.http.bearerFormat;
    }
    if (security.http.credentials) {
      const { sanitizedValue, placeholder } = sanitizeSecretValue(
        security.http.credentials,
        `${placeholderPrefix}_HTTP_CREDENTIALS`,
      );
      sanitized.http.credentials = sanitizedValue;
      placeholders.push(placeholder);
    }
  }

  if (security.oauth2) {
    sanitized.oauth2 = {};
    if (security.oauth2.tokenUrl) sanitized.oauth2.tokenUrl = security.oauth2.tokenUrl;
    if (security.oauth2.clientId) sanitized.oauth2.clientId = security.oauth2.clientId;
    if (security.oauth2.scopes) sanitized.oauth2.scopes = [...security.oauth2.scopes];

    if (security.oauth2.clientSecret) {
      const { sanitizedValue, placeholder } = sanitizeSecretValue(
        security.oauth2.clientSecret,
        `${placeholderPrefix}_OAUTH2_CLIENT_SECRET`,
      );
      sanitized.oauth2.clientSecret = sanitizedValue;
      placeholders.push(placeholder);
    }

    if (security.oauth2.token) {
      const { sanitizedValue, placeholder } = sanitizeSecretValue(
        security.oauth2.token,
        `${placeholderPrefix}_OAUTH2_TOKEN`,
      );
      sanitized.oauth2.token = sanitizedValue;
      placeholders.push(placeholder);
    }
  }

  if (security.openIdConnect) {
    sanitized.openIdConnect = {
      url: security.openIdConnect.url,
    };
    if (security.openIdConnect.clientId) {
      sanitized.openIdConnect.clientId = security.openIdConnect.clientId;
    }
    if (security.openIdConnect.clientSecret) {
      const { sanitizedValue, placeholder } = sanitizeSecretValue(
        security.openIdConnect.clientSecret,
        `${placeholderPrefix}_OPENID_CLIENT_SECRET`,
      );
      sanitized.openIdConnect.clientSecret = sanitizedValue;
      placeholders.push(placeholder);
    }
    if (security.openIdConnect.token) {
      const { sanitizedValue, placeholder } = sanitizeSecretValue(
        security.openIdConnect.token,
        `${placeholderPrefix}_OPENID_TOKEN`,
      );
      sanitized.openIdConnect.token = sanitizedValue;
      placeholders.push(placeholder);
    }
  }

  return { sanitized, placeholders };
}

/**
 * Convert a full ServerConfig to a TemplateServerConfig with secrets stripped.
 */
function serverConfigToTemplate(config: ServerConfig): {
  templateConfig: TemplateServerConfig;
  envVars: string[];
} {
  const envVars: string[] = [];
  const templateConfig: TemplateServerConfig = {};

  if (config.type) templateConfig.type = config.type;
  if (config.description) templateConfig.description = config.description;
  if (config.tags?.length) templateConfig.tags = [...config.tags];
  if (config.repositoryUrl) templateConfig.repositoryUrl = config.repositoryUrl;
  if (config.documentationUrl) templateConfig.documentationUrl = config.documentationUrl;
  if (config.url) templateConfig.url = config.url;
  if (config.command) templateConfig.command = config.command;
  if (config.args) templateConfig.args = [...config.args];
  if (config.passthroughHeaders) templateConfig.passthroughHeaders = [...config.passthroughHeaders];
  if (config.enabled !== undefined) templateConfig.enabled = config.enabled;
  if (typeof config.proxySkills === 'boolean') templateConfig.proxySkills = config.proxySkills;
  if (config.protocolNegotiation !== undefined)
    templateConfig.protocolNegotiation = config.protocolNegotiation;
  if (config.enableKeepAlive !== undefined) templateConfig.enableKeepAlive = config.enableKeepAlive;
  if (config.keepAliveInterval !== undefined) {
    templateConfig.keepAliveInterval = config.keepAliveInterval;
  }
  if (config.perSessionClient) templateConfig.perSessionClient = true;
  if (config.startOnDemand) templateConfig.startOnDemand = true;
  if (config.idleTimeoutMs) templateConfig.idleTimeoutMs = config.idleTimeoutMs;
  // Slots hold names and labels, never credentials. Without them, importing fails when the
  // arguments or URL refer to a slot, and other servers stop asking users for their values.
  if (config.credentialTemplate?.length) {
    templateConfig.credentialTemplate = structuredClone(config.credentialTemplate);
  }

  if (config.tools) {
    // `fileStaging` names parameters for the staging seam; it does not grant
    // access, so it travels with the template instead of being silently lost
    // on export/import (#1056, R46).
    templateConfig.tools = Object.fromEntries(
      Object.entries(config.tools).map(([name, tool]) => {
        const { fileStaging, tags, ...rest } = tool;
        return [
          name,
          {
            ...rest,
            ...(tags?.length ? { tags: [...tags] } : {}),
            ...(fileStaging
              ? {
                  fileStaging: {
                    enabled: fileStaging.enabled,
                    ...(fileStaging.inputParams ? { inputParams: [...fileStaging.inputParams] } : {}),
                    ...(fileStaging.outputParams
                      ? { outputParams: [...fileStaging.outputParams] }
                      : {}),
                  },
                }
              : {}),
          },
        ];
      }),
    );
  }
  // Staging *trust* never leaves the deployment: `shared` stays behind. The
  // adapter is exported because an enabled staged tool is invalid without it,
  // and it grants no access on its own.
  if (config.staging?.adapter) {
    templateConfig.staging = { adapter: config.staging.adapter };
  }
  if (config.prompts) templateConfig.prompts = { ...config.prompts };
  if (config.resources) templateConfig.resources = { ...config.resources };
  if (config.options) templateConfig.options = { ...config.options };
  if (config.proxy) {
    const { sanitized, placeholders } = stripProxySecrets(config.proxy);
    templateConfig.proxy = sanitized;
    envVars.push(...placeholders);
  }
  if (config.oauth) {
    const { sanitized, placeholders } = stripOAuthSecrets(config.oauth);
    templateConfig.oauth = sanitized;
    envVars.push(...placeholders);
  }

  if (config.route) templateConfig.route = structuredClone(config.route);

  if (config.openapi) {
    templateConfig.openapi = {};
    if (config.openapi.url) templateConfig.openapi.url = config.openapi.url;
    if (config.openapi.schema)
      templateConfig.openapi.schema = cloneJsonObject(config.openapi.schema);
    if (config.openapi.version) templateConfig.openapi.version = config.openapi.version;
    if (config.openapi.passthroughHeaders) {
      templateConfig.openapi.passthroughHeaders = [...config.openapi.passthroughHeaders];
    }
    if (config.openapi.cookieSession) templateConfig.openapi.cookieSession = true;
    if (config.openapi.security) {
      const { sanitized, placeholders } = stripOpenApiSecuritySecrets(config.openapi.security);
      templateConfig.openapi.security = sanitized;
      envVars.push(...placeholders);
    }
    if (config.openapi.specSecurity) {
      const { sanitized, placeholders } = stripOpenApiSecuritySecrets(
        config.openapi.specSecurity,
        'OPENAPI_SPEC',
      );
      templateConfig.openapi.specSecurity = sanitized;
      envVars.push(...placeholders);
    }
  }

  if (config.graphql) {
    const graphql: TemplateGraphQLConfig = {};
    if (config.graphql.schema) graphql.schema = config.graphql.schema;
    if (config.graphql.schemaPath) graphql.schemaPath = config.graphql.schemaPath;
    if (config.graphql.root) graphql.root = config.graphql.root;
    if (config.graphql.passthroughHeaders) {
      graphql.passthroughHeaders = [...config.graphql.passthroughHeaders];
    }
    if (config.graphql.operations) {
      graphql.operations = config.graphql.operations.map((operation) => ({ ...operation }));
    }
    if (config.graphql.security) {
      // Same credential shape as OpenAPI, so the same stripping rules apply; a
      // distinct prefix keeps a server's two slots from sharing an env var.
      const { sanitized, placeholders } = stripOpenApiSecuritySecrets(
        config.graphql.security,
        'GRAPHQL',
      );
      graphql.security = sanitized;
      envVars.push(...placeholders);
    }
    templateConfig.graphql = graphql;
  }

  return { templateConfig, envVars };
}

/**
 * Export configuration as a shareable template.
 *
 * When `options.requestingUser` is provided:
 * - Groups follow visibility/ownership filtering (GHSA-p589-v5cm-35qg).
 * - Server configurations require `server.config.read` (owner or admin),
 *   matching `serverConfigPresenter` so shared consumers cannot export
 *   connection URLs, commands, args, headers, proxy, OAuth, or OpenAPI configs
 *   for servers they do not own.
 */
export async function exportTemplate(options: TemplateExportOptions): Promise<ConfigTemplate> {
  const serverDao = getServerDao();
  const groupDao = getGroupDao();

  const allServers = await serverDao.findAll();
  const allGroups = await groupDao.findAll();

  // Apply authorization filtering whenever requestingUser is specified. Only
  // `requestingUser === undefined` represents a trusted system caller; explicit
  // `null` or empty-username principals fail closed uniformly across servers
  // and groups.
  const hasRequestingUser = options.requestingUser !== undefined;
  const requestingUser = options.requestingUser;
  const hasValidPrincipal = Boolean(requestingUser?.username);
  const exportableServers: ServerConfigWithName[] = hasRequestingUser
    ? allServers.filter((server) =>
        authorizationService.can('server.config.read', server, requestingUser),
      )
    : allServers;
  const visibleGroups: IGroup[] = hasRequestingUser
    ? !hasValidPrincipal
      ? []
      : requestingUser!.isAdmin
        ? allGroups
        : getDataService().filterData(allGroups, requestingUser!)
    : allGroups;

  // Determine which groups to include (only among groups the caller can see)
  const selectedGroups = options.groupIds?.length
    ? visibleGroups.filter((g) => options.groupIds!.includes(g.id))
    : visibleGroups;

  // Collect server names referenced by selected groups
  const referencedServerNames = new Set<string>();
  const normalizedGroups = selectedGroups.map((group) => ({
    name: group.name,
    description: group.description,
    ...(group.instructions ? { instructions: group.instructions } : {}),
    ...(group.skillsDelivery ? { skillsDelivery: group.skillsDelivery } : {}),
    servers: group.servers.map((s) =>
      typeof s === 'string'
        ? { name: s, tools: 'all' as const, prompts: 'all' as const, resources: 'all' as const }
        : {
            name: s.name,
            ...(s.alias ? { alias: s.alias } : {}),
            ...(s.preserveToolNames ? { preserveToolNames: true } : {}),
            tools: s.tools || 'all',
            prompts: s.prompts || 'all',
            resources: s.resources || 'all',
            ...(s.skills ? { skills: s.skills } : {}),
            ...(s.pinnedTools?.length ? { pinnedTools: s.pinnedTools } : {}),
          },
    ),
  }));

  for (const group of normalizedGroups) {
    for (const sc of group.servers) {
      referencedServerNames.add(sc.name);
    }
  }

  const templateServers: Record<string, TemplateServerConfig> = Object.create(null);
  const allEnvVars: string[] = [];
  const selectedServers = exportableServers.filter(
    (server) =>
      referencedServerNames.has(server.name) &&
      (options.includeDisabledServers || server.enabled !== false),
  );
  // A route cannot be imported without its members, so they come along even when
  // they are disabled or not part of a selected group.
  const routeMemberNames = new Set(
    selectedServers.flatMap((server) => Object.values(server.route?.members ?? {})),
  );
  const includedServers = exportableServers.filter(
    (server) => selectedServers.includes(server) || routeMemberNames.has(server.name),
  );
  const selectedServerNames = new Set(selectedServers.map(({ name }) => name));

  for (const server of includedServers) {
    const { templateConfig, envVars } = serverConfigToTemplate(server);
    if (
      !hasRequestingUser ||
      authorizationService.can('server.config.read', server, requestingUser)
    ) {
      for (const field of SERVER_VALUE_FIELDS) {
        const visible = visibleServerValueKeys(server, field);
        if (server[field]) {
          templateConfig[field] = Object.fromEntries(
            Object.entries(server[field]).filter(
              ([key, value]) => visible.includes(key) || extractStandaloneVariable(value),
            ),
          );
        }
      }
    }
    templateServers[server.name] = templateConfig;
    allEnvVars.push(...envVars);
  }

  // Allocate names only after reserving references in every exported definition.
  const reserved = new Set(allEnvVars);
  const variablePattern = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  for (const match of JSON.stringify(templateServers).matchAll(variablePattern)) {
    reserved.add(match[1] ?? match[2]);
  }
  for (const server of includedServers) {
    const templateConfig = templateServers[server.name];
    const prefix = `MCPHUB_${toPlaceholderName(server.name, 'SERVER')}`;
    for (const field of SERVER_VALUE_FIELDS) {
      const values = server[field];
      if (!values) continue;
      const { sanitized, placeholders } = exportServerValues(
        values,
        Object.keys(templateConfig[field] ?? {}),
        `${prefix}_${field === 'env' ? 'ENV' : 'HEADER'}`,
        reserved,
      );
      templateConfig[field] = sanitized;
      allEnvVars.push(...placeholders);
    }
  }

  const templateGroups: TemplateGroup[] = normalizedGroups.map((group) => ({
    ...group,
    servers: group.servers.filter((server) => selectedServerNames.has(server.name)),
  }));

  // De-duplicate env vars
  const requiredEnvVars = [...new Set(allEnvVars)].sort();

  return {
    version: TEMPLATE_VERSION,
    name: options.name,
    description: options.description,
    createdAt: new Date().toISOString(),
    servers: templateServers,
    groups: templateGroups,
    requiredEnvVars,
  };
}

/**
 * Export a single group as a template.
 *
 * Non-admin callers can only export groups they are allowed to see; anything
 * else returns null (surfaced as 404 by the controller, mirroring the
 * groupService mutation denial pattern).
 */
export async function exportGroupTemplate(
  groupId: string,
  name?: string,
  requestingUser?: IUser,
): Promise<ConfigTemplate | null> {
  const groupDao = getGroupDao();
  const group = await groupDao.findById(groupId);
  if (!group) return null;

  if (requestingUser !== undefined) {
    if (!requestingUser?.username) return null;
    if (!requestingUser.isAdmin) {
      const visible = getDataService().filterData([group], requestingUser);
      if (visible.length === 0) return null;
    }
  }

  return exportTemplate({
    name: name || `${group.name} Template`,
    description: `Template exported from group "${group.name}"`,
    groupIds: [groupId],
    includeDisabledServers: false,
    requestingUser,
  });
}

/**
 * Validate a template structure before import.
 */
function validateTemplate(data: unknown): data is ConfigTemplate {
  if (!data || typeof data !== 'object') return false;
  const t = data as Record<string, unknown>;
  if (typeof t.version !== 'string') return false;
  if (typeof t.name !== 'string') return false;
  if (!t.servers || typeof t.servers !== 'object') return false;
  if (
    t.requiredEnvVars !== undefined &&
    !(
      Array.isArray(t.requiredEnvVars) &&
      t.requiredEnvVars.every((name: unknown) => typeof name === 'string')
    )
  )
    return false;
  return Array.isArray(t.groups) && t.groups.every((group: unknown) => {
    if (!group || typeof group !== 'object') return false;
    const { instructions, skillsDelivery } = group as {
      instructions?: unknown;
      skillsDelivery?: unknown;
    };
    return (
      (instructions === undefined || typeof instructions === 'string') &&
      (skillsDelivery === undefined || isSkillsDeliveryMode(skillsDelivery))
    );
  });
}

/**
 * Import a configuration template.
 * Creates servers and groups that don't already exist.
 *
 * Non-admin callers cannot import privileged (stdio/command-carrying) server
 * configs; each such server is reported as a failed detail item and skipped.
 * No `requestingUser` means a trusted system caller — legacy unrestricted
 * behavior, mirroring `exportTemplate`.
 */
export async function importTemplate(
  template: unknown,
  owner?: string,
  requestingUser?: IUser,
): Promise<TemplateImportResult> {
  if (!validateTemplate(template)) {
    return {
      success: false,
      serversCreated: 0,
      serversSkipped: 0,
      groupsCreated: 0,
      groupsSkipped: 0,
      requiredEnvVars: [],
      details: [{ type: 'server', name: '', action: 'failed', message: 'Invalid template format' }],
    };
  }

  const serverDao = getServerDao();
  const groupDao = getGroupDao();

  const existingServers = await serverDao.findAll();
  const existingServerNames = new Set(existingServers.map((s) => s.name));

  const details: TemplateImportDetail[] = [];
  let serversCreated = 0;
  let serversSkipped = 0;

  // Import servers
  for (const [name, config] of routesLast(Object.entries(template.servers), (entry) => entry[1])) {
    if (existingServerNames.has(name)) {
      details.push({ type: 'server', name, action: 'skipped', message: 'Server already exists' });
      serversSkipped++;
      continue;
    }

    // Server names become part of downstream tool identifiers, so they must
    // satisfy the same charset rule as every other create path.
    const nameValidation = validateServerName(name);
    if (!nameValidation.valid) {
      details.push({
        type: 'server',
        name,
        action: 'failed',
        message: nameValidation.message || 'Invalid server name',
      });
      continue;
    }
    const serverName = nameValidation.normalized as string;

    try {
      const serverConfig: ServerConfig = {
        ...config,
        enabled: config.enabled ?? true,
        owner: owner || 'admin',
      };
      if (requestingUser) {
        const privilegeError = getPrivilegedServerConfigError(
          serverConfig,
          requestingUser,
          'import',
        );
        if (privilegeError) {
          throw new Error(privilegeError);
        }
      }
      const normalized = normalizeServerConfigForPersistence(serverConfig);
      normalized.requiresStdioOwnerGrant = isStdioServerConfig(normalized) && Boolean(requestingUser && !requestingUser.isAdmin);
      if (normalized.type === 'route') {
        const referenceError = getRouteReferenceError(
          serverName,
          normalized,
          await serverDao.findAll(),
          requestingUser ?? { username: normalized.owner ?? 'admin', isAdmin: true },
        );
        if (referenceError) throw new Error(referenceError);
      }
      const missingEnvVars =
        normalized.enabled === false
          ? []
          : await findMissingVariables(normalized, template.requiredEnvVars ?? []);
      const addResult = await withDatabaseSavepoint(() => addServer(serverName, normalized));
      if (addResult?.success === false) {
        details.push({
          type: 'server',
          name: serverName,
          action: 'failed',
          message: addResult.message || 'Failed to add server',
        });
        continue;
      }
      details.push({
        type: 'server',
        name: serverName,
        action: 'created',
        ...(missingEnvVars.length > 0 ? { missingEnvVars } : {}),
      });
      serversCreated++;
    } catch (error) {
      details.push({
        type: 'server',
        name: serverName,
        action: 'failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  // Import groups
  let groupsCreated = 0;
  let groupsSkipped = 0;

  for (const groupDef of template.groups) {
    const nameError = getGroupNameError(groupDef.name);
    if (nameError) {
      details.push({
        type: 'group',
        name: typeof groupDef.name === 'string' ? groupDef.name : '',
        action: 'failed',
        message: nameError,
      });
      continue;
    }
    const groupName = groupDef.name.trim();

    const existingGroup = await groupDao.findByName(groupName);
    if (existingGroup) {
      details.push({
        type: 'group',
        name: groupName,
        action: 'skipped',
        message: 'Group already exists',
      });
      groupsSkipped++;
      continue;
    }

    try {
      const result = await createGroup(
        groupName,
        groupDef.description,
        groupDef.servers,
        owner || 'admin',
        { instructions: groupDef.instructions, skillsDelivery: groupDef.skillsDelivery },
      );
      if (result) {
        details.push({ type: 'group', name: groupName, action: 'created' });
        groupsCreated++;
      } else {
        details.push({
          type: 'group',
          name: groupName,
          action: 'failed',
          message: 'Failed to create group',
        });
      }
    } catch (error) {
      details.push({
        type: 'group',
        name: groupName,
        action: 'failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  return {
    success: serversCreated > 0 || groupsCreated > 0,
    serversCreated,
    serversSkipped,
    groupsCreated,
    groupsSkipped,
    requiredEnvVars: template.requiredEnvVars || [],
    details,
  };
}
