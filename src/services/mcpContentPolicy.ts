import { isOverleafPrincipal } from './overleafBoundary.js';
import { UserContextService } from './userContextService.js';
import { getServerDao, type ServerConfigWithName } from '../dao/index.js';
import {
  authorizationEngine,
  hasRegisteredAuthorizationEvaluators,
  resolveAuthorizationRouteKind,
  resolveAuthorizationSubject,
  type AuthorizationRequest,
} from './authorization/index.js';
import { resolveRouteGroup } from './publicationGroup.js';
import { RequestContextService } from './requestContextService.js';

export type ContentAction =
  | 'prompt.discover'
  | 'prompt.get'
  | 'resource.discover'
  | 'resource.read';

type ContentTarget = { name?: string; serverName?: string; id?: string };

export const getContentPolicy = async (route?: string) => {
  const active = hasRegisteredAuthorizationEvaluators() || isOverleafPrincipal(UserContextService.getInstance().getCurrentUser());
  const group = active ? await resolveRouteGroup(route) : null;
  const memo =
    RequestContextService.getInstance()?.getAuthorizationMemo?.() ?? new Map<string, unknown>();
  let servers: Promise<ServerConfigWithName[]> | undefined;

  const buildRequest = async (
    action: ContentAction,
    target: ContentTarget,
    potential = false,
  ): Promise<AuthorizationRequest> => {
    if (target.serverName) servers ??= getServerDao().findAll();
    const server = target.serverName
      ? (await servers!).find((item) => item.name === target.serverName)
      : undefined;
    return {
      action,
      subject: resolveAuthorizationSubject(),
      resource: {
        type: action.startsWith('prompt.') ? 'prompt' : 'resource',
        ...target,
        ...(server?.id ? { serverId: server.id } : {}),
        ...(group?.id ? { groupId: group.id } : {}),
      },
      context: {
        routeKind: resolveAuthorizationRouteKind(route, group?.id),
        ...(group?.id ? { routeGroupId: group.id } : {}),
        potential,
        memo,
      },
    };
  };

  const authorize = async (action: ContentAction, target: ContentTarget, potential = false) =>
    !active ||
    (await authorizationEngine.evaluate(await buildRequest(action, target, potential))).allowed;

  const filter = async <T>(
    action: ContentAction,
    items: T[],
    target: (item: T) => ContentTarget,
  ): Promise<T[]> => {
    if (!active || items.length === 0) return items;
    const requests = await Promise.all(items.map((item) => buildRequest(action, target(item))));
    const decisions = await authorizationEngine.evaluateBatch(requests);
    return items.filter((_, index) => decisions[index]?.allowed === true);
  };

  return { active, authorize, filter };
};
