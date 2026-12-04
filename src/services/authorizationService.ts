import { IUser, ServerVisibility } from '../types/index.js';
import {
  authorizationEngine,
  buildServerAuthorizationResource,
  resolveAuthorizationSubject,
  type AuthorizationContext,
  type AuthorizationDecision,
} from './authorization/index.js';
import { RequestContextService } from './requestContextService.js';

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
