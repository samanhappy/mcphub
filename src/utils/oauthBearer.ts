import { resolveUserSession } from './userSession.js';
import { isOAuthServerEnabled } from '../services/oauthServerService.js';
import { getToken as getOAuthStoredToken } from '../models/OAuth.js';
import { IUser, SystemConfig } from '../types/index.js';
import type { VerifiedActor } from '../services/authorization/types.js';
import { oauthAccessTokenMatches } from './oauthCredentialHash.js';
import { getBearerTokenFromHeaders, parseBearerAuthorization } from './bearerAuth.js';

export interface ResolvedOAuthAuth {
  user: IUser;
  actor?: VerifiedActor;
}

const verifiedOAuthActors = new WeakMap<IUser, VerifiedActor>();

/**
 * Retrieve the verified OAuth client actor associated with a user object
 * returned by `resolveOAuthUserFromToken` without adding enumerable properties.
 */
export const getVerifiedOAuthActorForUser = (user?: IUser | null): VerifiedActor | undefined =>
  user ? verifiedOAuthActors.get(user) : undefined;

const parseOAuthScopes = (scope?: string): string[] | undefined => {
  if (!scope || typeof scope !== 'string') {
    return undefined;
  }
  const scopes = scope
    .split(/\s+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return scopes.length > 0 ? scopes : undefined;
};

/**
 * Resolve an MCPHub user and verified OAuth client actor from a raw OAuth bearer token.
 */
export const resolveOAuthAuthFromToken = async (
  token?: string,
  expectedResource?: string,
): Promise<ResolvedOAuthAuth | null> => {
  if (!token || !isOAuthServerEnabled()) {
    return null;
  }

  const oauthToken = await getOAuthStoredToken(token);
  if (
    !oauthToken ||
    !oauthAccessTokenMatches(oauthToken, token) ||
    (expectedResource !== undefined && oauthToken.resource !== expectedResource)
  ) {
    return null;
  }

  const dbUser = await resolveUserSession(oauthToken);
  if (!dbUser) return null;

  const user: IUser = {
    ...(dbUser.id ? { id: dbUser.id } : {}),
    username: oauthToken.username,
    password: '',
    userGroups: dbUser.userGroups,
    isAdmin: dbUser?.isAdmin || false,
    ...(dbUser.allowStdioInstall ? { allowStdioInstall: true } : {}),
  };

  const clientId = typeof oauthToken.clientId === 'string' ? oauthToken.clientId.trim() : '';
  const scopes = parseOAuthScopes(oauthToken.scope);
  const actor: VerifiedActor | undefined = clientId
    ? {
        type: 'oauth_client',
        id: clientId,
        ...(scopes ? { scopes } : {}),
      }
    : undefined;

  if (actor) {
    verifiedOAuthActors.set(user, actor);
  }
  return actor ? { user, actor } : { user };
};

/**
 * Resolve an MCPHub user from a raw OAuth bearer token.
 */
export const resolveOAuthUserFromToken = async (
  token?: string,
  expectedResource?: string,
): Promise<IUser | null> => {
  const resolved = await resolveOAuthAuthFromToken(token, expectedResource);
  return resolved?.user ?? null;
};

/**
 * Resolve an MCPHub user from the configured bearer auth header.
 */
export const resolveOAuthUserFromAuthHeader = async (
  authHeader?: string,
  expectedResource?: string,
): Promise<IUser | null> => {
  const token = parseBearerAuthorization(authHeader);
  if (!token) {
    return null;
  }

  return resolveOAuthUserFromToken(token, expectedResource);
};

/**
 * Resolve an MCPHub user from request headers using the configured bearer auth header name.
 */
export const resolveOAuthUserFromHeaders = async (
  headers: Record<string, string | string[] | undefined>,
  systemConfig?: SystemConfig | null,
  expectedResource?: string,
): Promise<IUser | null> => {
  const token = getBearerTokenFromHeaders(headers, systemConfig);
  return resolveOAuthUserFromToken(token || undefined, expectedResource);
};
