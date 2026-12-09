import { isOverleafPrincipal, shadowDashboardAllowed } from '../services/overleafBoundary.js';
import { resolveJwtUser } from '../utils/userSession.js';
import { Request, Response, NextFunction } from 'express';
import defaultConfig from '../config/index.js';
import { getBearerKeyDao, getSystemConfigDao } from '../dao/index.js';
import { BearerKey, SystemConfig } from '../types/index.js';
import { getBetterAuthRuntimeConfig } from '../services/betterAuthConfig.js';
import { authenticateForwardAuthToken } from '../services/forwardAuthService.js';
import { bearerKeyMatches } from '../utils/bearerKeyToken.js';
import { isBearerKeyExpired } from '../utils/bearerKeyExpiry.js';
import { scheduleBearerKeyUsage } from '../utils/bearerKeyUsage.js';
import { getBearerTokenFromHeaders, getForwardAuthTokenFromHeaders } from '../utils/bearerAuth.js';
import { logger } from '../utils/logger.js';

const isTestEnv =
  process.env.NODE_ENV === 'test' ||
  process.env.JEST_WORKER_ID !== undefined ||
  process.env.VITEST_WORKER_ID !== undefined;

const resolveBetterAuthUserSafe = async (req: Request) => {
  if (isTestEnv) {
    return null;
  }

  const module = await import('../services/betterAuthSession.js');
  return module.resolveBetterAuthUser(req);
};

const validateBearerAuth = async (
  req: Request,
  systemConfig?: SystemConfig | null,
): Promise<BearerKey | null> => {
  const enableBearerAuth = systemConfig?.routing?.enableBearerAuth ?? true;
  if (!enableBearerAuth) {
    return null;
  }

  const bearerKeyDao = getBearerKeyDao();
  const enabledKeys = (await bearerKeyDao.findEnabled()).filter((key) => !isBearerKeyExpired(key));

  // If there are no active (enabled and unexpired) keys, bearer auth via static keys is disabled
  if (enabledKeys.length === 0) {
    return null;
  }

  const token = getBearerTokenFromHeaders(req.headers, systemConfig);
  if (!token) {
    return null;
  }

  const matchingKey: BearerKey | undefined = enabledKeys.find((key) =>
    bearerKeyMatches(key, token),
  );
  if (!matchingKey) {
    logger.warn('Bearer auth failed: token did not match any configured bearer key');
    return null;
  }

  // Dashboard/API bearer authentication grants access to non-MCP management routes.
  // Scoped keys are enforced on MCP routes in sseService.ts and must not bypass
  // dashboard API authorization.
  if (matchingKey.kind === 'user' || matchingKey.accessType !== 'all') {
    logger.warn(
      `Bearer auth denied for dashboard API: key id=${matchingKey.id}, name=${matchingKey.name} is not a system-level all-access key`,
    );
    return null;
  }

  scheduleBearerKeyUsage(matchingKey.id);

  logger.log(
    `Bearer auth succeeded with key id=${matchingKey.id}, name=${matchingKey.name}, accessType=${matchingKey.accessType}`,
  );
  return matchingKey;
};

const readonlyAllowPaths = ['/tools/'];

const checkReadonly = (req: Request): boolean => {
  if (!defaultConfig.readonly) {
    return true;
  }

  // req.path is relative to the `${basePath}/api` mount, so it never carries the base path.
  for (const path of readonlyAllowPaths) {
    if (req.path.startsWith(path)) {
      return true;
    }
  }

  return req.method === 'GET';
};

const createSkipAuthUser = () => ({
  username: 'guest',
  isAdmin: true,
  credentialEligible: false,
});

const isDashboardApiRequest = (req: Request): boolean => {
  const basePath = defaultConfig.basePath || '';
  const apiPrefix = `${basePath}/api`;

  return (
    req.baseUrl === apiPrefix ||
    req.originalUrl === apiPrefix ||
    req.originalUrl.startsWith(`${apiPrefix}/`)
  );
};

