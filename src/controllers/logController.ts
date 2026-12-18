// filepath: /Users/sunmeng/code/github/mcphub/src/controllers/logController.ts
import { Request, Response } from 'express';
import { getBearerKeyDao, getSystemConfigDao, getUserDao } from '../dao/index.js';
import { evaluateManagementPermission } from '../middlewares/managementPermission.js';
import { getBetterAuthRuntimeConfig } from '../services/betterAuthConfig.js';
import { authenticateForwardAuthToken } from '../services/forwardAuthService.js';
import logService, { type LogStreamEvent } from '../services/logService.js';
import { userAccessEvents } from '../services/userAccessEvents.js';
import { BearerKey } from '../types/index.js';
import { getBearerTokenFromHeaders, getForwardAuthTokenFromHeaders } from '../utils/bearerAuth.js';
import { isBearerKeyExpired } from '../utils/bearerKeyExpiry.js';
import { bearerKeyMatches } from '../utils/bearerKeyToken.js';
import { logger } from '../utils/logger.js';
import { requireAdmin } from '../utils/requireAdmin.js';
import { resolveJwtUser } from '../utils/userSession.js';

const DEFAULT_REVALIDATION_INTERVAL_MS = 15_000;
let revalidationIntervalMs = DEFAULT_REVALIDATION_INTERVAL_MS;

const isTestEnv =
  process.env.NODE_ENV === 'test' ||
  process.env.JEST_WORKER_ID !== undefined ||
  process.env.VITEST_WORKER_ID !== undefined;

interface ActiveLogStream {
  username?: string;
  close: () => void;
}

const activeLogStreams = new Set<ActiveLogStream>();

export const setLogStreamRevalidationIntervalMs = (intervalMs: number): void => {
  revalidationIntervalMs = intervalMs > 0 ? intervalMs : DEFAULT_REVALIDATION_INTERVAL_MS;
};

export const closeLogStreamsForUser = (username: string): void => {
  for (const stream of Array.from(activeLogStreams)) {
    if (stream.username === username) {
      stream.close();
    }
  }
};

userAccessEvents.on('sessionRevoked', closeLogStreamsForUser);

const resolveBetterAuthUserSafe = async (req: Request) => {
  if (isTestEnv) {
    return null;
  }

  const module = await import('../services/betterAuthSession.js');
  return module.resolveBetterAuthUser(req);
};

const hasDiagnosticsReadForPrincipal = async (
  req: Request,
  principal: Record<string, unknown>,
): Promise<boolean> => {
  if (!principal.isAdmin) {
    return false;
  }
  const syntheticReq = Object.assign(Object.create(Object.getPrototypeOf(req)), req, {
    user: principal,
  }) as Request;
  return evaluateManagementPermission(syntheticReq, 'diagnostics.read');
};

export const revalidateLogStreamAccess = async (req: Request): Promise<boolean> => {
  const authVia = (req as any).authVia as string | undefined;
  const currentUser = (req as any).user as { username?: string; isAdmin?: boolean } | undefined;

  try {
    if (authVia === 'jwt') {
      const token = req.header('x-auth-token') || (req.query.token as string | undefined);
      if (!token) return false;
      const liveUser = await resolveJwtUser(token);
      if (!liveUser) return false;
      return hasDiagnosticsReadForPrincipal(req, {
        ...(liveUser.id ? { id: liveUser.id } : {}),
        username: liveUser.username,
        isAdmin: liveUser.isAdmin || false,
        ...(liveUser.allowStdioInstall ? { allowStdioInstall: true } : {}),
        userGroups: liveUser.userGroups,
      });
    }

    if (authVia === 'bearer') {
      const bearerKey = (req as any).bearerKey as BearerKey | undefined;
      if (!bearerKey?.id) return false;
      const systemConfig = await getSystemConfigDao().get();
      if ((systemConfig?.routing?.enableBearerAuth ?? true) === false) {
        return false;
      }
      const token = getBearerTokenFromHeaders(req.headers, systemConfig);
      if (!token) return false;
      const enabledKeys = (await getBearerKeyDao().findEnabled()).filter(
        (key) => !isBearerKeyExpired(key),
      );
      const activeKey = enabledKeys.find(
        (key) => key.id === bearerKey.id && bearerKeyMatches(key, token),
      );
      return Boolean(activeKey && activeKey.kind !== 'user' && activeKey.accessType === 'all');
    }

    if (authVia === 'skip-auth') {
      const systemConfig = await getSystemConfigDao().get();
      return Boolean(systemConfig?.routing?.skipAuth);
    }

    if (authVia === 'forward-auth') {
      const systemConfig = await getSystemConfigDao().get();
      const result = await authenticateForwardAuthToken(
        getForwardAuthTokenFromHeaders(req.headers, systemConfig),
        systemConfig,
      );
      if (result.status !== 'authenticated') return false;
      return hasDiagnosticsReadForPrincipal(req, {
        ...(result.user.id ? { id: result.user.id } : {}),
        username: result.user.username,
        isAdmin: result.user.isAdmin || false,
        ...(result.user.allowStdioInstall ? { allowStdioInstall: true } : {}),
        userGroups: result.user.userGroups,
      });
    }

    if (authVia === 'sso') {
      const systemConfig = await getSystemConfigDao().get();
      const betterAuthConfig = await getBetterAuthRuntimeConfig(systemConfig);
      if (!betterAuthConfig.enabled) return false;
      const betterAuthUser = await resolveBetterAuthUserSafe(req);
      if (betterAuthUser) {
        return hasDiagnosticsReadForPrincipal(req, {
          ...(betterAuthUser.id ? { id: betterAuthUser.id } : {}),
          username: betterAuthUser.username,
          isAdmin: betterAuthUser.isAdmin || false,
          ...(betterAuthUser.allowStdioInstall ? { allowStdioInstall: true } : {}),
          userGroups: betterAuthUser.userGroups,
        });
      }
      if (!isTestEnv || !currentUser?.username) return false;
      const liveUser = await getUserDao().findByUsername(currentUser.username);
      if (!liveUser || liveUser.disabled) return false;
      return hasDiagnosticsReadForPrincipal(req, {
        ...(liveUser.id ? { id: liveUser.id } : {}),
        username: liveUser.username,
        isAdmin: liveUser.isAdmin || false,
        ...(liveUser.allowStdioInstall ? { allowStdioInstall: true } : {}),
        userGroups: liveUser.userGroups,
      });
    }

    if (!currentUser?.username) return false;
    const liveUser = await getUserDao().findByUsername(currentUser.username);
    if (!liveUser || liveUser.disabled) return false;
    return hasDiagnosticsReadForPrincipal(req, {
      ...(liveUser.id ? { id: liveUser.id } : {}),
      username: liveUser.username,
      isAdmin: liveUser.isAdmin || false,
      ...(liveUser.allowStdioInstall ? { allowStdioInstall: true } : {}),
      userGroups: liveUser.userGroups,
    });
  } catch (error) {
    logger.warn('Failed to revalidate log stream access; closing stream:', error);
    return false;
  }
};

