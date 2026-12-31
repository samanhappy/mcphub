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

// Fields the server card renders while collapsed, so a hit here is visible to the
// user. Tool names are deliberately excluded: a card with many tools would
// otherwise match almost any short fragment without showing why (#2123).
const buildVisibleHaystack = (server: Server) =>
  (
    server.name +
    ' ' +
    (server.config?.description || '') +
    ' ' +
    getServerTagList(server).join(' ')
  ).toLowerCase();

export const matchesVisibleServerFields = (server: Server, search = ''): boolean => {
  const query = search.trim().toLowerCase();
  if (!query) return false;
  return buildVisibleHaystack(server).includes(query);
};

// Tool names that contain the query. Collapsed cards do not render them, so the
// card uses this list to explain why a server matched (#2123).
export const getToolSearchMatches = (server: Server, search = ''): string[] => {
  const query = search.trim().toLowerCase();
  if (!query) return [];

  return (server.tools ?? [])
    .map((tool) => tool.name)
    .filter((name) => typeof name === 'string' && name.toLowerCase().includes(query));
};

export const filterServers = (
  servers: Server[],
  filter: ServerFilter,
  search = '',
  tag = '',
): Server[] => {
  const query = search.trim().toLowerCase();

  const matched = servers.filter((server) => {
    if (filter === 'online' && !isOnline(server)) return false;
    if (filter === 'requestScoped' && !isRequestScoped(server)) return false;
    if (filter === 'issues' && !hasIssue(server)) return false;
    if (filter === 'disabled' && server.enabled !== false) return false;
    if (!serverHasTag(server, tag)) return false;
    if (!query) return true;

    return (
      buildVisibleHaystack(server).includes(query) || getToolSearchMatches(server, query).length > 0
    );
  });

  if (!query) return matched;

  // Tool-name-only hits are still reachable (the search box advertises tool
  // search), but they are ranked below servers whose visible fields match, so a
  // name query no longer buries its real hit under unrelated servers (#2123).
  // Each server is ranked once, and `Array.prototype.sort` is stable, so every
  // tier keeps the incoming order.
  const ranked = new Set(matched.filter((server) => matchesVisibleServerFields(server, query)));
  return matched.sort((a, b) => Number(!ranked.has(a)) - Number(!ranked.has(b)));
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
