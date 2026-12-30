import { AsyncLocalStorage } from 'node:async_hooks';
import { REPOSITORY_PREVIEW_PATH } from '../types/hostedSkill.js';
import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import type { QueryRunner } from 'typeorm';
import { getAppDataSource, isDatabaseInitialized } from '../db/connection.js';
import { isAuditLoggingEnabled } from '../dao/DaoFactory.js';
import {
  createTransactionLifecycle,
  databaseTransaction,
  flushAfterCommitHooks,
  runWithTransactionLifecycle,
} from '../db/transactionContext.js';
import {
  getConfigurationVersion,
  replicaStatus,
  markReplicaConfigurationDirty,
} from '../services/replicaService.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { logger } from '../utils/logger.js';
import { replicaLogContext } from '../utils/replicaLogContext.js';

export const replicaRequestContext: RequestHandler = (req, res, next) => {
  const requestId = randomUUID();
  (req as Request & { requestId?: string }).requestId = requestId;

  if (isReplicaMode()) {
    const state = replicaStatus();
    res.setHeader('X-MCPHub-Node-Id', state.nodeId);
    res.setHeader('X-Request-Id', requestId);
    if (replicaStatus().appliedVersion !== null)
      res.setHeader('X-MCPHub-Applied-Version', replicaStatus().appliedVersion!);
    // Admission after draining starts is rejected even on an existing keep-alive connection.
    if (!replicaStatus().accepting && !['/livez', '/readyz', '/health'].includes(req.path)) {
      res.status(503).json({ success: false, message: 'Node is not accepting requests' });
      return;
    }
    replicaLogContext.run(
      { nodeId: state.nodeId, requestId, appliedVersion: state.appliedVersion },
      next,
    );
    return;
  }
  next();
};

// Run after authentication. Tool execution and operational endpoints never hold a config transaction.
const isConfigurationPath = (rawPath: string): boolean => {
  const path = rawPath.toLowerCase().replace(/\/+$/, '') || '/';
  if (
    /^\/servers\/[^/]+\/(reload|reinstall|oauth|route-check)(\/|$)/.test(path) ||
    path === '/servers/openapi/tool-stats' ||
    path === '/servers/graphql/tool-stats' ||
    path === '/resources/read' ||
    path === REPOSITORY_PREVIEW_PATH
  )
    return false;
  return (
    /^\/(servers|groups|settings|system-config|users|user-groups|credentials|auth\/keys|oauth\/clients|prompts|resources|skills)(\/|$)/.test(
      path,
    ) || path === '/templates/import'
  );
};

const allowInternalCleanupSql = new AsyncLocalStorage<boolean>();
const deferredResponses = new WeakMap<Response, (() => Promise<void>) | null>();

// Let the middleware commit before the handler computes and sends its response.
export const respondAfterConfigurationCommit = async (
  res: Response,
  respond: () => Promise<void>,
): Promise<void> => {
  if (!deferredResponses.has(res)) {
    await respond();
    return;
  }
  deferredResponses.set(res, respond);
  res.end();
};

const isClientDisconnected = (req: Request, res: Response): boolean =>
  Boolean(res.destroyed || (req.destroyed && !req.complete) || req.socket?.destroyed);

const rollbackAllTransactions = async (runner: QueryRunner): Promise<void> => {
  const maxDepth = 32;
  for (let i = 0; i < maxDepth && runner.isTransactionActive; i += 1) {
    await runner.rollbackTransaction();
  }
  if (runner.isTransactionActive) {
    throw new Error('Failed to roll back nested database transactions before release');
  }
};

// Hosted Skills only run on a single instance; their writes join a transaction only for audit events.
const isSkillsPath = (rawPath: string): boolean => /^\/skills(\/|$)/i.test(rawPath);

