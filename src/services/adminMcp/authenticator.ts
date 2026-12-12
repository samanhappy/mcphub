import type { Request } from 'express';
import { getBearerKeyDao } from '../../dao/index.js';
import type { BearerKey, IUser, SystemConfig } from '../../types/index.js';
import { isBearerKeyExpired } from '../../utils/bearerKeyExpiry.js';
import { bearerKeyMatches } from '../../utils/bearerKeyToken.js';
import { scheduleBearerKeyUsage } from '../../utils/bearerKeyUsage.js';
import {
  getBearerTokenFromHeaders,
  getForwardAuthTokenFromHeaders,
} from '../../utils/bearerAuth.js';
import { logger } from '../../utils/logger.js';
import { resolveOAuthAuthFromToken } from '../../utils/oauthBearer.js';
import { getPublicResourceUrl } from '../../utils/protectedResource.js';
import type { AuthMethod, VerifiedActor } from '../authorization/types.js';
import { authenticateForwardAuthToken } from '../forwardAuthService.js';
import { authenticateInboundIdentity } from '../inboundIdentity.js';

/** The `authVia` values the management API already understands, plus `oauth`. */
export type AdminMcpAuthVia = 'forward-auth' | 'oauth' | 'bearer';

export interface AdminMcpPrincipal {
  user: {
    id?: string;
    username: string;
    isAdmin: boolean;
    allowStdioInstall?: boolean;
    userGroups?: string[];
    credentialEligible?: boolean;
  };
  authVia: AdminMcpAuthVia;
  authMethod: AuthMethod;
  bearerKey?: BearerKey;
  forwardAuthUser?: IUser;
  actor?: VerifiedActor;
}

export type AdminMcpAuthResult =
  | { status: 'authenticated'; principal: AdminMcpPrincipal }
  | { status: 'rejected'; reason: 'missing' | 'invalid' };

const toPrincipalUser = (user: IUser): AdminMcpPrincipal['user'] => ({
  ...(user.id ? { id: user.id } : {}),
  username: user.username,
  isAdmin: user.isAdmin || false,
  ...(user.allowStdioInstall ? { allowStdioInstall: true } : {}),
  userGroups: user.userGroups,
});

/**
 * Only system keys with `accessType: 'all'`, and only while bearer auth is on:
 * the same rule `auth.ts` applies to the dashboard API. A scoped or user-level
 * key is a data-plane credential and never reaches the management plane.
 */
const matchSystemBearerKey = async (
  token: string,
  systemConfig: SystemConfig | null | undefined,
): Promise<BearerKey | 'rejected' | null> => {
  if (!(systemConfig?.routing?.enableBearerAuth ?? true)) {
    return null;
  }
  const keys = (await getBearerKeyDao().findEnabled()).filter((key) => !isBearerKeyExpired(key));
  const matchingKey = keys.find((key) => bearerKeyMatches(key, token));
  if (!matchingKey) {
    return null;
  }
  if (matchingKey.kind === 'user' || matchingKey.accessType !== 'all') {
    logger.warn('Admin MCP denied a bearer key that is not a system-level all-access key', {
      keyId: matchingKey.id,
    });
    return 'rejected';
  }
  return matchingKey;
};

/**
 * Authenticator of the admin MCP endpoint (ADR 0007 §4). Every accepted request
 * resolves to a principal: there is no anonymous outcome, and none of the
 * data-plane fallbacks of `validateBearerAuth` in `sseService.ts` apply.
 */
export const authenticateAdminMcpRequest = async (
  req: Request,
  systemConfig: SystemConfig | null | undefined,
): Promise<AdminMcpAuthResult> => {
  // 1. Forward auth: a JWT from the configured issuer authenticates or is
  // rejected, with no fallback (ADR 0005).
  const forwardAuthResult = await authenticateForwardAuthToken(
    getForwardAuthTokenFromHeaders(req.headers, systemConfig),
    systemConfig,
  );
  if (forwardAuthResult.status === 'rejected') {
    return { status: 'rejected', reason: 'invalid' };
  }
  if (forwardAuthResult.status === 'authenticated') {
    return {
      status: 'authenticated',
      principal: {
        user: toPrincipalUser(forwardAuthResult.user),
        authVia: 'forward-auth',
        authMethod: 'forward_auth',
        forwardAuthUser: forwardAuthResult.user,
        ...(forwardAuthResult.actor ? { actor: forwardAuthResult.actor } : {}),
      },
    };
  }

  // Pluggable strategies only when they explicitly govern the management
  // surface: an MCP-only strategy must not reach management tools.
  const inbound = await authenticateInboundIdentity({
    headers: req.headers,
    systemConfig,
    surface: 'dashboard_api',
  });
  if (inbound.status === 'rejected') {
    return { status: 'rejected', reason: 'invalid' };
  }
  if (inbound.status === 'authenticated') {
    return {
      status: 'authenticated',
      principal: {
        user: toPrincipalUser(inbound.user),
        authVia: 'forward-auth',
        authMethod: 'forward_auth',
        forwardAuthUser: inbound.user,
        ...(inbound.actor ? { actor: inbound.actor } : {}),
      },
    };
  }

  const token = getBearerTokenFromHeaders(req.headers, systemConfig);
  if (!token) {
    return { status: 'rejected', reason: 'missing' };
  }

  // 2. System bearer keys with all access.
  const key = await matchSystemBearerKey(token, systemConfig);
  if (key === 'rejected') {
    return { status: 'rejected', reason: 'invalid' };
  }
  if (key) {
    scheduleBearerKeyUsage(key.id);
    return {
      status: 'authenticated',
      principal: {
        user: { username: key.owner || 'system', isAdmin: true, credentialEligible: false },
        authVia: 'bearer',
        authMethod: 'bearer_key_system',
        bearerKey: key,
      },
    };
  }

  // 3. MCPHub-issued OAuth tokens bound to this endpoint's own resource URL,
  // derived from the current request (RFC 8707 audience invariant).
  const oauth = await resolveOAuthAuthFromToken(token, getPublicResourceUrl(req, systemConfig));
  if (oauth) {
    return {
      status: 'authenticated',
      principal: {
        user: toPrincipalUser(oauth.user),
        authVia: 'oauth',
        authMethod: 'oauth_server',
        ...(oauth.actor ? { actor: oauth.actor } : {}),
      },
    };
  }

  return { status: 'rejected', reason: 'invalid' };
};
