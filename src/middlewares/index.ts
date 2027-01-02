import express, { Request, Response, NextFunction } from 'express';
import { auth } from './auth.js';
import { userContextMiddleware } from './userContext.js';
import { i18nMiddleware } from './i18n.js';
import { RequestContextService } from '../services/requestContextService.js';
import { REPOSITORY_PREVIEW_PATH } from '../types/hostedSkill.js';
import config from '../config/index.js';
import { getSystemConfigDao } from '../dao/index.js';
import {
  getBetterAuthRuntimeConfig,
  isApiAuthExemptPath,
} from '../services/betterAuthConfig.js';
import { getCachedSystemConfig } from '../utils/systemConfigCache.js';
import { resolveJsonBodyLimit } from '../utils/bearerAuth.js';
import { apiAuthGateRateLimiter } from '../utils/rateLimit.js';
import { logger } from '../utils/logger.js';

export const errorHandler = (
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void => {
  // Client errors such as a malformed JSON body (400) or a body over the
  // size limit (413) carry their own status; answer it instead of a 500.
  const { status, expose } = err as Error & { status?: unknown; expose?: unknown };
  if (expose === true && typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ success: false, message: err.message });
    return;
  }

  logger.error('Unhandled error:', err);
  res.status(500).json({
    success: false,
    message: 'Internal server error',
  });
};

export const initMiddlewares = (app: express.Application): void => {
  // Apply i18n middleware first to detect language for all requests
  app.use(i18nMiddleware);

  // Express can consume one extra slash at the API mount before matching the route.
  const apiMount = `${config.basePath}/api`.toLowerCase();
  const previewPaths = [
    apiMount + REPOSITORY_PREVIEW_PATH,
    apiMount + '/' + REPOSITORY_PREVIEW_PATH,
  ];

  // Serve static files from the dynamically determined frontend path
  // Note: Static files will be handled by the server directly, not here

  app.use(async (req, res, next) => {
    // Both the body parser and authentication read configuration before the route runs.
    if (req.method === 'POST' && previewPaths.includes(req.path.toLowerCase().replace(/\/$/, ''))) {
      const context = RequestContextService.getInstance().getRequestContext();
      if (context) context.readOnlyPreview = true;
    }
    // Probes must reach their handlers even when configuration storage is unavailable.
    if (['/health', '/livez', '/readyz'].includes(req.path)) return next();
    // Relay callbacks need the original bytes for Standard Webhooks signature verification.
    if (
      req.method === 'POST' &&
      req.path.toLowerCase().startsWith(`${config.basePath}/events/relay/`.toLowerCase())
    )
      return next();

    // Only apply JSON parsing for API and auth routes, not for SSE or message endpoints
    // TODO exclude sse responses by mcp endpoint
    try {
      const basePath = config.basePath;
      // Read system config from the in-memory cache (hydrated at startup and
      // refreshed on dashboard saves) instead of querying the database on
      // every request. This keeps the hot path usable when the DB pool is
      // degraded or exhausted (#1205); fall back to the DAO only when the
      // cache is empty.
      const systemConfig = getCachedSystemConfig() ?? (await getSystemConfigDao().get());
      const betterAuthConfig = await getBetterAuthRuntimeConfig(systemConfig);
      const betterAuthPath = `${basePath}${betterAuthConfig.basePath}`;

      if (
        !req.path.startsWith(betterAuthPath) &&
        req.path !== `${basePath}/sse` &&
        !req.path.startsWith(`${basePath}/sse/`) &&
        req.path !== `${basePath}/messages` &&
        !req.path.match(
          new RegExp(`^${basePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^/]+/messages$`),
        ) &&
        !req.path.match(
          new RegExp(`^${basePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^/]+/sse(/.*)?$`),
        )
      ) {
        const jsonBodyLimit = resolveJsonBodyLimit(systemConfig);
        express.json({ limit: jsonBodyLimit })(req, res, next);
        return;
      }

      next();
    } catch (error) {
      next(error as Error);
    }
  });

  // Rate-limit the shared /api authorization gate BEFORE the auth check runs.
  // Failed-auth requests answer 401 without ever reaching the authenticated
  // sub-router's limiter, so without this gate the auth check itself would be
  // uncapped and brute-forceable (CodeQL js/missing-rate-limiting). Public auth
  // routes (login, register, better-auth) are skipped here - they carry their
  // own limiters - so they do not consume the shared authenticated-route budget.
  app.use(`${config.basePath}/api`, apiAuthGateRateLimiter);

  // Protect API routes with authentication middleware, but exclude auth endpoints
  app.use(`${config.basePath}/api`, async (req, res, next) => {
    try {
      // Route exemptions must reflect the current shared authentication policy.
      const betterAuthConfig = await getBetterAuthRuntimeConfig();

      // Skip authentication for login endpoint
      if (isApiAuthExemptPath(req.path, betterAuthConfig)) {
        next();
        return;
      }

      // Apply authentication middleware first. It is async, and Express 4
      // ignores returned promises, so await it to route rejections to next().
      await auth(req, res, (err) => {
        if (err) {
          next(err);
        } else {
          // Apply user context middleware after successful authentication
          userContextMiddleware(req, res, next);
        }
      });
    } catch (error) {
      next(error as Error);
    }
  });

  app.use(errorHandler);
};
