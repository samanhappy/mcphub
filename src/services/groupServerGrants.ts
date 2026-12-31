import { getServerDao, getUserDao } from '../dao/index.js';
import type { ServerConfigWithName } from '../dao/ServerDao.js';
import type { IGroup, IUser } from '../types/index.js';
import { getGroupLookupName } from '../utils/mcpRouteNames.js';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import { findRouteGroup } from '../utils/routeGroup.js';
import { summarizeErrorForLogging } from '../utils/serialization.js';
import { logger } from '../utils/logger.js';
import { RequestContextService } from './requestContextService.js';
import { getDataService } from './services.js';

const GRANT_MEMO_PREFIX = 'group-server-grants:';

export const getGroupServerNames = (group: IGroup): string[] => {
  const names = (group.servers || [])
    .map((entry) => (typeof entry === 'string' ? entry : entry.name))
    .map((name) => name?.trim())
    .filter((name): name is string => Boolean(name));
  return [...new Set(names)];
};

/**
 * Whether the current request targets this exact MCP group on a group data-plane route.
 * Dashboard, OpenAPI and direct-server requests never qualify.
 */
export const isActiveGroupRouteForGroup = (group: IGroup): boolean => {
  const contextService = RequestContextService.getInstance();
  const context = contextService.getRequestContext();
  if (!context) return false;
  const routeKind = context.routeKind;
  if (routeKind !== undefined && routeKind !== 'mcp_group' && routeKind !== 'mcp_smart') {
    return false;
  }
  const target = getGroupLookupName(context.group);
  return Boolean(target && (target === group.id || target === group.name));
};

/**
 * Group grants active for the current request route, after verifying the caller
 * may use that group. Used by replica mode to include granted runtimes in the
 * request-scoped pool.
 */
export const resolveActiveGroupGrantedServerNames = async (
  user?: IUser,
): Promise<ReadonlySet<string>> => {
  const context = RequestContextService.getInstance().getRequestContext();
  if (!context) return new Set();
  const target = getGroupLookupName(context.group);
  if (!target) return new Set();
  const group = await findRouteGroup(target);
  if (!group || !isActiveGroupRouteForGroup(group)) return new Set();
  if (!canAccessGroupRoute(group, user)) return new Set();
  return resolveGroupGrantedServerNames(group);
};

/**
 * Group grants for an MCP group route descriptor, where a legacy transport may
 * not have a request context yet. Callers must only pass an MCP route's group.
 */
export const resolveGroupGrantedServerNamesForRoute = async (
  groupTarget: string | undefined,
): Promise<ReadonlySet<string>> => {
  const target = getGroupLookupName(groupTarget);
  if (!target) return new Set();
  const group = await findRouteGroup(target);
  if (!group || !canAccessGroupRoute(group)) return new Set();
  return resolveGroupGrantedServerNames(group);
};

const ownerHasDirectServerAccess = (server: ServerConfigWithName, owner: IUser): boolean =>
  owner.isAdmin === true || getDataService().filterData([server], owner).length > 0;

/**
 * Servers a group may expose beyond direct visibility. The returned grant is
 * active only while the server opts in and the group owner still has direct
 * access to that server. Missing, disabled or malformed owners fail closed.
 */
export const resolveGroupGrantedServerNames = async (
  group: IGroup,
): Promise<ReadonlySet<string>> => {
  const contextService = RequestContextService.getInstance();
  const memo = contextService.getAuthorizationMemo();
  const memoKey = `${GRANT_MEMO_PREFIX}${group.id}`;
  const cached = memo?.get(memoKey);
  if (cached instanceof Promise) {
    return cached as Promise<ReadonlySet<string>>;
  }

  const resolve = async (): Promise<ReadonlySet<string>> => {
    const result = new Set<string>();
    try {
      const groupServers = getGroupServerNames(group);
      if (groupServers.length === 0) return result;

      const ownerName = group.owner?.trim() || 'admin';
      const owner = await getUserDao().findByUsername(ownerName);
      if (!owner || owner.disabled) return result;

      const servers = await getServerDao().findAll();
      const byName = new Map(servers.map((server) => [server.name, server]));
      for (const serverName of groupServers) {
        const server = byName.get(serverName);
        if (!server || server.enabled === false || server.allowGroupGrants !== true) continue;
        if (ownerHasDirectServerAccess(server, owner)) {
          result.add(serverName);
        }
      }
    } catch (error) {
      logger.warn('Failed to resolve group server grants:', summarizeErrorForLogging(error));
      return new Set();
    }
    return result;
  };

  const promise = resolve();
  memo?.set(memoKey, promise);
  return promise;
};
