import type { IUser } from '../../types/index.js';
import { RequestContextService } from '../requestContextService.js';
import { UserContextService } from '../userContextService.js';
import type {
  AuthMethod,
  AuthorizationCredentialBoundary,
  AuthorizationPrincipal,
  AuthorizationResource,
  AuthorizationRouteKind,
  AuthorizationSubject,
  VerifiedActor,
} from './types.js';

export type PrincipalLike = Pick<IUser, 'username' | 'userGroups'> & {
  id?: string;
  isAdmin?: boolean;
  allowStdioInstall?: boolean;
  credentialEligible?: boolean;
};

export interface ResolveSubjectOptions {
  /**
   * Principal resolution semantics:
   * - `undefined`: fall back to the ambient `UserContextService` user
   * - `null`: explicitly anonymous (never inherits ambient user context)
   * - object: use that exact principal
   */
  principal?: PrincipalLike | null;
  authMethod?: AuthMethod;
  actor?: VerifiedActor;
  delegatedForUserId?: string;
}

const inferAuthMethod = (
  principal: PrincipalLike | null | undefined,
  requestContext: ReturnType<RequestContextService['getRequestContext']>,
): AuthMethod => {
  if (requestContext?.authMethod) {
    return requestContext.authMethod;
  }
  if (requestContext?.hostedAuth) {
    return 'hosted_key';
  }
  if (requestContext?.keyKind === 'user') {
    return 'bearer_key_user';
  }
  if (requestContext?.keyKind === 'system') {
    return 'bearer_key_system';
  }
  if (requestContext?.keyName === 'Forward auth') {
    return 'forward_auth';
  }
  if (requestContext?.keyName === 'OAuth') {
    return 'oauth_server';
  }
  if (principal?.username) {
    return 'dashboard_jwt';
  }
  return 'anonymous';
};

const toAuthorizationPrincipal = (
  principal: PrincipalLike | null | undefined,
): AuthorizationPrincipal | undefined => {
  if (!principal?.username) {
    return undefined;
  }
  return {
    ...(principal.id ? { userId: principal.id } : {}),
    username: principal.username,
    isAdmin: Boolean(principal.isAdmin),
    ...(principal.allowStdioInstall ? { allowStdioInstall: true } : {}),
    userGroups: Array.isArray(principal.userGroups) ? [...principal.userGroups] : [],
    credentialEligible: principal.credentialEligible !== false,
  };
};

const toCredentialBoundary = (
  requestContext: ReturnType<RequestContextService['getRequestContext']>,
  actor?: VerifiedActor,
): AuthorizationCredentialBoundary | undefined => {
  if (!requestContext && !actor?.scopes?.length) {
    return undefined;
  }
  const keyId = requestContext?.keyId;
  const keyName = requestContext?.keyName;
  const keyKind = requestContext?.keyKind;
  const excludedServerNames = requestContext?.excludedServers?.length
    ? [...requestContext.excludedServers]
    : undefined;
  const tokenScopes = actor?.scopes?.length ? [...actor.scopes] : undefined;

  if (!keyId && !keyName && !keyKind && !excludedServerNames && !tokenScopes) {
    return undefined;
  }

  return {
    ...(keyId ? { keyId } : {}),
    ...(keyName ? { keyName } : {}),
    ...(keyKind ? { keyKind } : {}),
    ...(excludedServerNames ? { excludedServerNames } : {}),
    ...(tokenScopes ? { tokenScopes } : {}),
  };
};

export const resolveAuthorizationSubject = (
  options?: ResolveSubjectOptions,
): AuthorizationSubject => {
  const userContext = UserContextService.getInstance();
  const resolvedPrincipal =
    options?.principal === undefined
      ? (userContext?.getCurrentUser?.() ?? null)
      : options.principal;

  const requestContextService = RequestContextService.getInstance();
  const requestContext = requestContextService?.getRequestContext?.() ?? null;
  const isExplicitlyAnonymous = options?.principal === null;

  const principal = toAuthorizationPrincipal(resolvedPrincipal);
  const actor = isExplicitlyAnonymous
    ? undefined
    : (options?.actor ?? requestContext?.verifiedActor);
  const authMethod = isExplicitlyAnonymous
    ? (options?.authMethod ?? 'anonymous')
    : (options?.authMethod ?? inferAuthMethod(resolvedPrincipal, requestContext));
  const credential = isExplicitlyAnonymous
    ? undefined
    : toCredentialBoundary(requestContext, actor);

  return {
    authMethod,
    ...(principal ? { principal } : {}),
    ...(actor ? { actor } : {}),
    ...(credential ? { credential } : {}),
    ...(options?.delegatedForUserId ? { delegatedForUserId: options.delegatedForUserId } : {}),
  };
};

export const resolveAuthorizationRouteKind = (
  route?: string,
  resolvedGroupId?: string,
  fallback?: AuthorizationRouteKind,
): AuthorizationRouteKind => {
  if (fallback) {
    return fallback;
  }
  const requestContext = RequestContextService.getInstance()?.getRequestContext?.();
  if (requestContext?.routeKind) {
    return requestContext.routeKind;
  }
  if (!route) {
    return resolvedGroupId ? 'mcp_group' : 'mcp_global';
  }
  if (route === '$smart' || route.startsWith('$smart/')) {
    return 'mcp_smart';
  }
  return resolvedGroupId ? 'mcp_group' : 'mcp_server';
};

export const buildServerAuthorizationResource = (server: {
  id?: string;
  name?: string;
  owner?: string;
  visibility?: AuthorizationResource['legacy'] extends infer L
    ? L extends { visibility?: infer V }
      ? V
      : never
    : never;
  sharedWithUsers?: readonly string[];
  sharedWithUserGroups?: readonly string[];
}): AuthorizationResource => ({
  type: 'server',
  ...(server.id ? { id: server.id, serverId: server.id } : {}),
  ...(server.name ? { name: server.name, serverName: server.name } : {}),
  legacy: {
    owner: server.owner,
    visibility: server.visibility,
    sharedWithUsers: server.sharedWithUsers,
    sharedWithUserGroups: server.sharedWithUserGroups,
  },
});
