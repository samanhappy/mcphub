import { isDeepStrictEqual } from 'node:util';
import { getNameSeparator } from '../config/index.js';
import type {
  RouteMemberCheckStatus,
  RouteMemberStatus,
  RouteValidationStatus,
  ServerConfig,
  ServerInfo,
  Tool,
} from '../types/index.js';
import { hasPersonalAuthentication } from '../utils/credentialTemplate.js';
import { normalizeToolNameForServer } from '../utils/mcpRouteNames.js';
import { canServeToolRequests } from '../utils/serverAvailability.js';

export const ROUTE_HEADER_NAME = 'x-mcp-route';

export const isRouteServerConfig = (config?: ServerConfig): boolean =>
  config?.type === 'route' && Boolean(config.route);

export const isRouteServerInfo = (info?: ServerInfo): boolean =>
  isRouteServerConfig(info?.config);

/**
 * Whether a route can use this server now. A sleeping on-demand server counts
 * once its tools are cached: the call that selects it wakes it up. So does a
 * personal server, whose shared entry never holds tools: cached ones mean this
 * user's own credentials reached it.
 */
export const isRouteTargetReady = (info: ServerInfo): boolean =>
  info.tools.length > 0 && hasPersonalAuthentication(info.config)
    ? info.enabled !== false
    : canServeToolRequests(info) && (info.status === 'connected' || info.tools.length > 0);

// A server restored from a capability snapshot has tools but no serverInfo until it first runs.
const hasUnknownIdentity = (info: ServerInfo): boolean =>
  info.status !== 'connected' && info.serverInfoName === undefined && info.version === undefined;

export const canonicalizeJson = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item));
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, nested]) => nested !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return Object.fromEntries(entries.map(([key, nested]) => [key, canonicalizeJson(nested)]));
  }
  return value;
};

export interface NormalizedRouteTool {
  name: string;
  description: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}

export const normalizeToolForComparison = (tool: Tool, serverName: string): NormalizedRouteTool => {
  const normalized: NormalizedRouteTool = {
    name: normalizeToolNameForServer(serverName, tool.name),
    description: tool.description ?? '',
    inputSchema: canonicalizeJson(tool.inputSchema ?? {}),
  };
  if (tool.outputSchema !== undefined) {
    normalized.outputSchema = canonicalizeJson(tool.outputSchema);
  }
  if (tool.annotations !== undefined) {
    normalized.annotations = canonicalizeJson(tool.annotations);
  }
  return normalized;
};

