import type { ServerConfig } from '../types/index.js';
import type { ServerConfigWithName } from '../dao/ServerDao.js';
import { authorizationService } from './authorizationService.js';

type Principal = Parameters<typeof authorizationService.can>[2];

/** Whether `config` declares a route, with or without an explicit `type`. */
export const isRouteDefinition = (config: unknown): boolean => {
  const { type, route } = (config ?? {}) as Partial<ServerConfig>;
  return type === 'route' || (!type && Boolean(route));
};

/**
 * Order in which to create several servers: routes last, because the servers
 * they refer to may be part of the same request. Otherwise the order is kept.
 */
export const routesLast = <T>(items: T[], getConfig: (item: T) => unknown): T[] => [
  ...items.filter((item) => !isRouteDefinition(getConfig(item))),
  ...items.filter((item) => isRouteDefinition(getConfig(item))),
];

/** Why the members of a route cannot be used by `principal`, or null if they can. */
export const getRouteReferenceError = (
  serverName: string,
  config: ServerConfig,
  servers: ServerConfigWithName[],
  principal?: Principal,
): string | null => {
  if (!config.route) {
    return 'Route configuration is required for route server type';
  }
  const byName = new Map(servers.map((entry) => [entry.name, entry]));
  for (const [synonym, targetName] of Object.entries(config.route.members)) {
    if (targetName === serverName) {
      return `Route member '${synonym}' cannot reference the route server '${serverName}' itself`;
    }
    const existing = byName.get(targetName);
    if (!existing || !authorizationService.can('server.discover', existing, principal)) {
      return `Route member '${synonym}' references server '${targetName}' which is not found or not accessible`;
    }
    if (existing.type === 'route') {
      return `Route member '${synonym}' cannot reference another route server '${targetName}'`;
    }
  }
  return null;
};
