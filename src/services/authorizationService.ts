import { IUser, ServerVisibility } from '../types/index.js';
import {
  authorizationEngine,
  buildServerAuthorizationResource,
  resolveAuthorizationSubject,
  type AuthorizationContext,
  type AuthorizationDecision,
} from './authorization/index.js';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import { getGroupLookupName } from '../utils/mcpRouteNames.js';
import { findRouteGroup, isGroupRouteEnabled } from '../utils/routeGroup.js';
import {
  isActiveGroupRouteForGroup,
  resolveGroupGrantedServerNames,
} from './groupServerGrants.js';
import { RequestContextService } from './requestContextService.js';
import { UserContextService } from './userContextService.js';

// Phase 1 authorization boundary for issue #1036: server usage
// (discover/invoke) is a separate decision from configuration disclosure
// (config.read/manage). Discover/invoke delegate to the same visibility rules
// that gate runtime tool routing (DataService.filterData), so there is a single
// source of truth for who can see a server.
export type ServerAuthorizationAction =
  | 'server.discover'
  | 'server.invoke'
  | 'server.config.read'
  | 'server.manage';

// Minimal structural shape needed to authorize a server. Compatible with
// ServerConfig, ServerInfo and DAO server records.
export interface AuthorizableServer {
  id?: string;
  name?: string;
  owner?: string;
  visibility?: ServerVisibility;
  sharedWithUsers?: string[];
  sharedWithUserGroups?: string[];
}

export type RequestPrincipal = Pick<IUser, 'username' | 'userGroups'> & {
  id?: string;
  isAdmin?: boolean;
  allowStdioInstall?: boolean;
  credentialEligible?: boolean;
};

const buildServerRequest = (
  action: ServerAuthorizationAction,
  server: AuthorizableServer,
  principal?: RequestPrincipal | null,
  context?: Partial<AuthorizationContext>,
) => {
  const requestContextService = RequestContextService.getInstance?.();
  const ambientRouteKind = requestContextService?.getRouteKind?.();
  const ambientGroup = requestContextService?.getGroupContext?.();
  const inferredRouteKind =
    ambientRouteKind ??
    (ambientGroup
      ? ambientGroup === '$smart' || ambientGroup.startsWith('$smart/')
        ? 'mcp_smart'
        : 'mcp_group'
      : 'dashboard_api');
  const routeKind = context?.routeKind ?? inferredRouteKind;
  return {
    subject: resolveAuthorizationSubject({ principal }),
    action,
    resource: buildServerAuthorizationResource(server),
    context: {
      routeKind,
      ...(context?.routeGroupId ? { routeGroupId: context.routeGroupId } : {}),
      ...(context?.groupGrant ? { groupGrant: context.groupGrant } : {}),
      ...(context?.potential !== undefined ? { potential: context.potential } : {}),
      ...(context?.correlationId ? { correlationId: context.correlationId } : {}),
      ...(context?.memo ? { memo: context.memo } : {}),
    },
  };
};

export class AuthorizationService {
  can(
    action: ServerAuthorizationAction,
    server: AuthorizableServer,
    principal?: RequestPrincipal | null,
  ): boolean {
    return authorizationEngine.evaluateSync(buildServerRequest(action, server, principal)).allowed;
  }

  evaluate(
    action: ServerAuthorizationAction,
    server: AuthorizableServer,
    principal?: RequestPrincipal | null,
    context?: Partial<AuthorizationContext>,
  ): Promise<AuthorizationDecision> {
    return authorizationEngine.evaluate(buildServerRequest(action, server, principal, context));
  }

  /**
   * Data-plane server access check with route-scoped group grants. Direct access is
   * evaluated first and unchanged. A group grant applies only on the matching group
   * route for the current authenticated principal; the normal authorization engine
   * still makes the final decision, so custom evaluators are never bypassed.
   */
  async canAccessServer(
    action: ServerAuthorizationAction,
    server: AuthorizableServer,
    principal?: RequestPrincipal | null,
  ): Promise<boolean> {
    if (this.can(action, server, principal)) return true;
    if (action !== 'server.discover' && action !== 'server.invoke') return false;
    if (!principal?.username || !server.name) return false;

    const contextService = RequestContextService.getInstance();
    const context = contextService.getRequestContext();
    if (!context) return false;
    const routeKind = context.routeKind;
    if (routeKind !== undefined && routeKind !== 'mcp_group' && routeKind !== 'mcp_smart') {
      return false;
    }

    const currentUser = UserContextService.getInstance().getCurrentUser();
    if (!currentUser || currentUser.disabled || currentUser.username !== principal.username) {
      return false;
    }

    const target = getGroupLookupName(context.group);
    if (!target) return false;
    const group = await findRouteGroup(target);
    if (!group || !isActiveGroupRouteForGroup(group)) return false;
    if (!canAccessGroupRoute(group, currentUser)) return false;
    if (!(await isGroupRouteEnabled(group, target))) return false;

    const excluded = contextService.getBearerKeyExclusions();
    if (excluded?.includes(server.name)) return false;

    const granted = await resolveGroupGrantedServerNames(group);
    if (!granted.has(server.name)) return false;

    const decision = await this.evaluate(action, server, principal, {
      groupGrant: { groupId: group.id, serverName: server.name },
    });
    return decision.allowed;
  }

  async canAsync(
    action: ServerAuthorizationAction,
    server: AuthorizableServer,
    principal?: RequestPrincipal | null,
    context?: Partial<AuthorizationContext>,
  ): Promise<boolean> {
    const decision = await this.evaluate(action, server, principal, context);
    return decision.allowed;
  }
}

export const authorizationService = new AuthorizationService();
