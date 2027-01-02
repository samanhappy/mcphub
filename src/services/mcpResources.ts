import type { RequestOptions } from '@modelcontextprotocol/server';
import type { Client } from '../clients/mcpSdkClient.js';
import type {
  IGroupServerConfig,
  Resource,
  ServerConfig,
  ServerInfo,
  UpstreamResourceTemplate,
} from '../types/index.js';
import type { FilteredGroupServersResult, McpAppsRouteContext } from '../types/mcpRouting.js';
import { getBuiltinResourceDao, getServerDao } from '../dao/index.js';
import { filterBuiltinPublication, isPublishedBuiltin } from './builtinPublication.js';
import { getMcpRequestGroup } from '../utils/mcpRequestGroup.js';
import { combineListFreshness } from '../utils/listFreshness.js';
import { uriMatchesResourceTemplate } from '../utils/resourceTemplateMatch.js';
import { stripMcpAppsMetadata } from '../utils/mcpApps.js';
import { formatErrorForLogging, summarizeErrorForLogging } from '../utils/serialization.js';
import { logger } from '../utils/logger.js';
import { RequestContextService } from './requestContextService.js';
import { getContentPolicy } from './mcpContentPolicy.js';
import { revalidateUpstreamList } from './upstreamListRefresh.js';

interface ResourceRoutingDependencies {
  getMcpAppsRouteContext(
    sessionId: string,
    group: string | undefined,
  ): Promise<McpAppsRouteContext>;
  getGroupLookupName(group: string | undefined): string | undefined;
  getFilteredServerInfosForGroup(
    group: string | undefined,
    options?: { requireClient?: boolean },
  ): Promise<FilteredGroupServersResult>;
  getGroupServerConfig(
    group: string | undefined,
    serverName: string,
    config?: IGroupServerConfig,
  ): Promise<IGroupServerConfig | undefined>;
  filterResourcesByGroup(
    group: string | undefined,
    serverName: string,
    resources: Array<{ uri: string }>,
    config?: IGroupServerConfig,
  ): Promise<Array<{ uri: string }>>;
  filterResourceTemplatesByGroup<
    T extends { uriTemplate?: string; _meta?: Record<string, unknown> },
  >(
    group: string | undefined,
    serverName: string,
    templates: T[],
    config?: IGroupServerConfig,
  ): Promise<T[]>;
  isHubSelfConnection(client: Client): boolean;
  updateServerResourceTemplatesCache(
    info: ServerInfo,
    templates: UpstreamResourceTemplate[] | undefined,
  ): void;
  refreshServerResourceTemplatesCache(
    getTarget: () => ServerInfo | undefined,
    client: Client,
    options?: RequestOptions,
  ): Promise<UpstreamResourceTemplate[] | undefined>;
  beginOnDemandToolCall(info: ServerInfo): (() => void) | undefined;
  ensureServerReady(info: ServerInfo): Promise<void>;
}

// Normalize resource payload to avoid nullable DB fields violating MCP schema
export const normalizeResourceForList = (resource: {
  uri: string;
  name?: string | null;
  description?: string | null;
  mimeType?: string | null;
  [key: string]: unknown;
}): Resource => {
  return {
    ...resource,
    uri: resource.uri,
    name: resource.name || '',
    description: resource.description || '',
    mimeType: resource.mimeType || '',
  };
};

