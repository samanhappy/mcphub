import { getGroupDao } from '../dao/DaoFactory.js';
import type { IUser } from '../types/index.js';
import { resolvePublicationGroup } from './publicationGroup.js';
import { RequestContextService } from './requestContextService.js';
import { getDataService } from './services.js';

export interface BuiltinReadableItem {
  enabled?: boolean;
  groupIds?: string[] | null;
}

export async function validPublicationGroups(ids: unknown): Promise<boolean> {
  if (ids == null) return true;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && id.length > 0))
    return false;
  if (new Set(ids).size !== ids.length) return false;
  if (ids.length === 0) return true;
  const knownIds = new Set((await getGroupDao().findAll()).map((group) => group.id));
  return ids.every((id) => knownIds.has(id));
}

export async function filterBuiltinPublication<T extends { groupIds?: string[] | null }>(
  items: T[],
  route: string,
  server?: string,
): Promise<T[]> {
  if (RequestContextService.getInstance().getRequestContext()?.personalKeyServerScope) return [];
  if (!items.some((item) => item.groupIds != null)) return items;
  const group = route && !server ? await resolvePublicationGroup(route) : null;
  return items.filter(
    (item) =>
      item.groupIds == null ||
      (group && Array.isArray(item.groupIds) && item.groupIds.includes(group.id)),
  );
}

export async function isPublishedBuiltin(
  item: { enabled?: boolean; groupIds?: string[] | null } | null,
  group: string,
  server?: string,
): Promise<boolean> {
  return (
    !!item &&
    item.enabled !== false &&
    (await filterBuiltinPublication([item], group, server)).length > 0
  );
}

/**
 * Filter built-in prompts/resources for Dashboard API reads:
 * - Administrators see all items (including disabled, unpublished, and private-group items).
 * - Non-admin users see only enabled items published globally (`groupIds == null`)
 *   or published to at least one group visible to them, with non-visible group IDs
 *   stripped from the returned `groupIds` list.
 * - Missing/anonymous principals fail closed.
 */
export async function filterVisibleBuiltinItems<T extends BuiltinReadableItem>(
  items: T[],
  user?: IUser | null,
): Promise<T[]> {
  if (user?.isAdmin) {
    return items;
  }
  if (!user?.username) {
    return [];
  }

  const needsGroupLookup = items.some(
    (item) => item.enabled !== false && Array.isArray(item.groupIds) && item.groupIds.length > 0,
  );
  const visibleGroupIds = needsGroupLookup
    ? new Set(
        getDataService()
          .filterData(await getGroupDao().findAll(), user)
          .map((group) => group.id),
      )
    : new Set<string>();

  const result: T[] = [];
  for (const item of items) {
    if (item.enabled === false) {
      continue;
    }
    if (item.groupIds == null) {
      result.push(item);
      continue;
    }
    if (!Array.isArray(item.groupIds) || item.groupIds.length === 0) {
      continue;
    }
    const visibleIds = item.groupIds.filter((groupId) => visibleGroupIds.has(groupId));
    if (visibleIds.length === 0) {
      continue;
    }
    result.push({
      ...item,
      groupIds: visibleIds,
    });
  }
  return result;
}

export async function presentVisibleBuiltinItem<T extends BuiltinReadableItem>(
  item: T | null | undefined,
  user?: IUser | null,
): Promise<T | null> {
  if (!item) {
    return null;
  }
  const visible = await filterVisibleBuiltinItems([item], user);
  return visible[0] ?? null;
}