type ServerFilter = { ok: true; serverName?: string } | { ok: false };

// `?server=<name>` narrows the logs to one upstream server. A repeated or empty
// key is rejected rather than silently widened to every server.
const readServerFilter = (req: Request, res: Response): ServerFilter => {
  const value = req.query?.server;
  if (value === undefined) return { ok: true };
  if (typeof value === 'string' && value !== '') return { ok: true, serverName: value };
  res.status(400).json({
    success: false,
    message: 'The server query parameter must be a single non-empty server name',
  });
  return { ok: false };
};

const belongsToServer = (event: LogStreamEvent, serverName: string): boolean =>
  event.type === 'log'
    ? event.log.serverName === serverName
    : event.progress.serverName === serverName;

// Get all logs
export const getAllLogs = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAdmin(req, res))) return;
  const filter = readServerFilter(req, res);
  if (!filter.ok) return;

  try {
    const logs = logService.getLogs(filter.serverName);
    res.json({ success: true, data: logs });
  } catch (error) {
    logger.error('Error getting logs:', error);
    res.status(500).json({ success: false, error: 'Error getting logs' });
  }
};

// Clear all logs
export const clearLogs = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAdmin(req, res))) return;

  try {
    logService.clearLogs();
    res.json({ success: true, message: 'Logs cleared successfully' });
  } catch (error) {
    logger.error('Error clearing logs:', error);
    res.status(500).json({ success: false, error: 'Error clearing logs' });
  }
};

// Stream logs via SSE
export const streamLogs = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAdmin(req, res))) return;
  if (req.destroyed || res.destroyed) return;
  const filter = readServerFilter(req, res);
  if (!filter.ok) return;
  const { serverName } = filter;

  try {
    // Set headers for SSE
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    // Send initial data
    const logs = logService.getLogs(serverName);
    res.write(`data: ${JSON.stringify({ type: 'initial', logs })}\n\n`);

    let closed = false;
    let revalidating = false;
    let revalidationTimer: ReturnType<typeof setInterval> | null = null;

    // Subscribe to log and auxiliary stream events
    const unsubscribe = logService.subscribeToStream((event) => {
      if (closed || res.writableEnded || res.destroyed) return;
      if (serverName !== undefined && !belongsToServer(event, serverName)) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    });

    const streamHandle: ActiveLogStream = {
      username: (req as any).user?.username,
      close: () => {
        if (closed) return;
        closed = true;
        activeLogStreams.delete(streamHandle);
        if (revalidationTimer !== null) {
          clearInterval(revalidationTimer);
          revalidationTimer = null;
        }
        unsubscribe();
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      },
    };

    activeLogStreams.add(streamHandle);

    revalidationTimer = setInterval(() => {
      if (closed || revalidating) return;
      revalidating = true;
      void revalidateLogStreamAccess(req)
        .then((stillAllowed) => {
          if (!stillAllowed && !closed) {
            streamHandle.close();
            logger.log('Closing log stream after privilege or session revocation');
          }
        })
        .finally(() => {
          revalidating = false;
        });
    }, revalidationIntervalMs);
    revalidationTimer.unref?.();

    // Handle client disconnect
    const handleDisconnect = () => {
      const wasClosed = closed;
      streamHandle.close();
      if (!wasClosed) {
        logger.log('Client disconnected from log stream');
      }
    };
    req.on('close', handleDisconnect);
    res.on('close', handleDisconnect);
  } catch (error) {
    logger.error('Error streaming logs:', error);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Error streaming logs' });
    } else if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
};
