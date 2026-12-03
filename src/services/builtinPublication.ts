import { getGroupDao } from '../dao/DaoFactory.js';
import { resolvePublicationGroup } from './publicationGroup.js';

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