// Middleware to authenticate JWT token
export const auth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const proceed = next;
  next = (error?: unknown) => {
    const authenticated = req as Request & { user?: { username?: string }; authVia?: string };
    if (!error && isOverleafPrincipal(authenticated.user) &&
        (authenticated.authVia !== 'jwt' || !shadowDashboardAllowed(req.method, req.originalUrl.split('?')[0], defaultConfig.basePath))) {
      res.status(403).json({ success: false, message: 'Restricted integration identity' });
      return;
    }
    proceed(error);
  };
  const t = (req as any).t;
  if (!checkReadonly(req)) {
    res.status(403).json({ success: false, message: t('api.errors.readonly') });
    return;
  }

  // Authentication policy must reflect updates made by other DB instances.
  const systemConfig = await getSystemConfigDao().get();
  const routingConfig = systemConfig?.routing || {
    enableGlobalRoute: true,
    enableGroupNameRoute: true,
    skipAuth: false,
  };

  // Forward auth runs first: a JWT from the configured issuer either
  // authenticates here or is rejected, and never falls back to other methods.
  const forwardAuthResult = await authenticateForwardAuthToken(
    getForwardAuthTokenFromHeaders(req.headers, systemConfig),
    systemConfig,
  );
  if (forwardAuthResult.status === 'rejected') {
    res.status(401).json({ success: false, message: 'Token is not valid' });
    return;
  }
  if (forwardAuthResult.status === 'authenticated') {
    (req as any).user = {
      ...(forwardAuthResult.user.id ? { id: forwardAuthResult.user.id } : {}),
      username: forwardAuthResult.user.username,
      isAdmin: forwardAuthResult.user.isAdmin || false,
      ...(forwardAuthResult.user.allowStdioInstall ? { allowStdioInstall: true } : {}),
      userGroups: forwardAuthResult.user.userGroups,
    };
    (req as any).authVia = 'forward-auth';
    (req as any).forwardAuthUser = forwardAuthResult.user;
    if (forwardAuthResult.actor) {
      (req as any).verifiedActor = forwardAuthResult.actor;
    }
    next();
    return;
  }

  // Check if bearer auth via configured keys can validate this request
  let matchingBearerKey: BearerKey | null;
  try {
    matchingBearerKey = await validateBearerAuth(req, systemConfig);
  } catch (error) {
    next(error as Error);
    return;
  }

  if (matchingBearerKey) {
    (req as any).user = {
      username: matchingBearerKey.owner || 'system',
      isAdmin: true,
      credentialEligible: false,
    };
    (req as any).authVia = 'bearer';
    (req as any).bearerKey = matchingBearerKey;
    next();
    return;
  }

  const betterAuthConfig = await getBetterAuthRuntimeConfig(systemConfig);
  if (betterAuthConfig.enabled) {
    const betterAuthUser = await resolveBetterAuthUserSafe(req);
    if (betterAuthUser) {
      (req as any).user = {
        ...(betterAuthUser.id ? { id: betterAuthUser.id } : {}),
        username: betterAuthUser.username,
        isAdmin: betterAuthUser.isAdmin || false,
        ...(betterAuthUser.allowStdioInstall ? { allowStdioInstall: true } : {}),
        userGroups: betterAuthUser.userGroups,
      };
      (req as any).authVia = 'sso';
      next();
      return;
    }
  }

  // Get token from header or query parameter
  const headerToken = req.header('x-auth-token');
  const queryToken = req.query.token as string;
  const token = headerToken || queryToken;

  if (!token && routingConfig.skipAuth && isDashboardApiRequest(req)) {
    (req as any).user = createSkipAuthUser();
    (req as any).authVia = 'skip-auth';
    next();
    return;
  }

  // Check if no token
  if (!token) {
    res.status(401).json({ success: false, message: 'No token, authorization denied' });
    return;
  }

  // Verify JWT token
  try {
    const user = await resolveJwtUser(token);
    if (!user) {
      res.status(401).json({ success: false, message: 'Token is not valid' });
      return;
    }
    (req as any).user = {
      ...(user.id ? { id: user.id } : {}),
      username: user.username,
      isAdmin: user.isAdmin || false,
      ...(user.allowStdioInstall ? { allowStdioInstall: true } : {}),
      userGroups: user.userGroups,
    };
    (req as any).authVia = 'jwt';
    next();
  } catch (error) {
    res.status(401).json({ success: false, message: 'Token is not valid' });
  }
};