export const compareMemberAgainstPrimary = (
  primary: ServerInfo,
  member: ServerInfo,
  requireIdentical: boolean,
): { status: RouteMemberCheckStatus; reason?: string } => {
  if (member.enabled === false) {
    return { status: 'unavailable', reason: `Server '${member.name}' is disabled` };
  }
  // Reasons reach MCP callers, so they never carry the raw upstream error.
  if (!isRouteTargetReady(member)) {
    return { status: 'unavailable', reason: `Server '${member.name}' is ${member.status}` };
  }
  if (member.name === primary.name || !requireIdentical) {
    return { status: 'ok' };
  }

  // Identity is checked again after the call wakes the member.
  const compareIdentity = !hasUnknownIdentity(primary) && !hasUnknownIdentity(member);
  const primaryInfoName = primary.serverInfoName ?? '';
  const memberInfoName = member.serverInfoName ?? '';
  if (compareIdentity && primaryInfoName !== memberInfoName) {
    return {
      status: 'error',
      reason: `Server identity mismatch: expected serverInfo.name '${primaryInfoName}' but got '${memberInfoName}'`,
    };
  }

  const primaryVersion = primary.version ?? '';
  const memberVersion = member.version ?? '';
  if (compareIdentity && primaryVersion !== memberVersion) {
    return {
      status: 'error',
      reason: `Version mismatch: expected '${primaryVersion}' but got '${memberVersion}'`,
    };
  }

  const primaryTools = [...(primary.tools ?? [])]
    .map((tool) => normalizeToolForComparison(tool, primary.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const memberTools = [...(member.tools ?? [])]
    .map((tool) => normalizeToolForComparison(tool, member.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  const primaryByName = new Map(primaryTools.map((tool) => [tool.name, tool]));
  const memberByName = new Map(memberTools.map((tool) => [tool.name, tool]));

  const missing = primaryTools
    .filter((tool) => !memberByName.has(tool.name))
    .map((tool) => tool.name);
  const extra = memberTools
    .filter((tool) => !primaryByName.has(tool.name))
    .map((tool) => tool.name);

  if (missing.length > 0 || extra.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing [${missing.join(', ')}]`);
    if (extra.length > 0) parts.push(`extra [${extra.join(', ')}]`);
    return {
      status: 'error',
      reason: `Tool list mismatch: ${parts.join('; ')}`,
    };
  }

  for (const primaryTool of primaryTools) {
    const memberTool = memberByName.get(primaryTool.name)!;
    if (primaryTool.description !== memberTool.description) {
      return {
        status: 'error',
        reason: `Tool '${primaryTool.name}' description mismatch`,
      };
    }
    if (!isDeepStrictEqual(primaryTool.inputSchema, memberTool.inputSchema)) {
      return {
        status: 'error',
        reason: `Tool '${primaryTool.name}' inputSchema mismatch`,
      };
    }
    if (!isDeepStrictEqual(primaryTool.outputSchema, memberTool.outputSchema)) {
      return {
        status: 'error',
        reason: `Tool '${primaryTool.name}' outputSchema mismatch`,
      };
    }
    if (!isDeepStrictEqual(primaryTool.annotations, memberTool.annotations)) {
      return {
        status: 'error',
        reason: `Tool '${primaryTool.name}' annotations mismatch`,
      };
    }
  }

  return { status: 'ok' };
};

export const projectPrimaryToolsForRoute = (
  routeName: string,
  primary: Pick<ServerInfo, 'name' | 'tools'>,
): Tool[] => {
  const separator = getNameSeparator();
  return [...(primary.tools ?? [])]
    .map((tool) => {
      const rawName = normalizeToolNameForServer(primary.name, tool.name);
      return {
        ...tool,
        name: `${routeName}${separator}${rawName}`,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
};

export const evaluateRouteServer = (
  routeServerInfo: ServerInfo,
  allServerInfos: ServerInfo[],
  now = new Date(),
  isMemberAccessible?: (member: ServerInfo) => boolean,
): RouteValidationStatus => {
  const checkedAt = now.toISOString();
  const route = routeServerInfo.config?.route;
  if (!route) {
    const reason = `Route server '${routeServerInfo.name}' is missing route configuration`;
    const status: RouteValidationStatus = {
      status: 'error',
      primary: '',
      requireIdentical: true,
      reason,
      checkedAt,
      members: [],
    };
    routeServerInfo.status = 'disconnected';
    routeServerInfo.error = reason;
    routeServerInfo.tools = [];
    routeServerInfo.routeStatus = status;
    return status;
  }

  const requireIdentical = route.requireIdentical !== false;
  const byName = new Map(allServerInfos.map((info) => [info.name, info]));
  const primaryServer = byName.get(route.primary);
  const memberEntries = Object.entries(route.members ?? {});
  const primarySynonym = memberEntries.find(([, serverName]) => serverName === route.primary)?.[0];

  let primaryError: string | undefined;
  if (!primaryServer) {
    primaryError = `Primary server '${route.primary}' not found`;
  } else if (isMemberAccessible && !isMemberAccessible(primaryServer)) {
    primaryError = `Primary server '${route.primary}' is not accessible`;
  } else if (isRouteServerInfo(primaryServer)) {
    primaryError = `Primary server '${route.primary}' cannot be another route server`;
  } else if (primaryServer.enabled === false) {
    primaryError = `Primary server '${route.primary}' is disabled`;
  } else if (!isRouteTargetReady(primaryServer)) {
    primaryError = `Primary server '${route.primary}' is ${primaryServer.status}`;
  }

  const members: RouteMemberStatus[] = memberEntries.map(([synonym, serverName]) => {
    const isPrimary = serverName === route.primary;
    const memberInfo = byName.get(serverName);

    if (primaryError) {
      if (isPrimary) {
        return {
          synonym,
          serverName,
          isPrimary,
          status: 'unavailable',
          reason: primaryError,
          checkedAt,
        };
      }
      if (!memberInfo) {
        return {
          synonym,
          serverName,
          isPrimary,
          status: 'unavailable',
          reason: `Server '${serverName}' not found`,
          checkedAt,
        };
      }
      if (isMemberAccessible && !isMemberAccessible(memberInfo)) {
        return {
          synonym,
          serverName,
          isPrimary,
          status: 'unavailable',
          reason: `Server '${serverName}' is not accessible`,
          checkedAt,
        };
      }
      if (!isRouteTargetReady(memberInfo)) {
        return {
          synonym,
          serverName,
          isPrimary,
          status: 'unavailable',
          reason:
            memberInfo.enabled === false
              ? `Server '${serverName}' is disabled`
              : `Server '${serverName}' is ${memberInfo.status}`,
          checkedAt,
        };
      }
      return {
        synonym,
        serverName,
        isPrimary,
        status: 'error',
        reason: `Blocked by primary: ${primaryError}`,
        checkedAt,
      };
    }

    if (!memberInfo) {
      return {
        synonym,
        serverName,
        isPrimary,
        status: 'unavailable',
        reason: `Server '${serverName}' not found`,
        checkedAt,
      };
    }
    if (isMemberAccessible && !isMemberAccessible(memberInfo)) {
      return {
        synonym,
        serverName,
        isPrimary,
        status: 'unavailable',
        reason: `Server '${serverName}' is not accessible`,
        checkedAt,
      };
    }
    if (isRouteServerInfo(memberInfo)) {
      return {
        synonym,
        serverName,
        isPrimary,
        status: 'error',
        reason: `Member '${serverName}' cannot be another route server`,
        checkedAt,
      };
    }

    const comparison = compareMemberAgainstPrimary(primaryServer!, memberInfo, requireIdentical);
    return {
      synonym,
      serverName,
      isPrimary,
      status: comparison.status,
      ...(comparison.reason ? { reason: comparison.reason } : {}),
      checkedAt,
    };
  });

  if (primaryError) {
    const status: RouteValidationStatus = {
      status: 'error',
      primary: route.primary,
      ...(primarySynonym ? { primarySynonym } : {}),
      requireIdentical,
      ...(route.defaultRoute ? { defaultRoute: route.defaultRoute } : {}),
      reason: primaryError,
      checkedAt,
      members,
    };
    routeServerInfo.status = 'disconnected';
    routeServerInfo.error = primaryError;
    routeServerInfo.tools = [];
    routeServerInfo.routeStatus = status;
    return status;
  }

  const status: RouteValidationStatus = {
    status: 'ok',
    primary: route.primary,
    ...(primarySynonym ? { primarySynonym } : {}),
    requireIdentical,
    ...(route.defaultRoute ? { defaultRoute: route.defaultRoute } : {}),
    checkedAt,
    members,
  };
  routeServerInfo.status = 'connected';
  routeServerInfo.error = null;
  routeServerInfo.version = primaryServer!.version;
  routeServerInfo.serverInfoName = primaryServer!.serverInfoName;
  routeServerInfo.tools = projectPrimaryToolsForRoute(routeServerInfo.name, primaryServer!);
  routeServerInfo.routeStatus = status;
  return status;
};

export const extractRouteHeaderValue = (
  headerValue: string | string[] | undefined,
): string | undefined => {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const formatMemberStatesForCaller = (visibleMembers: RouteMemberStatus[]): string => {
  if (visibleMembers.length === 0) {
    return 'No permitted route members are available.';
  }
  const items = visibleMembers.map((member) => {
    const primaryTag = member.isPrimary ? ', primary' : '';
    const detail = member.reason ? `: ${member.reason}` : '';
    return `${member.synonym} (${member.status}${primaryTag}${detail})`;
  });
  return `Allowed X-MCP-Route values: ${items.join('; ')}.`;
};

/** Caller-facing text for a failed route. The primary is named only to callers who can see it. */
export const describeUnavailableRoute = (
  routeServerInfo: ServerInfo,
  getVisibleServerByName: (name: string) => ServerInfo | undefined,
): string => {
  const primaryName =
    routeServerInfo.routeStatus?.primary || routeServerInfo.config?.route?.primary || '';
  if (!getVisibleServerByName(primaryName)) {
    return `Route '${routeServerInfo.name}' is unavailable: its primary server is not accessible`;
  }
  const reason = routeServerInfo.routeStatus?.reason || 'primary unavailable';
  return `Route '${routeServerInfo.name}' is unavailable (primary '${primaryName}'): ${reason}`;
};

export type RouteCallResolution =
  | { ok: true; synonym: string; serverInfo: ServerInfo }
  | { ok: false; message: string };

export const resolveRouteCallTarget = (
  routeServerInfo: ServerInfo,
  headerValue: string | string[] | undefined,
  getVisibleServerByName: (name: string) => ServerInfo | undefined,
): RouteCallResolution => {
  const routeStatus = routeServerInfo.routeStatus;
  const routeConfig = routeServerInfo.config?.route;

  if (!routeConfig || !routeStatus) {
    return {
      ok: false,
      message: `Route '${routeServerInfo.name}' is not initialized.`,
    };
  }

  if (routeStatus.status !== 'ok') {
    return {
      ok: false,
      message: describeUnavailableRoute(routeServerInfo, getVisibleServerByName),
    };
  }

  const visibleMembers = routeStatus.members.filter((member) =>
    Boolean(getVisibleServerByName(member.serverName)),
  );
  const diagnostics = formatMemberStatesForCaller(visibleMembers);

  const requestedKey = extractRouteHeaderValue(headerValue) ?? routeConfig.defaultRoute;
  if (!requestedKey) {
    return {
      ok: false,
      message: `Missing required X-MCP-Route header for route '${routeServerInfo.name}'. ${diagnostics}`,
    };
  }

  const member = visibleMembers.find((entry) => entry.synonym === requestedKey);
  if (!member) {
    return {
      ok: false,
      message: `Unknown X-MCP-Route '${requestedKey}' for route '${routeServerInfo.name}'. ${diagnostics}`,
    };
  }

  if (member.status !== 'ok') {
    return {
      ok: false,
      message: `Route member '${member.synonym}' on route '${routeServerInfo.name}' is ${member.status}${member.reason ? `: ${member.reason}` : ''}. ${diagnostics}`,
    };
  }

  const targetServerInfo = getVisibleServerByName(member.serverName);
  if (!targetServerInfo || !isRouteTargetReady(targetServerInfo)) {
    return {
      ok: false,
      message: `Route member '${member.synonym}' on route '${routeServerInfo.name}' is currently unavailable. ${diagnostics}`,
    };
  }

  return {
    ok: true,
    synonym: member.synonym,
    serverInfo: targetServerInfo,
  };
};
