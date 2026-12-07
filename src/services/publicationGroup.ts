import { getBearerKeyDao, getGroupDao, getSystemConfigDao } from '../dao/DaoFactory.js';
import type { BearerKey, IGroup } from '../types/index.js';
import { getBearerTokenFromHeaders } from '../utils/bearerAuth.js';
import { isBearerKeyExpired } from '../utils/bearerKeyExpiry.js';
import { bearerKeyMatches } from '../utils/bearerKeyToken.js';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import { keyHasGroupGrant } from '../utils/groupKeyScope.js';
import { getGroupLookupName } from '../utils/mcpRouteNames.js';
import { getMcpRequestGroup } from '../utils/mcpRequestGroup.js';
import { logger } from '../utils/logger.js';
import { RequestContextService } from './requestContextService.js';
import { UserContextService } from './userContextService.js';

const BEARER_KEY_MEMO_KEY = 'publication:bearerKey';

const findRouteGroup = async (routeGroup?: string): Promise<IGroup | null> => {
  const target = getGroupLookupName(routeGroup ?? getMcpRequestGroup());
  if (!target) return null;
  const dao = getGroupDao();
  return (
    (await dao.findByName(target)) ??
    (/^[a-f0-9-]{36}$/i.test(target) ? await dao.findById(target) : null)
  );
};

const requiresUserForVisibility = (group: IGroup): boolean =>
  group.visibility === 'private' || group.visibility === 'group';

/**
 * The bearer key behind the current request, or null when the caller presented none.
 * A key that failed its scope check while bearer auth is disabled is dropped from the
 * request context, so the presented token is matched again to keep the grant check
 * from treating a rejected key as an unrestricted caller.
 */
const loadCallerKey = async (): Promise<BearerKey | null> => {
  const contextService = RequestContextService.getInstance();
  const memo = contextService.getAuthorizationMemo();
  if (memo?.has(BEARER_KEY_MEMO_KEY)) {
    return memo.get(BEARER_KEY_MEMO_KEY) as BearerKey | null;
  }

  const context = contextService.getRequestContext();
  const dao = getBearerKeyDao();
  let key: BearerKey | null = null;
  if (context?.keyId) {
    key = (await dao.findById(context.keyId)) ?? null;
  } else if (context?.headers) {
    const token = getBearerTokenFromHeaders(context.headers, await getSystemConfigDao().get());
    if (token) {
      const enabledKeys = await dao.findEnabled();
      key =
        enabledKeys.find(
          (candidate) => !isBearerKeyExpired(candidate) && bearerKeyMatches(candidate, token),
        ) ?? null;
    }
  }

  memo?.set(BEARER_KEY_MEMO_KEY, key);
  return key;
};

/**
 * The group behind the current route for callers that hold no bearer key. Session,
 * OAuth and forward-auth callers are admitted by route authorization, which stays
 * their whole grant; a userless caller keeps needing a user for non-public groups.
 */
export async function resolveRouteGroup(routeGroup?: string): Promise<IGroup | null> {
  const group = await findRouteGroup(routeGroup);
  if (!group) return null;
  const user = UserContextService.getInstance().getCurrentUser();
  if (requiresUserForVisibility(group) && !user) return null;
  if (!canAccessGroupRoute(group, user ?? undefined)) return null;
  return group;
}

/**
 * The group whose published content the current caller may read. A bearer key must
 * name the group itself: reaching the route through server containment alone does not
 * extend to content published to the group (#1673).
 */
export async function resolvePublicationGroup(routeGroup?: string): Promise<IGroup | null> {
  const group = await findRouteGroup(routeGroup);
  if (!group) return null;
  const user = UserContextService.getInstance().getCurrentUser();
  if (!canAccessGroupRoute(group, user ?? undefined)) return null;

  const context = RequestContextService.getInstance().getRequestContext();
  // Hosted keys bypass local key scoping, so route authorization is their whole grant.
  if (context?.hostedAuth || context?.authMethod === 'hosted_key') return group;

  try {
    const key = await loadCallerKey();
    if (key) return keyHasGroupGrant(key, group) ? group : null;
  } catch (error) {
    logger.warn('Failed to resolve the caller bearer key for group publications:', error);
    return null;
  }

  if (requiresUserForVisibility(group) && !user) return null;
  return group;
}
