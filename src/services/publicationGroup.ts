import { getBearerKeyDao, getGroupDao } from '../dao/DaoFactory.js';
import type { BearerKey, IGroup } from '../types/index.js';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import { keyHasGroupGrant } from '../utils/groupKeyScope.js';
import { getGroupLookupName } from '../utils/mcpRouteNames.js';
import { getMcpRequestGroup } from '../utils/mcpRequestGroup.js';
import { logger } from '../utils/logger.js';
import { RequestContextService } from './requestContextService.js';
import { UserContextService } from './userContextService.js';

const BEARER_KEY_MEMO_KEY = 'publication:bearerKey';

const loadCallerKey = async (): Promise<BearerKey | null> => {
  const contextService = RequestContextService.getInstance();
  const memo = contextService.getAuthorizationMemo();
  if (memo?.has(BEARER_KEY_MEMO_KEY)) {
    return memo.get(BEARER_KEY_MEMO_KEY) as BearerKey | null;
  }
  const keyId = contextService.getRequestContext()?.keyId;
  const key = keyId ? ((await getBearerKeyDao().findById(keyId)) ?? null) : null;
  memo?.set(BEARER_KEY_MEMO_KEY, key);
  return key;
};

/**
 * Session, OAuth and forward-auth callers carry no bearer key, so the route
 * authorization that admitted the request is their whole grant. A bearer key must
 * name the group itself: reaching the route through server containment alone does
 * not extend to content published to the group (#1673).
 */
const callerHasGroupGrant = async (group: IGroup): Promise<boolean> => {
  const keyId = RequestContextService.getInstance().getRequestContext()?.keyId;
  if (!keyId) return true;
  try {
    const key = await loadCallerKey();
    return key ? keyHasGroupGrant(key, group) : false;
  } catch (error) {
    logger.warn('Failed to resolve the caller bearer key for group publications:', error);
    return false;
  }
};

export async function resolvePublicationGroup(routeGroup?: string): Promise<IGroup | null> {
  const target = getGroupLookupName(routeGroup ?? getMcpRequestGroup());
  if (!target) return null;
  const dao = getGroupDao();
  const group =
    (await dao.findByName(target)) ??
    (/^[a-f0-9-]{36}$/i.test(target) ? await dao.findById(target) : null);
  if (!group) return null;
  const user = UserContextService.getInstance().getCurrentUser();
  if (!canAccessGroupRoute(group, user ?? undefined)) return null;
  if (!(await callerHasGroupGrant(group))) return null;
  return group;
}
