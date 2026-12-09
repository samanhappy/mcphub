import { isOverleafPrincipal } from '../services/overleafBoundary.js';
import { resolveJwtUser } from '../utils/userSession.js';
import { Request, Response, NextFunction } from 'express';
import { getSystemConfigDao } from '../dao/index.js';
import { UserContextService } from '../services/userContextService.js';
import { RequestContextService } from '../services/requestContextService.js';
import { mapAuthViaToAuthMethod } from '../services/authorization/subjectResolver.js';
import type { VerifiedActor } from '../services/authorization/types.js';
import {
  isForwardAuthToken,
  resolveForwardAuthRuntimeConfig,
} from '../services/forwardAuthService.js';
import { BearerKey, IUser, SystemConfig } from '../types/index.js';
import { resolveOAuthUserFromHeaders } from '../utils/oauthBearer.js';
import { getPublicResourceUrl } from '../utils/protectedResource.js';
import { getBearerTokenFromHeaders, getForwardAuthTokenFromHeaders } from '../utils/bearerAuth.js';
import { logger } from '../utils/logger.js';

/**
 * The gateway JWT from a dedicated header, only when forward auth owns it.
 * It can arrive next to an OAuth token in the bearer header; forward auth takes
 * precedence, so the transport's bearer auth must pick the user instead of this
 * middleware resolving the OAuth token first. Any other value in the header is
 * ignored, as forward auth ignores it.
 */
const getDedicatedForwardAuthToken = (
  req: Request,
  systemConfig?: SystemConfig | null,
): string | null => {
  if (!resolveForwardAuthRuntimeConfig(systemConfig).tokenHeader) {
    return null;
  }
  const token = getForwardAuthTokenFromHeaders(req.headers, systemConfig);
  return isForwardAuthToken(token, systemConfig) ? token : null;
};

const resolveAuthenticatedUserForSse = async (req: Request): Promise<IUser | null> => {
  const systemConfig = await getSystemConfigDao().get();
  if (getDedicatedForwardAuthToken(req, systemConfig)) {
    return null;
  }

  const oauthUser = await resolveOAuthUserFromHeaders(
    req.headers,
    systemConfig,
    getPublicResourceUrl(req, systemConfig),
  );
  if (oauthUser) {
    return oauthUser;
  }

  // Bearer and forward-auth tokens are verified by the transport's bearer auth.
  if (getBearerTokenFromHeaders(req.headers, systemConfig)) {
    return null;
  }

  const headerToken = req.header('x-auth-token');
  const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
  const token = headerToken || queryToken;
  return token ? resolveJwtUser(token) : null;
};

/**
 * User context middleware
 * Sets user context after authentication middleware, allowing service layer to access current user information
 */
export const userContextMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const currentUser = (req as any).user as IUser;
    const authVia = (req as any).authVia as string | undefined;
    const bearerKey = (req as any).bearerKey as BearerKey | undefined;
    const verifiedActor = (req as any).verifiedActor as VerifiedActor | undefined;
    const requestContextService = RequestContextService.getInstance?.();
    if (requestContextService?.getRequestContext?.()) {
      const authMethod = mapAuthViaToAuthMethod(authVia, bearerKey);
      if (authMethod) {
        requestContextService.setAuthMethod?.(authMethod);
      }
      if (verifiedActor) {
        requestContextService.setVerifiedActor?.(verifiedActor);
      }
      if (bearerKey) {
        requestContextService.setBearerKeyContext?.(bearerKey.id, bearerKey.name);
        requestContextService.setKeyKindContext?.(bearerKey.kind ?? 'system');
      }
      if (currentUser?.username) {
        requestContextService.setUsernameContext?.(currentUser.username);
      }
      requestContextService.setRouteKind?.('dashboard_api');
    }
    UserContextService.getInstance().runWithContext(() => {
      if (currentUser) {
        UserContextService.getInstance().setCurrentUser(currentUser);
      }
      next();
    }, currentUser || null);
  } catch (error) {
    logger.error('Error in user context middleware:', error);
    next(error);
  }
};

/**
 * User context middleware for SSE/MCP endpoints
 * Extracts user from URL path parameter and sets user context
 */
export const sseUserContextMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const userContextService = UserContextService.getInstance();
    const username = req.params.user;
    await userContextService.runWithContext(async () => {
      if (username) {
        const authenticatedUser = await resolveAuthenticatedUserForSse(req);

        if (!authenticatedUser) {
          const systemConfig = await getSystemConfigDao().get();
          if (
            getBearerTokenFromHeaders(req.headers, systemConfig) ||
            getDedicatedForwardAuthToken(req, systemConfig)
          ) {
            next();
            return;
          }

          res.status(401).json({
            success: false,
            message: 'Authentication is required for user-scoped SSE routes',
          });
          return;
        }

        if (authenticatedUser.username !== username) {
          res.status(403).json({
            success: false,
            message: 'User-scoped SSE routes may only be accessed by the matching user',
          });
          return;
        }

        if (isOverleafPrincipal(authenticatedUser)) {
          res.status(403).json({ success: false, message: 'Restricted integration identity' });
          return;
        }
        userContextService.setCurrentUser(authenticatedUser);
        logger.log(`User context set for SSE/MCP endpoint: ${username}`);
      } else {
        const systemConfig = await getSystemConfigDao().get();
        const bearerUser = getDedicatedForwardAuthToken(req, systemConfig)
          ? null
          : await resolveOAuthUserFromHeaders(
              req.headers,
              systemConfig,
              getPublicResourceUrl(req, systemConfig),
            );

        if (bearerUser) {
          if (isOverleafPrincipal(bearerUser) && req.params.group !== 'overleaf') {
            res.status(403).json({ success: false, message: 'Overleaf resource required' });
            return;
          }
          userContextService.setCurrentUser(bearerUser);
          logger.log('OAuth user context set for SSE/MCP endpoint');
        } else {
          logger.log('Global SSE/MCP endpoint access - no user context');
        }
      }

      next();
    });
  } catch (error) {
    logger.error('Error in SSE user context middleware:', error);
    next(error);
  }
};

/**
 * Extended data service that can directly access current user context
 */
export interface ContextAwareDataService {
  getCurrentUserFromContext(): Promise<IUser | null>;
  getUserDataFromContext(dataType: string): Promise<any>;
  isCurrentUserAdmin(): Promise<boolean>;
}

export class ContextAwareDataServiceImpl implements ContextAwareDataService {
  private getUserContextService() {
    return UserContextService.getInstance();
  }

  async getCurrentUserFromContext(): Promise<IUser | null> {
    const userContextService = this.getUserContextService();
    return userContextService.getCurrentUser();
  }

  async getUserDataFromContext(dataType: string): Promise<any> {
    const userContextService = this.getUserContextService();
    const user = userContextService.getCurrentUser();

    if (!user) {
      throw new Error('No user in context');
    }

    logger.log(`Getting ${dataType} data for user: ${user.username}`);

    // Return different data based on user permissions
    if (user.isAdmin) {
      return {
        type: dataType,
        data: 'Admin level data from context',
        user: user.username,
        access: 'full',
      };
    } else {
      return {
        type: dataType,
        data: 'User level data from context',
        user: user.username,
        access: 'limited',
      };
    }
  }

  async isCurrentUserAdmin(): Promise<boolean> {
    const userContextService = this.getUserContextService();
    return userContextService.isAdmin();
  }
}