/** Resource routing borrows runtimes; lifecycle ownership remains with the MCP service. */
export const createResourceHandlers = (dependencies: ResourceRoutingDependencies) => {
  const {
    getMcpAppsRouteContext,
    getGroupLookupName,
    getFilteredServerInfosForGroup,
    getGroupServerConfig,
    filterResourcesByGroup,
    filterResourceTemplatesByGroup,
    isHubSelfConnection,
    updateServerResourceTemplatesCache,
    refreshServerResourceTemplatesCache,
    beginOnDemandToolCall,
    ensureServerReady,
  } = dependencies;

  const handleListResourcesRequestImpl = async (_: any, extra: any) => {
    const sessionId = extra.sessionId || '';
    const group = getMcpRequestGroup(extra);
    const lookupGroup = getGroupLookupName(group);
    logger.log(`Handling ListResourcesRequest for group: ${group}`);
    const appsRouteContext = await getMcpAppsRouteContext(sessionId, group);

    // Start with built-in resources (only enabled ones)
    const policy = await getContentPolicy(group);
    const builtinResources = await policy.filter(
      'resource.discover',
      await filterBuiltinPublication(
        await getBuiltinResourceDao().findEnabled(),
        group,
        extra?.server,
      ),
      (item) => ({ id: item.id, name: item.uri }),
    );
    const allResources: any[] = builtinResources.map((br) =>
      normalizeResourceForList({
        uri: br.uri,
        name: br.name,
        description: br.description,
        mimeType: br.mimeType,
      }),
    );

    const { filteredServerInfos, serverConfigsByName } =
      await getFilteredServerInfosForGroup(lookupGroup);

    for (const serverInfo of filteredServerInfos) {
      if (serverInfo.resources && serverInfo.resources.length > 0) {
        // Filter resources based on server configuration
        const serverConfig = await getServerDao().findById(serverInfo.name);

        let enabledResources = serverInfo.resources;
        if (serverConfig && serverConfig.resources) {
          enabledResources = serverInfo.resources.filter((resource: any) => {
            const resourceConfig = serverConfig.resources?.[resource.uri];
            return resourceConfig?.enabled !== false;
          });
        }

        enabledResources = await filterResourcesByGroup(
          lookupGroup,
          serverInfo.name,
          enabledResources,
          serverConfigsByName.get(serverInfo.name),
        );

        enabledResources = await policy.filter(
          'resource.discover',
          enabledResources,
          (resource) => ({
            serverName: serverInfo.name,
            name: resource.uri,
          }),
        );

        // Apply custom descriptions from server configuration
        const resourcesWithCustomDescriptions = enabledResources.map((resource: any) => {
          const resourceConfig = serverConfig?.resources?.[resource.uri];
          const normalizedResource = normalizeResourceForList({
            ...resource,
            description: resourceConfig?.description || resource.description,
          });
          return appsRouteContext.enabled
            ? normalizedResource
            : stripMcpAppsMetadata(normalizedResource);
        });

        allResources.push(...resourcesWithCustomDescriptions);
      }
    }

    return {
      resources: allResources,
    };
  };

  const filterVisibleResourceTemplates = async (
    serverName: string,
    templates: UpstreamResourceTemplate[],
    resources: ServerConfig['resources'],
    policy: Awaited<ReturnType<typeof getContentPolicy>>,
    lookupGroup?: string,
    groupConfig?: IGroupServerConfig,
  ) => {
    const selected = await filterResourceTemplatesByGroup(
      lookupGroup,
      serverName,
      templates.filter((template) => resources?.[template.uriTemplate]?.enabled !== false),
      groupConfig,
    );
    return policy.filter('resource.discover', selected, (template) => ({
      serverName,
      name: template.uriTemplate,
    }));
  };

  const handleListResourceTemplatesRequestImpl = async (_: any, extra: any) => {
    const sessionId = extra.sessionId || '';
    const group = getMcpRequestGroup(extra);
    const lookupGroup = getGroupLookupName(group);
    logger.log(`Handling ListResourceTemplatesRequest for group: ${group}`);
    const appsRouteContext = await getMcpAppsRouteContext(sessionId, group);

    const { filteredServerInfos, serverConfigsByName } = await getFilteredServerInfosForGroup(
      lookupGroup,
      {
        requireClient: true,
      },
    );

    // A self-connection mirrors this hub's aggregate resource list back into
    // itself. Its capability cache is intentionally empty, but asking it for
    // resource templates would still route the request through this same server
    // and recurse until the request budget runs out. Skip the connection itself
    // and only query real upstreams.
    const templateServerInfos = filteredServerInfos.filter(
      (serverInfo) => !serverInfo.client || !isHubSelfConnection(serverInfo.client),
    );

    const policy = await getContentPolicy(group);
    const snapshots: object[] = [];
    const results = await Promise.allSettled(
      templateServerInfos.map(async (serverInfo) => {
        if (
          !serverInfo.client?.listResourceTemplates ||
          !(await policy.authorize('resource.discover', { serverName: serverInfo.name }, true))
        ) {
          return [];
        }

        const client = serverInfo.client;
        const templates = await client.listResourceTemplates({}, serverInfo.options || {});
        snapshots.push(templates.resourceTemplates);
        if (serverInfo.client === client) {
          updateServerResourceTemplatesCache(serverInfo, templates.resourceTemplates);
          templateListFailedAt.delete(client);
        }
        const serverConfig = await getServerDao().findById(serverInfo.name);
        const filteredTemplates = await filterVisibleResourceTemplates(
          serverInfo.name,
          templates.resourceTemplates || [],
          serverConfig?.resources,
          policy,
          lookupGroup,
          serverConfigsByName.get(serverInfo.name),
        );
        const visible = appsRouteContext.enabled
          ? filteredTemplates
          : filteredTemplates.map((template) => stripMcpAppsMetadata(template));
        return extra?.dashboardTemplates
          ? visible.map((template) => ({ ...template, serverName: serverInfo.name }))
          : visible;
      }),
    );

    const resourceTemplates = results.flatMap((result) => {
      if (result.status === 'fulfilled') return result.value;
      if (extra?.dashboardTemplates && extra.server) throw result.reason;
      return [];
    });
    if (
      results.every((result) => result.status === 'fulfilled') &&
      snapshots.length === templateServerInfos.length
    ) {
      combineListFreshness(snapshots, resourceTemplates);
    }
    return { resourceTemplates };
  };

  const TEMPLATE_LIST_RETRY_MS = 60_000;
  const templateListFailedAt = new WeakMap<object, number>();

  const getReadableResourceTemplates = async (
    serverInfo: ServerInfo,
    uri: string,
    lookupGroup: string | undefined,
    groupServerConfig: IGroupServerConfig | undefined,
  ): Promise<UpstreamResourceTemplate[]> => {
    const serverConfig = await getServerDao().findById(serverInfo.name);
    const groupConfig = await getGroupServerConfig(lookupGroup, serverInfo.name, groupServerConfig);
    if (
      serverConfig?.resources?.[uri]?.enabled === false ||
      (Array.isArray(groupConfig?.resources) && groupConfig.resources.length === 0)
    ) {
      return [];
    }
    const client = serverInfo.client;
    // Modern upstreams have no list-changed stream, so honor the templates' own TTL.
    const modern = client?.getProtocolEra?.() === 'modern';
    if (
      (serverInfo.resourceTemplates === undefined || modern) &&
      serverInfo.status === 'connected' &&
      client &&
      (templateListFailedAt.get(client) ?? -Infinity) < Date.now() - TEMPLATE_LIST_RETRY_MS
    ) {
      const refresh = async () => {
        const listed = await refreshServerResourceTemplatesCache(
          () => serverInfo,
          client,
          serverInfo.options,
        );
        if (listed === undefined) {
          templateListFailedAt.set(client, Date.now());
        } else {
          templateListFailedAt.delete(client);
        }
      };
      await (modern ? revalidateUpstreamList(client, 'templates', refresh) : refresh());
    }
    const templates = serverInfo.resourceTemplates;
    if (!templates?.length) {
      return [];
    }
    const enabled = templates.filter(
      (template) => serverConfig?.resources?.[template.uriTemplate]?.enabled !== false,
    );
    if (
      !groupConfig ||
      !Array.isArray(groupConfig.resources) ||
      groupConfig.resources.includes(uri)
    ) {
      return enabled;
    }
    // Listing shows templates under any selected prefix; reading needs the template itself selected.
    const selected = new Set(groupConfig.resources);
    return enabled.filter((template) => selected.has(template.uriTemplate));
  };

  const findResourceTemplateServer = async (
    uri: string,
    lookupGroup: string | undefined,
    filteredServerInfos: ServerInfo[],
    serverConfigsByName: Map<string, IGroupServerConfig>,
    target?: { server: string; uriTemplate: string },
  ): Promise<ServerInfo | undefined> => {
    for (const serverInfo of filteredServerInfos) {
      if (
        target &&
        (target.server !== serverInfo.name ||
          (serverInfo.client && isHubSelfConnection(serverInfo.client)))
      ) {
        continue;
      }
      // Idle on-demand servers keep cached templates; the read wakes them.
      const idleOnDemand =
        serverInfo.config?.startOnDemand === true &&
        serverInfo.status === 'disconnected' &&
        !serverInfo.client;
      if (serverInfo.status !== 'connected' && !idleOnDemand) {
        continue;
      }
      const templates = await getReadableResourceTemplates(
        serverInfo,
        uri,
        lookupGroup,
        serverConfigsByName.get(serverInfo.name),
      );
      // A failed refresh cannot confirm that the selected template is still advertised.
      if (target && serverInfo.client && templateListFailedAt.has(serverInfo.client)) continue;
      // The dashboard expanded the exact template server-side. Reverse matching would
      // lose information for multi-segment, exploded and partially omitted expressions.
      if (
        templates.some((template) =>
          target
            ? template.uriTemplate === target.uriTemplate
            : uriMatchesResourceTemplate(template.uriTemplate, uri),
        )
      ) {
        return serverInfo;
      }
    }
    return undefined;
  };

  const handleReadResourceRequestImpl = async (request: any, extra: any) => {
    try {
      const { uri } = request.params;
      const sessionId = extra.sessionId || '';
      const group = getMcpRequestGroup(extra);
      const lookupGroup = getGroupLookupName(group);
      const appsRouteContext = await getMcpAppsRouteContext(sessionId, group);

      const policy = await getContentPolicy(group);
      // Never fall through to a built-in, static resource or Apps probe for a pinned read.
      const target = extra?.dashboardTemplates ? extra : undefined;
      const builtinResource = target ? undefined : await getBuiltinResourceDao().findByUri(uri);
      if (builtinResource && (await isPublishedBuiltin(builtinResource, group, extra?.server))) {
        if (!(await policy.authorize('resource.read', { id: builtinResource.id, name: uri }))) {
          throw new Error(`Resource not found: ${uri}`);
        }
        return {
          contents: [
            {
              uri: builtinResource.uri,
              mimeType: builtinResource.mimeType || 'text/plain',
              text: builtinResource.content,
            },
          ],
        };
      }

      const { filteredServerInfos, serverConfigsByName } =
        await getFilteredServerInfosForGroup(lookupGroup);

      const readableServers = await policy.filter('resource.read', filteredServerInfos, (info) => ({
        serverName: info.name,
        name: uri,
      }));
      let server: ServerInfo | undefined;
      for (const serverInfo of target ? [] : readableServers) {
        const idleOnDemand =
          serverInfo.config?.startOnDemand === true &&
          serverInfo.status === 'disconnected' &&
          !serverInfo.client;
        if (serverInfo.status !== 'connected' && !idleOnDemand) {
          continue;
        }
        const serverConfig = await getServerDao().findById(serverInfo.name);
        let enabledResources = serverInfo.resources;
        if (serverConfig?.resources) {
          enabledResources = enabledResources.filter(
            (resource) => serverConfig.resources?.[resource.uri]?.enabled !== false,
          );
        }
        enabledResources = await filterResourcesByGroup(
          lookupGroup,
          serverInfo.name,
          enabledResources,
          serverConfigsByName.get(serverInfo.name),
        );
        if (enabledResources.some((resource) => resource.uri === uri)) {
          server = serverInfo;
          break;
        }
      }

      let result: any;
      // A cached SDK body carries its original TTL, not the remaining lifetime.
      // Fetch modern reads afresh so forwarding the TTL cannot renew stale content.
      const readOptions = RequestContextService.getInstance().getRequestContext()?.stateless
        ? { cacheMode: 'bypass' as const }
        : undefined;

      if (server) {
        // A widget URI the upstream also lists in resources/list is read here, not in
        // the fallback loop below, so it needs the same idle guard: otherwise an
        // idle timer armed by an earlier read can close an on-demand upstream while
        // this read is still in flight.
        const releaseOnDemandRead = beginOnDemandToolCall(server);
        try {
          if (server.config?.startOnDemand && !server.client) {
            await ensureServerReady(server);
          }
          server.lastUsedAt = Date.now();
          if (!server.client) throw new Error(`Resource not found: ${uri}`);
          result = readOptions
            ? await server.client.readResource({ uri }, readOptions)
            : await server.client.readResource({ uri });
        } finally {
          releaseOnDemandRead?.();
        }
        if (!result || !Array.isArray(result.contents)) {
          throw new Error(`Failed to read resource: ${uri}`);
        }
      } else if (!target && appsRouteContext.enabled && uri.startsWith('ui://')) {
        // Not pre-registered in resources/list — common for MCP Apps servers
        // that generate ui:// resources dynamically at tool-call time. A
        // single-server route goes straight to that server. A multi-server
        // route has no way to know which upstream owns the URI up front, so
        // probe each connected candidate in turn and use the first one that
        // answers.
        const candidates = appsRouteContext.serverInfo
          ? [appsRouteContext.serverInfo]
          : (appsRouteContext.serverInfos ?? []);

        for (const candidate of candidates) {
          if (!(await policy.authorize('resource.read', { serverName: candidate.name, name: uri })))
            continue;
          const config = await getServerDao().findById(candidate.name);
          if (config?.resources?.[uri]?.enabled === false) continue;
          const allowed = await filterResourcesByGroup(
            lookupGroup,
            candidate.name,
            [{ uri }],
            serverConfigsByName.get(candidate.name),
          );
          if (allowed.length === 0) continue;
          // An on-demand candidate may be idle yet still advertise its cached widget
          // link, so a host can read the ui:// resource before any tool call has
          // woken it. Hold off its idle shutdown for every read, awake or not, so an
          // armed idle timer or an overlapping read cannot close the server mid-read,
          // then wake it the same way the call path does if it is not running.
          let releaseOnDemandRead: (() => void) | undefined;
          try {
            if (candidate.config?.startOnDemand && candidate.enabled !== false) {
              releaseOnDemandRead = beginOnDemandToolCall(candidate);
              if (!candidate.client) {
                await ensureServerReady(candidate);
              }
              candidate.lastUsedAt = Date.now();
            }
            if (!candidate.client) {
              continue;
            }
            const candidateResult = readOptions
              ? await candidate.client.readResource({ uri }, readOptions)
              : await candidate.client.readResource({ uri });
            if (candidateResult && Array.isArray(candidateResult.contents)) {
              result = candidateResult;
              break;
            }
          } catch {
            // This candidate doesn't own the resource (or failed to wake); try the next one.
          } finally {
            releaseOnDemandRead?.();
          }
        }

        if (!result) {
          throw new Error(`Resource not found: ${uri}`);
        }
      } else {
        const templateServer = await findResourceTemplateServer(
          uri,
          lookupGroup,
          readableServers,
          serverConfigsByName,
          target,
        );
        if (!templateServer) {
          if (target) return null;
          throw new Error(`Resource not found: ${uri}`);
        }
        const releaseOnDemandRead = beginOnDemandToolCall(templateServer);
        try {
          if (templateServer.config?.startOnDemand) {
            if (!templateServer.client) {
              await ensureServerReady(templateServer);
            }
            templateServer.lastUsedAt = Date.now();
          }
          const client = templateServer.client;
          if (!client) {
            throw new Error(`Resource not found: ${uri}`);
          }
          result = readOptions
            ? await client.readResource({ uri }, readOptions)
            : await client.readResource({ uri });
        } finally {
          releaseOnDemandRead?.();
        }
        if (!result || !Array.isArray(result.contents)) {
          throw new Error(`Failed to read resource: ${uri}`);
        }
      }

      return appsRouteContext.enabled
        ? result
        : {
            ...result,
            contents: result.contents.map((content: { _meta?: Record<string, unknown> }) =>
              stripMcpAppsMetadata(content),
            ),
          };
    } catch (error) {
      logger.error('Error handling ReadResourceRequest', summarizeErrorForLogging(error));
      if (extra?.dashboardTemplates) throw error;
      const safeErrorText = formatErrorForLogging(error);
      return {
        contents: [
          {
            uri: request.params?.uri || '',
            mimeType: 'text/plain',
            text: `Error: ${safeErrorText}`,
          },
        ],
      };
    }
  };

  return {
    filterVisibleResourceTemplates,
    handleListResourcesRequestImpl,
    handleListResourceTemplatesRequestImpl,
    handleReadResourceRequestImpl,
    resolveResourceSubscriptionTargetImpl: async (
      uri: string,
      extra: any,
    ): Promise<
      | {
          status: 'ok';
          serverInfo: ServerInfo;
          downstreamUri: string;
          upstreamUri: string;
        }
      | { status: 'unsupported' }
      | { status: 'not_found' }
    > => {
      const sessionId = extra.sessionId || '';
      const group = getMcpRequestGroup(extra);
      const lookupGroup = getGroupLookupName(group);
      const appsRouteContext = await getMcpAppsRouteContext(sessionId, group);
      const policy = await getContentPolicy(group);

      // Built-in resources are static and do not support upstream subscriptions.
      const builtinResource = await getBuiltinResourceDao().findByUri(uri);
      if (builtinResource && (await isPublishedBuiltin(builtinResource, group, extra?.server))) {
        if (!(await policy.authorize('resource.read', { id: builtinResource.id, name: uri }))) {
          return { status: 'not_found' };
        }
        return { status: 'unsupported' };
      }

      const { filteredServerInfos, serverConfigsByName } =
        await getFilteredServerInfosForGroup(lookupGroup);

      const readableServers = await policy.filter('resource.read', filteredServerInfos, (info) => ({
        serverName: info.name,
        name: uri,
      }));

      const canSubscribeOnServer = (info: ServerInfo): boolean => {
        if (info.enabled === false) return false;
        if (info.client) {
          if (isHubSelfConnection(info.client)) return false;
          return info.client.getServerCapabilities?.()?.resources?.subscribe === true;
        }
        return info.config?.startOnDemand === true && info.supportsResourceSubscribe === true;
      };

      let firstUnsupported = false;
      for (const serverInfo of readableServers) {
        if (serverInfo.enabled === false) continue;
        const idleOnDemand =
          serverInfo.config?.startOnDemand === true &&
          serverInfo.status === 'disconnected' &&
          !serverInfo.client;
        if (serverInfo.status !== 'connected' && !idleOnDemand) {
          continue;
        }
        const serverConfig = await getServerDao().findById(serverInfo.name);
        let enabledResources = serverInfo.resources;
        if (serverConfig?.resources) {
          enabledResources = enabledResources.filter(
            (resource) => serverConfig.resources?.[resource.uri]?.enabled !== false,
          );
        }
        enabledResources = await filterResourcesByGroup(
          lookupGroup,
          serverInfo.name,
          enabledResources,
          serverConfigsByName.get(serverInfo.name),
        );
        if (enabledResources.some((resource) => resource.uri === uri)) {
          if (canSubscribeOnServer(serverInfo)) {
            return {
              status: 'ok',
              serverInfo,
              downstreamUri: uri,
              upstreamUri: uri,
            };
          }
          firstUnsupported = true;
        }
      }

      if (appsRouteContext.enabled && uri.startsWith('ui://')) {
        const candidates = appsRouteContext.serverInfo
          ? [appsRouteContext.serverInfo]
          : (appsRouteContext.serverInfos ?? []);
        for (const candidate of candidates) {
          if (candidate.enabled === false) continue;
          const idleOnDemand =
            candidate.config?.startOnDemand === true &&
            candidate.status === 'disconnected' &&
            !candidate.client;
          if (candidate.status !== 'connected' && !idleOnDemand) {
            continue;
          }
          if (!(await policy.authorize('resource.read', { serverName: candidate.name, name: uri })))
            continue;
          const config = await getServerDao().findById(candidate.name);
          if (config?.resources?.[uri]?.enabled === false) continue;
          const allowed = await filterResourcesByGroup(
            lookupGroup,
            candidate.name,
            [{ uri }],
            serverConfigsByName.get(candidate.name),
          );
          if (allowed.length === 0) continue;
          if (canSubscribeOnServer(candidate)) {
            return {
              status: 'ok',
              serverInfo: candidate,
              downstreamUri: uri,
              upstreamUri: uri,
            };
          }
          firstUnsupported = true;
        }
      }

      for (const serverInfo of readableServers) {
        if (serverInfo.enabled === false) continue;
        const idleOnDemand =
          serverInfo.config?.startOnDemand === true &&
          serverInfo.status === 'disconnected' &&
          !serverInfo.client;
        if (serverInfo.status !== 'connected' && !idleOnDemand) {
          continue;
        }
        const templates = await getReadableResourceTemplates(
          serverInfo,
          uri,
          lookupGroup,
          serverConfigsByName.get(serverInfo.name),
        );
        if (templates.some((template) => uriMatchesResourceTemplate(template.uriTemplate, uri))) {
          if (canSubscribeOnServer(serverInfo)) {
            return {
              status: 'ok',
              serverInfo,
              downstreamUri: uri,
              upstreamUri: uri,
            };
          }
          firstUnsupported = true;
        }
      }

      return firstUnsupported ? { status: 'unsupported' } : { status: 'not_found' };
    },
  };
};
