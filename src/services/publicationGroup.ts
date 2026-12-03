import { getGroupDao } from '../dao/DaoFactory.js';
import type { IGroup } from '../types/index.js';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import { getGroupLookupName } from '../utils/mcpRouteNames.js';
import { getMcpRequestGroup } from '../utils/mcpRequestGroup.js';
import { UserContextService } from './userContextService.js';

export async function resolvePublicationGroup(routeGroup?: string): Promise<IGroup | null> {
  const target = getGroupLookupName(routeGroup ?? getMcpRequestGroup());
  if (!target) return null;
  const dao = getGroupDao();
  const group =
    (await dao.findByName(target)) ??
    (/^[a-f0-9-]{36}$/i.test(target) ? await dao.findById(target) : null);
  const user = UserContextService.getInstance().getCurrentUser();
  if (
    !group ||
    ((group.visibility === 'private' || group.visibility === 'group') && !user) ||
    !canAccessGroupRoute(group, user ?? undefined)
  ) {
    return null;
  }
  return group;
}
