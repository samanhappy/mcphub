/**
 * Field allow-lists for everything the admin MCP endpoint returns (ADR 0007
 * §8). A field reaches the agent only if a projection names it; management
 * API payloads are never passed through as they are.
 */

type Json = Record<string, any>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const stringOrUndefined = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const compact = <T extends Json>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;

/**
 * A URL with user info and query values removed: both can carry credentials
 * (`https://user:pass@host`, `?api_key=...`). Query parameter names stay.
 */
export const redactUrl = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    const url = new URL(raw);
    const names = [...new Set([...url.searchParams.keys()])];
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return names.length > 0
      ? `${url.toString()}?${names.map((name) => `${name}=…`).join('&')}`
      : url.toString();
  } catch {
    return '[unparseable URL]';
  }
};

// The server routes return only the values marked visible and list the rest
// under hiddenValues; report the names of both, never a value.
const valueNames = (config: Json, field: 'headers' | 'env'): string[] | undefined => {
  const visible = isObject(config[field]) ? Object.keys(config[field]) : [];
  const hidden =
    isObject(config.hiddenValues) && Array.isArray(config.hiddenValues[field])
      ? config.hiddenValues[field].filter(
          (name: unknown): name is string => typeof name === 'string',
        )
      : [];
  const names = [...new Set([...visible, ...hidden])].sort();
  return names.length > 0 ? names : undefined;
};

/** Parameter names, types and required flags; never their upstream descriptions. */
export const projectInputSchema = (
  schema: unknown,
): { parameters: Record<string, { type?: string; required: boolean }> } => {
  const properties = isObject(schema) && isObject(schema.properties) ? schema.properties : {};
  const required = new Set(
    isObject(schema) && Array.isArray(schema.required)
      ? schema.required.filter((name: unknown): name is string => typeof name === 'string')
      : [],
  );
  const parameters: Record<string, { type?: string; required: boolean }> = {};
  for (const [name, property] of Object.entries(properties)) {
    const type = isObject(property)
      ? Array.isArray(property.type)
        ? property.type.join('|')
        : stringOrUndefined(property.type)
      : undefined;
    parameters[name] = compact({ type, required: required.has(name) });
  }
  return { parameters };
};

const serverType = (config: Json | undefined): string | undefined =>
  stringOrUndefined(config?.type) ?? (config?.command ? 'stdio' : config?.url ? 'sse' : undefined);

export const projectServerSummary = (server: Json) => {
  const tools: Json[] = Array.isArray(server.tools) ? server.tools : [];
  return compact({
    name: server.name,
    type: serverType(server.config),
    status: server.status,
    enabled: server.enabled !== false,
    hasError: Boolean(server.error) || undefined,
    owner: stringOrUndefined(server.owner),
    visibility: stringOrUndefined(server.visibility),
    toolCount: tools.length,
    enabledToolCount: tools.filter((tool) => tool?.enabled !== false).length,
  });
};

export const projectServerDetail = (server: Json) => {
  const config: Json = isObject(server.config) ? server.config : {};
  const type = serverType(config);
  return compact({
    name: server.name,
    status: server.status,
    type,
    enabled: config.enabled !== false,
    description: stringOrUndefined(config.description),
    owner: stringOrUndefined(config.owner),
    visibility: stringOrUndefined(config.visibility),
    sharedWithUsers: Array.isArray(config.sharedWithUsers) ? config.sharedWithUsers : undefined,
    sharedWithUserGroups: Array.isArray(config.sharedWithUserGroups)
      ? config.sharedWithUserGroups
      : undefined,
    tags: Array.isArray(config.tags) ? config.tags : undefined,
    url: redactUrl(config.url),
    openapiUrl: redactUrl(config.openapi?.url),
    // Stdio command lines often carry credentials in their arguments: report
    // the executable and how many arguments it has, never their values.
    command: type === 'stdio' ? stringOrUndefined(config.command) : undefined,
    argumentCount: type === 'stdio' && Array.isArray(config.args) ? config.args.length : undefined,
    // Header and environment values are reported by name only.
    headerNames: valueNames(config, 'headers'),
    envNames: valueNames(config, 'env'),
    toolCount: Array.isArray(server.tools) ? server.tools.length : undefined,
  });
};

export const projectTool = (
  tool: Json,
  options: { includeUpstreamDescription: boolean; selected?: boolean },
) =>
  compact({
    name: tool.name,
    enabled: tool.enabled !== false,
    selected: options.selected,
    description: typeof tool.description === 'string' ? tool.description : undefined,
    hasDescriptionOverride: tool.hasDescriptionOverride === true || undefined,
    upstreamDescription:
      options.includeUpstreamDescription && typeof tool.defaultDescription === 'string'
        ? tool.defaultDescription
        : undefined,
    ...projectInputSchema(tool.inputSchema),
  });

const projectGroupServer = (entry: unknown): Json | undefined => {
  if (typeof entry === 'string') return { name: entry, tools: 'all' };
  if (!isObject(entry)) return undefined;
  return compact({
    name: entry.name,
    alias: stringOrUndefined(entry.alias),
    preserveToolNames: entry.preserveToolNames === true || undefined,
    tools: entry.tools === undefined ? 'all' : entry.tools,
  });
};

