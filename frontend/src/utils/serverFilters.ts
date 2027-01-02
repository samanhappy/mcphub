import { Server } from '@/types';
import { getServerTagList, serverHasTag } from './serverTags';

export type ServerFilter = 'all' | 'online' | 'requestScoped' | 'issues' | 'disabled';

export interface ServerPageInfo {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

const isOnline = (server: Server) => !server.requestScoped && server.status === 'connected';
const isRequestScoped = (server: Server) => server.requestScoped === true && server.enabled !== false;
const hasIssue = (server: Server) =>
  !server.requestScoped && server.status !== 'connected' && server.enabled !== false;

export const getServerFilterCounts = (servers: Server[]) => ({
  all: servers.length,
  online: servers.filter(isOnline).length,
  requestScoped: servers.filter(isRequestScoped).length,
  issues: servers.filter(hasIssue).length,
  disabled: servers.filter((server) => server.enabled === false).length,
});

export const getGroupServerOptions = (
  servers: readonly Server[],
  configuredNames: ReadonlySet<string>,
): Server[] =>
  servers
    .filter((server) => server.enabled !== false || configuredNames.has(server.name))
    .sort(
      (left, right) =>
        left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }) ||
        (left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
    );

export const filterServers = (
  servers: Server[],
  filter: ServerFilter,
  search = '',
  tag = '',
): Server[] => {
  const query = search.trim().toLowerCase();

  return servers.filter((server) => {
    if (filter === 'online' && !isOnline(server)) return false;
    if (filter === 'requestScoped' && !isRequestScoped(server)) return false;
    if (filter === 'issues' && !hasIssue(server)) return false;
    if (filter === 'disabled' && server.enabled !== false) return false;
    if (!serverHasTag(server, tag)) return false;
    if (!query) return true;

    const haystack = (
      server.name +
      ' ' +
      (server.config?.description || '') +
      ' ' +
      getServerTagList(server).join(' ') +
      ' ' +
      (server.tools?.map((tool) => tool.name).join(' ') || '')
    ).toLowerCase();

    return haystack.includes(query);
  });
};

// Filters the full server list then paginates the filtered result client-side.
// Filtering must run against the complete list, not a single pagination page, so
// that servers on other pages remain reachable when a status filter is active.
export const selectServerPage = (
  allServers: Server[],
  filter: ServerFilter,
  search: string,
  page: number,
  limit: number,
  tag = '',
): { servers: Server[]; pagination: ServerPageInfo } => {
  const filtered = filterServers(allServers, filter, search, tag);
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = (safePage - 1) * limit;

  return {
    servers: filtered.slice(start, start + limit),
    pagination: {
      page: safePage,
      limit,
      total,
      totalPages,
      hasNextPage: safePage < totalPages,
      hasPrevPage: safePage > 1,
    },
  };
};