export const replicaConfiguration: RequestHandler = async (req, res, next) => {
  if (!isConfigurationPath(req.path)) return next();

  const replica = isReplicaMode();
  if (replica && isSkillsPath(req.path)) return next();
  const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  const auditEnabled = typeof isAuditLoggingEnabled === 'function' && isAuditLoggingEnabled();
  const dbReady = typeof isDatabaseInitialized === 'function' ? isDatabaseInitialized() : false;
  if (!replica) {
    if (!mutation || !auditEnabled) {
      return next();
    }
    if (!dbReady) {
      res.status(503).json({ success: false, message: 'Configuration storage unavailable' });
      return;
    }
  } else {
    res.setHeader('Cache-Control', 'no-store');
  }

  const runner = getAppDataSource().createQueryRunner();
  let clientDisconnected = isClientDisconnected(req, res);
  const onEarlyClose = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
    }
  };
  let earlyCloseAttached = true;
  const detachEarlyClose = () => {
    if (earlyCloseAttached) {
      earlyCloseAttached = false;
      res.off('close', onEarlyClose);
    }
  };
  res.once('close', onEarlyClose);

  try {
    if (clientDisconnected) {
      detachEarlyClose();
      return;
    }
    const expected =
      replica && mutation
        ? (req.get('If-Match') ?? `"${await getConfigurationVersion()}"`)
        : undefined;
    await runner.connect();
    await runner.startTransaction(mutation ? 'READ COMMITTED' : 'REPEATABLE READ');
    if (replica && mutation) {
      await runner.query("SET LOCAL lock_timeout = '10s'");
      // Serializes read-modify-write handlers, not tool calls or OAuth refreshes.
      await runner.query('SELECT pg_advisory_xact_lock(209, 0)');
    }
    if (replica) {
      const version = await databaseTransaction.run(runner, getConfigurationVersion);
      const etag = `"${version}"`;
      res.setHeader('X-MCPHub-Config-Version', version);
      res.setHeader('ETag', etag);
      if (mutation && expected !== etag) {
        detachEarlyClose();
        await rollbackAllTransactions(runner);
        await runner.release();
        res
          .status(req.get('If-Match') ? 412 : 409)
          .json({ success: false, message: 'Configuration changed; reload before saving' });
        return;
      }
    }

    detachEarlyClose();
    if (clientDisconnected) {
      await rollbackAllTransactions(runner);
      if (!runner.isReleased) await runner.release();
      return;
    }

    const lifecycle = createTransactionLifecycle();
    const originalQuery =
      typeof runner.query === 'function' ? runner.query.bind(runner) : null;
    let finalized = false;
    let pendingQueries = 0;
    const drainWaiters: Array<() => void> = [];
    const waitForPendingQueries = (): Promise<void> =>
      pendingQueries === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            drainWaiters.push(resolve);
          });

    if (originalQuery) {
      runner.query = ((...queryArgs: Parameters<typeof originalQuery>) => {
        const isInternal = allowInternalCleanupSql.getStore() === true;
        if ((lifecycle.aborted || finalized) && !isInternal) {
          return Promise.reject(new Error('Database transaction is no longer active'));
        }
        pendingQueries += 1;
        let queryPromise: Promise<unknown>;
        try {
          queryPromise = Promise.resolve(originalQuery(...queryArgs));
        } catch (syncError) {
          pendingQueries -= 1;
          if (pendingQueries === 0) {
            drainWaiters.splice(0).forEach((resolve) => resolve());
          }
          return Promise.reject(syncError);
        }
        return queryPromise.finally(() => {
          pendingQueries -= 1;
          if (pendingQueries === 0) {
            drainWaiters.splice(0).forEach((resolve) => resolve());
          }
        });
      }) as typeof runner.query;
    }

    const end = res.end.bind(res);
    let ending = false;
    const finish = async (commit: boolean) => {
      finalized = true;
      if (!commit) {
        lifecycle.aborted = true;
      }
      await waitForPendingQueries();
      if (replica && mutation) markReplicaConfigurationDirty();
      await allowInternalCleanupSql.run(true, async () => {
        try {
          if (runner.isTransactionActive && commit) await runner.commitTransaction();
        } finally {
          try {
            await rollbackAllTransactions(runner);
          } finally {
            if (!runner.isReleased) await runner.release();
          }
        }
      });
    };
    res.once('close', () => {
      if (!ending && !res.writableEnded) {
        ending = true;
        lifecycle.aborted = true;
        void finish(false).catch((error) => logger.error('Configuration rollback failed', error));
      }
    });
    res.end = ((...args: Parameters<typeof end>) => {
      if (ending) return res;
      ending = true;
      const respond = deferredResponses.get(res) ?? undefined;
      deferredResponses.delete(res);
      void (async () => {
        try {
          if (lifecycle.aborted && res.statusCode < 400) {
            await finish(false);
            res.removeHeader('Content-Length');
            res.statusCode = 503;
            end(JSON.stringify({ success: false, message: 'Configuration transaction failed' }));
            return;
          }
          const shouldCommit = res.statusCode < 400 && !lifecycle.aborted;
          if (replica && mutation && shouldCommit) {
            const committedVersion = await databaseTransaction.run(runner, getConfigurationVersion);
            res.setHeader('X-MCPHub-Config-Version', committedVersion);
            res.setHeader('ETag', `"${committedVersion}"`);
          }
          await finish(shouldCommit);
          if (shouldCommit) {
            if (respond) res.end = end;
            await flushAfterCommitHooks(lifecycle, respond).catch((error) => {
              logger.error('Configuration response failed after commit', error);
              if (!res.headersSent) {
                res.status(500).json({
                  success: false,
                  message: 'Configuration saved, but the response could not be generated',
                });
              }
            });
            if (respond) return;
          }
          end(...args);
        } catch (error) {
          if (!runner.isReleased) {
            lifecycle.aborted = true;
            await finish(false).catch((cleanupError) =>
              logger.error('Configuration rollback failed', cleanupError),
            );
          }
          logger.error('Configuration commit failed', error);
          res.removeHeader('Content-Length');
          res.statusCode = 503;
          end(JSON.stringify({ success: false, message: 'Configuration transaction failed' }));
        }
      })();
      return res;
    }) as typeof res.end;
    deferredResponses.set(res, null);
    runWithTransactionLifecycle(runner, lifecycle, next);
  } catch (error) {
    detachEarlyClose();
    try {
      await allowInternalCleanupSql.run(true, () => rollbackAllTransactions(runner));
    } catch (cleanupError) {
      logger.error('Configuration rollback failed', cleanupError);
    } finally {
      if (!runner.isReleased)
        await runner
          .release()
          .catch((cleanupError) => logger.error('Configuration release failed', cleanupError));
    }
    logger.error('Configuration transaction unavailable', error);
    res.status(503).json({ success: false, message: 'Configuration storage unavailable' });
  }
};