export const projectGroup = (group: Json, detail = false) => {
  const servers = (Array.isArray(group.servers) ? group.servers : [])
    .map(projectGroupServer)
    .filter((server: Json | undefined): server is Json => server !== undefined);
  return compact({
    id: group.id,
    name: group.name,
    description: stringOrUndefined(group.description),
    visibility: stringOrUndefined(group.visibility) ?? 'private',
    owner: stringOrUndefined(group.owner),
    ...(detail
      ? {
          instructions: stringOrUndefined(group.instructions),
          sharedWithUsers: Array.isArray(group.sharedWithUsers) ? group.sharedWithUsers : undefined,
          sharedWithUserGroups: Array.isArray(group.sharedWithUserGroups)
            ? group.sharedWithUserGroups
            : undefined,
          servers,
        }
      : { serverCount: servers.length, servers: servers.map((server: Json) => server.name) }),
  });
};

/** Key metadata only: never the token, its hash or its masked form. */
export const projectKey = (key: Json) =>
  compact({
    id: key.id,
    name: key.name,
    kind: key.kind ?? 'system',
    owner: stringOrUndefined(key.owner),
    enabled: key.enabled !== false,
    accessType: key.accessType,
    allowedGroups: Array.isArray(key.allowedGroups) ? key.allowedGroups : undefined,
    allowedServers: Array.isArray(key.allowedServers) ? key.allowedServers : undefined,
    excludedGroups: Array.isArray(key.excludedGroups) ? key.excludedGroups : undefined,
    excludedServers: Array.isArray(key.excludedServers) ? key.excludedServers : undefined,
    expiresAt: key.expiresAt ?? undefined,
    lastUsedAt: key.lastUsedAt ?? undefined,
  });

const isSet = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;

/**
 * System settings that describe behaviour. Credentials are reported as set or
 * unset; database and provider URLs are reported as set or unset too, since
 * connection strings embed passwords.
 */
export const projectSystemConfig = (config: Json | undefined) => {
  const systemConfig: Json = isObject(config) ? config : {};
  const routing: Json = isObject(systemConfig.routing) ? systemConfig.routing : {};
  const smart: Json = isObject(systemConfig.smartRouting) ? systemConfig.smartRouting : {};
  const compression: Json = isObject(systemConfig.toolResultCompression)
    ? systemConfig.toolResultCompression
    : {};
  return compact({
    dashboardName: stringOrUndefined(systemConfig.dashboardName),
    nameSeparator: stringOrUndefined(systemConfig.nameSeparator),
    normalizeToolNames: systemConfig.normalizeToolNames === true,
    enableSessionRebuild: systemConfig.enableSessionRebuild === true,
    routing: compact({
      enableGlobalRoute: routing.enableGlobalRoute ?? true,
      globalRouteInstructions: isSet(routing.globalRouteInstructions)
        ? (routing.globalRouteInstructions as string).trim()
        : undefined,
      enableGroupNameRoute: routing.enableGroupNameRoute ?? true,
      groupServerNameConflict:
        routing.groupServerNameConflict === 'prefer-group' ? 'prefer-group' : 'deny',
      enableBearerAuth: routing.enableBearerAuth ?? true,
      skipAuth: routing.skipAuth === true,
      bearerAuthHeaderName: stringOrUndefined(routing.bearerAuthHeaderName),
      allowAuthorizationPassthrough: routing.allowAuthorizationPassthrough === true,
    }),
    smartRouting: compact({
      enabled: smart.enabled === true,
      embeddingProvider: stringOrUndefined(smart.embeddingProvider),
      embeddingModel: stringOrUndefined(smart.embeddingModel),
      progressiveDisclosure:
        typeof smart.progressiveDisclosure === 'boolean' ? smart.progressiveDisclosure : undefined,
      hybridSearchEnabled:
        typeof smart.hybridSearchEnabled === 'boolean' ? smart.hybridSearchEnabled : undefined,
      serverDescriptionMode: stringOrUndefined(smart.serverDescriptionMode),
      similarityThreshold:
        typeof smart.similarityThreshold === 'number' ? smart.similarityThreshold : undefined,
      fullSchemaTopN: typeof smart.fullSchemaTopN === 'number' ? smart.fullSchemaTopN : undefined,
      toolDefinitionFields: Array.isArray(smart.toolDefinitionFields)
        ? smart.toolDefinitionFields
        : undefined,
      databaseUrlSet: isSet(smart.dbUrl),
      providerApiKeySet: isSet(smart.llmProviderApiKey) || isSet(smart.azureOpenaiApiKey),
    }),
    toolResultCompression: compact({
      enabled: compression.enabled === true,
      minTokens: typeof compression.minTokens === 'number' ? compression.minTokens : undefined,
      maxOutputTokens:
        typeof compression.maxOutputTokens === 'number' ? compression.maxOutputTokens : undefined,
      strategy: stringOrUndefined(compression.strategy),
    }),
    discoveryEnabled: systemConfig.discovery?.enabled === true,
    activityLogStoresToolPayload: systemConfig.activityLog?.storeToolPayload !== false,
    auditRetentionDays:
      typeof systemConfig.audit?.retentionDays === 'number'
        ? systemConfig.audit.retentionDays
        : undefined,
    installBaseUrl: redactUrl(systemConfig.install?.baseUrl),
    oauthServerEnabled: systemConfig.oauthServer?.enabled === true,
    forwardAuthEnabled: systemConfig.auth?.forwardAuth?.enabled === true,
    adminMcp: compact({
      enabled: systemConfig.adminMcp?.enabled === true,
      readOnly: systemConfig.adminMcp?.readOnly !== false,
    }),
  });
};
