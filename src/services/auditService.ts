import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request } from 'express';
import { DataSource, type DataSourceOptions } from 'typeorm';
import type { CreateAuditEventInput } from '../dao/AuditDao.js';
import { getAuditDao, getSystemConfigDao, isAuditLoggingEnabled } from '../dao/DaoFactory.js';
import {
  getAppDataSource,
  isDatabaseInitialized,
  registerDatabaseCloseHook,
  registerDatabaseOpenHook,
} from '../db/connection.js';
import { AuditEvent } from '../db/entities/AuditEvent.js';
import {
  isInDatabaseTransaction,
  markTransactionAborted,
  runInDatabaseTransaction,
  runOutsideDatabaseTransaction,
} from '../db/transactionContext.js';
import type {
  AuditActorVia,
  AuditOutcome,
  AuditTargetType,
  IAuditCursor,
  IAuditEvent,
  IAuditEventFilter,
  IAuditPage,
} from '../types/index.js';
import { logger } from '../utils/logger.js';
import {
  type LoginAuditDropReason,
  recordLoginAuditDropMetric,
} from './metricsService.js';

export const DEFAULT_AUDIT_RETENTION_DAYS = 365;
export const MIN_AUDIT_RETENTION_DAYS = 1;
export const MAX_AUDIT_RETENTION_DAYS = 3650;
export const AUDIT_RETENTION_LOCK_CLASS = 1530;
export const MAX_BATCH_TARGET_IDS = 50;
export const AUDIT_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const AUDIT_EXPORT_BATCH_SIZE = 500;
export const AUDIT_EXPORT_MAX_ROWS = 10_000;
export const LOGIN_AUDIT_WRITE_TIMEOUT_MS = 2000;
export const LOGIN_AUDIT_POOL_TEARDOWN_WAIT_TIMEOUT_MS = 5000;
export const MAX_CONCURRENT_LOGIN_AUDIT_WRITES = 2;
export const LOGIN_AUDIT_POOL_MAX_CONNECTIONS = MAX_CONCURRENT_LOGIN_AUDIT_WRITES;
export const MAX_LOGIN_AUDIT_SUCCESS_QUEUE_SIZE = 100;
export const MAX_LOGIN_AUDIT_SUCCESS_RETRY_ATTEMPTS = 3;
export const LOGIN_AUDIT_QUEUE_RETRY_DELAY_MS = 250;
export const LOCAL_LOGIN_SUCCESS_ACTION = 'auth.login.success';
export const LOCAL_LOGIN_FAILURE_ACTION = 'auth.login.failure';

export type AuditExportFormat = 'jsonl' | 'csv';

const isAuditAvailable = (): boolean =>
  typeof isAuditLoggingEnabled === 'function' && Boolean(isAuditLoggingEnabled());

const getSafeAuditDao = () =>
  isAuditAvailable() && typeof getAuditDao === 'function' ? getAuditDao() ?? null : null;

const VALID_ACTOR_VIA = new Set<AuditActorVia>([
  'jwt',
  'bearer',
  'forward-auth',
  'sso',
  'skip-auth',
  'password',
  'oauth',
]);

const SENSITIVE_FIELD_CONTAINERS = new Set([
  'env',
  'headers',
  'oauth',
  'proxy',
  'credentials',
  'password',
  'newPassword',
  'clientSecret',
  'token',
  'tokenHash',
  'secret',
]);

const ALLOWED_DETAIL_KEYS = new Set([
  'skillName',
  'restoredFrom',
  'count',
  'targetIds',
  'truncated',
  'toolName',
  'promptName',
  'resourceUri',
  'serverName',
  'groupName',
  'enabled',
  'isAdmin',
  'previousIsAdmin',
  'accessType',
  'kind',
  'serverCount',
  'groupCount',
  'createdServers',
  'createdGroups',
  'updatedServers',
  'updatedGroups',
  'skippedCount',
  'retentionDays',
  'deletedCount',
  'reason',
  'surface',
  'providerId',
  'reasonCode',
  'addedCount',
  'removedCount',
  'mappingId',
]);

type AuditDetailValue = string | number | boolean | string[];

export interface RecordAuditInput {
  action: string;
  targetType: AuditTargetType;
  targetId: string;
  outcome?: AuditOutcome;
  changedFields?: Iterable<string>;
  changedFieldAllowlist?: ReadonlySet<string>;
  detail?: Record<string, unknown> | null;
}

export type LocalLoginFailureReason =
  | 'unknown_user'
  | 'account_disabled'
  | 'invalid_password'
  | 'invalid_totp'
  | 'totp_locked'
  | 'lookup_error';

export type RecordLoginAuditInput =
  | {
      outcome: 'success';
      verifiedUsername: string;
    }
  | {
      outcome: 'failure';
      reason: 'account_disabled' | 'invalid_password' | 'invalid_totp' | 'totp_locked';
      verifiedTargetUsername: string;
    }
  | {
      outcome: 'failure';
      reason: 'unknown_user' | 'lookup_error';
    };

export interface AuditActorInfo {
  actorUsername: string;
  actorVia: AuditActorVia;
  actorKeyId: string | null;
  ip: string | null;
  requestId: string | null;
}

class LoginAuditTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Login audit write timed out after ${timeoutMs}ms`);
    this.name = 'LoginAuditTimeoutError';
  }
}

const collapseSensitiveField = (field: string): string => {
  const topLevel = field.split('.')[0];
  return SENSITIVE_FIELD_CONTAINERS.has(topLevel) ? topLevel : field;
};

/**
 * Normalize changed field names to deduplicated allowlisted schema paths.
 * Never persists arbitrary subkeys inside sensitive containers such as `env.*` or `headers.*`.
 */
export const sanitizeChangedFields = (
  fields: Iterable<string>,
  allowlist?: ReadonlySet<string>,
): string[] => {
  const result = new Set<string>();
  for (const rawField of fields) {
    if (typeof rawField !== 'string') continue;
    const trimmed = rawField.trim();
    if (!trimmed) continue;
    const collapsed = collapseSensitiveField(trimmed);
    if (allowlist) {
      if (allowlist.has(collapsed)) {
        result.add(collapsed);
      } else if (allowlist.has(trimmed)) {
        result.add(trimmed);
      }
      continue;
    }
    result.add(collapsed);
  }
  return [...result].sort();
};

const sanitizeDetailString = (value: string): string => value.slice(0, 255);

/**
 * Replace resource URIs with a deterministic irreversible hash so URI-embedded
 * credentials, relative userinfo (`//user:pass@host`), `data:` payloads, or query tokens
 * can never persist in `audit_events`.
 */
export const sanitizeResourceUriForAudit = (rawUri: string): string => {
  const trimmed = rawUri.trim();
  if (!trimmed) return '';
  return `sha256:${createHash('sha256').update(trimmed).digest('hex').slice(0, 24)}`;
};

const normalizeAuditIp = (rawIp: unknown): string | null => {
  if (typeof rawIp !== 'string') return null;
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed.includes('%') || isIP(trimmed) === 0) return null;
  return trimmed.slice(0, 64);
};

const extractAuditRequestMetadata = (
  req: Request,
): { ip: string | null; requestId: string | null } => {
  const reqAny = req as Request & { requestId?: unknown };
  const ip = normalizeAuditIp(req.ip);
  const requestId =
    typeof reqAny.requestId === 'string' && reqAny.requestId.trim().length > 0
      ? reqAny.requestId.trim().slice(0, 128)
      : null;
  return { ip, requestId };
};

export const extractSafeAuditErrorCode = (error: unknown): string | null => {
  if (!error || typeof error !== 'object') return null;
  const errObj = error as { code?: unknown; driverError?: { code?: unknown } };
  const candidate = errObj.code ?? errObj.driverError?.code;
  if (typeof candidate === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(candidate)) {
    return candidate;
  }
  return null;
};

let inFlightLoginAuditWrites = 0;
let missingAuditTableWarned = false;
let loginAuditRuntimeEpoch = 0;
let loginAuditShuttingDown = false;

export type LoginAuditDataSourceOptions = Extract<DataSourceOptions, { type: 'postgres' }>;

let loginAuditDataSource: DataSource | null = null;
let loginAuditPoolOwner: DataSource | null = null;
let loginAuditPoolOwnerMaster: unknown = undefined;
let loginAuditDataSourceInitPromise: Promise<DataSource> | null = null;
let loginAuditPoolGeneration = 0;

const getDataSourcePoolMaster = (dataSource: DataSource): unknown =>
  (dataSource as unknown as { driver?: { master?: unknown } }).driver?.master;

const isRealInitializedPostgresDataSource = (dataSource: unknown): dataSource is DataSource => {
  if (!dataSource || typeof dataSource !== 'object') {
    return false;
  }
  const candidate = dataSource as Partial<DataSource> & {
    options?: { type?: unknown };
  };
  return (
    candidate.isInitialized === true &&
    candidate.options?.type === 'postgres' &&
    typeof candidate.createQueryRunner === 'function'
  );
};

const rewritePostgresUrlApplicationName = (
  rawUrl: string,
  resolveAppName: (existing?: string) => string,
): { url: string; applicationName: string } => {
  try {
    const parsed = new URL(rawUrl);
    const existingFromUrl = parsed.searchParams.get('application_name')?.trim() || undefined;
    const applicationName = resolveAppName(existingFromUrl);
    parsed.searchParams.set('application_name', applicationName);
    return { url: parsed.toString(), applicationName };
  } catch {
    const hashIndex = rawUrl.indexOf('#');
    const beforeHash = hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
    const hash = hashIndex >= 0 ? rawUrl.slice(hashIndex) : '';
    const queryIndex = beforeHash.indexOf('?');
    const base = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
    const rawQuery = queryIndex >= 0 ? beforeHash.slice(queryIndex + 1) : '';
    const params = new URLSearchParams(rawQuery);
    const existingFromUrl = params.get('application_name')?.trim() || undefined;
    const applicationName = resolveAppName(existingFromUrl);
    params.set('application_name', applicationName);
    return { url: `${base}?${params.toString()}${hash}`, applicationName };
  }
};

export const buildLoginAuditDataSourceOptions = (
  primary: DataSource,
): LoginAuditDataSourceOptions => {
  const primaryOptions = (primary.options ?? {}) as Partial<LoginAuditDataSourceOptions> & {
    extra?: Record<string, unknown>;
    applicationName?: string;
    url?: string;
  };
  const primaryExtra =
    primaryOptions.extra && typeof primaryOptions.extra === 'object' ? primaryOptions.extra : {};
  const primaryConnectionTimeout =
    typeof primaryExtra.connectionTimeoutMillis === 'number' &&
    Number.isFinite(primaryExtra.connectionTimeoutMillis) &&
    primaryExtra.connectionTimeoutMillis > 0
      ? primaryExtra.connectionTimeoutMillis
      : LOGIN_AUDIT_WRITE_TIMEOUT_MS;
  const primaryExtraAppName =
    typeof primaryExtra.application_name === 'string' && primaryExtra.application_name.trim()
      ? primaryExtra.application_name.trim()
      : undefined;
  const primaryOptionAppName =
    typeof primaryOptions.applicationName === 'string' && primaryOptions.applicationName.trim()
      ? primaryOptions.applicationName.trim()
      : undefined;
  const resolveAppName = (urlAppName?: string): string => {
    const baseName = primaryOptionAppName ?? primaryExtraAppName ?? urlAppName;
    return baseName ? `${baseName}:login-audit` : 'mcphub-login-audit';
  };

  let derivedUrl = primaryOptions.url;
  let applicationName: string;
  if (typeof primaryOptions.url === 'string' && primaryOptions.url.trim()) {
    const rewritten = rewritePostgresUrlApplicationName(primaryOptions.url, resolveAppName);
    derivedUrl = rewritten.url;
    applicationName = rewritten.applicationName;
  } else {
    applicationName = resolveAppName(undefined);
  }

  return {
    ...primaryOptions,
    ...(derivedUrl !== undefined ? { url: derivedUrl } : {}),
    type: 'postgres',
    applicationName,
    entities: [AuditEvent],
    subscribers: [],
    migrations: [],
    synchronize: false,
    migrationsRun: false,
    dropSchema: false,
    extra: {
      ...primaryExtra,
      application_name: applicationName,
      max: LOGIN_AUDIT_POOL_MAX_CONNECTIONS,
      connectionTimeoutMillis: Math.min(primaryConnectionTimeout, LOGIN_AUDIT_WRITE_TIMEOUT_MS),
    },
  } as LoginAuditDataSourceOptions;
};

const activeLoginAuditPoolTeardowns = new Set<Promise<void>>();
const activeDataSourceTeardowns = new WeakMap<
  DataSource,
  { master: unknown; promise: Promise<void> }
>();
const rawDataSourceDestroys = new WeakMap<DataSource, () => Promise<void>>();
const endedPgPools = new WeakSet<object>();

const trackLoginAuditPoolTeardown = (work: Promise<void>): Promise<void> => {
  const tracked = work
    .catch(() => undefined)
    .finally(() => {
      activeLoginAuditPoolTeardowns.delete(tracked);
      if (
        activeLoginAuditPoolTeardowns.size === 0 &&
        !loginAuditShuttingDown &&
        loginAuditSuccessQueue.length > 0 &&
        inFlightLoginAuditWrites < MAX_CONCURRENT_LOGIN_AUDIT_WRITES
      ) {
        scheduleLoginAuditQueueDrainRef?.(0, true);
      }
    });
  activeLoginAuditPoolTeardowns.add(tracked);
  return tracked;
};

const waitWithTimeout = async <T>(
  work: Promise<T>,
  timeoutMs: number,
): Promise<{ settled: true; value: T } | { settled: false }> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then((value) => ({ settled: true as const, value })),
      new Promise<{ settled: false }>((resolve) => {
        timer = setTimeout(() => resolve({ settled: false }), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
};

const startDataSourceTeardown = (ds: DataSource | null | undefined): Promise<void> => {
  if (!ds) {
    return Promise.resolve();
  }

  const masterSnapshot = getDataSourcePoolMaster(ds);
  const existingTeardown = activeDataSourceTeardowns.get(ds);
  if (!ds.isInitialized && (masterSnapshot === undefined || masterSnapshot === null)) {
    if (existingTeardown) {
      return existingTeardown.promise;
    }
    return Promise.resolve();
  }
  if (existingTeardown && existingTeardown.master === masterSnapshot) {
    return existingTeardown.promise;
  }

  const performTeardown = async (): Promise<void> => {
    if (masterSnapshot && typeof masterSnapshot === 'object') {
      const poolObj = masterSnapshot as { ending?: boolean; ended?: boolean };
      if (endedPgPools.has(masterSnapshot) || poolObj.ending || poolObj.ended) {
        return;
      }
      endedPgPools.add(masterSnapshot);
    }

    if (ds.isInitialized) {
      const destroyFn = rawDataSourceDestroys.get(ds);
      if (destroyFn) {
        await destroyFn().catch(() => undefined);
      } else {
        await ds.destroy().catch(() => undefined);
      }
      return;
    }
    // TypeORM PostgresDriver creates `driver.master` before running probe queries
    // (getVersion/getCurrentDatabase/getCurrentSchema); if a probe fails or hangs,
    // `isInitialized` stays false so we must explicitly disconnect/end the underlying pool.
    const driver = (
      ds as unknown as {
        driver?: {
          disconnect?: () => Promise<void>;
          master?: { end?: (cb?: (err?: unknown) => void) => Promise<void> | void };
        };
      }
    ).driver;
    if (driver && typeof driver.disconnect === 'function') {
      await driver.disconnect().catch(() => undefined);
      return;
    }
    const masterPool = driver?.master;
    if (masterPool && typeof masterPool.end === 'function') {
      await new Promise<void>((resolve) => {
        try {
          const maybePromise = masterPool.end?.(() => resolve());
          if (maybePromise && typeof (maybePromise as Promise<void>).then === 'function') {
            void (maybePromise as Promise<void>).then(
              () => resolve(),
              () => resolve(),
            );
          }
        } catch {
          resolve();
        }
      });
    }
  };

  const actualTeardown = trackLoginAuditPoolTeardown(performTeardown());
  activeDataSourceTeardowns.set(ds, { master: masterSnapshot, promise: actualTeardown });
  return actualTeardown;
};

const destroyDataSourceSafely = async (
  ds: DataSource | null | undefined,
  waitTimeoutMs = LOGIN_AUDIT_POOL_TEARDOWN_WAIT_TIMEOUT_MS,
): Promise<boolean> => {
  const teardown = startDataSourceTeardown(ds);
  if (!Number.isFinite(waitTimeoutMs) || waitTimeoutMs <= 0) {
    return false;
  }
  const outcome = await waitWithTimeout(teardown, Math.max(1, Math.floor(waitTimeoutMs)));
  return outcome.settled;
};

const waitForActiveLoginAuditPoolTeardowns = async (waitTimeoutMs: number): Promise<boolean> => {
  if (activeLoginAuditPoolTeardowns.size === 0) {
    return true;
  }
  if (!Number.isFinite(waitTimeoutMs) || waitTimeoutMs <= 0) {
    return false;
  }
  const deadline = Date.now() + Math.floor(waitTimeoutMs);
  while (activeLoginAuditPoolTeardowns.size > 0) {
    const remainingMs = Math.floor(deadline - Date.now());
    if (remainingMs <= 0) {
      return false;
    }
    const snapshot = [...activeLoginAuditPoolTeardowns];
    const outcome = await waitWithTimeout(
      Promise.allSettled(snapshot).then(() => undefined),
      remainingMs,
    );
    if (!outcome.settled) {
      return false;
    }
  }
  return true;
};

/**
 * Destroy the dedicated bounded login-audit connection pool so test harnesses and shutdown can exit cleanly.
 * When `stopQueue` is true, also blocks new login audit submissions, advances the runtime epoch, and
 * cancels queued success retries so in-flight callbacks cannot reopen the pool during teardown.
 */
export const closeLoginAuditPool = async (options?: {
  stopQueue?: boolean;
  waitTimeoutMs?: number;
}): Promise<void> => {
  if (options?.stopQueue) {
    loginAuditShuttingDown = true;
    loginAuditRuntimeEpoch += 1;
    loginAuditSuccessQueue.length = 0;
    if (loginAuditQueueTimer) {
      clearTimeout(loginAuditQueueTimer);
      loginAuditQueueTimer = null;
    }
    loginAuditQueueTimerIsBackoff = false;
    drainingLoginAuditQueue = false;
  }

  const waitTimeoutMs =
    options?.waitTimeoutMs !== undefined && Number.isFinite(options.waitTimeoutMs)
      ? Math.max(0, Math.floor(options.waitTimeoutMs))
      : LOGIN_AUDIT_POOL_TEARDOWN_WAIT_TIMEOUT_MS;
  const deadline = Date.now() + waitTimeoutMs;
  const getRemainingMs = (): number => Math.max(0, Math.floor(deadline - Date.now()));

  loginAuditPoolGeneration += 1;
  const activePool = loginAuditDataSource;
  const pendingInit = loginAuditDataSourceInitPromise;
  loginAuditDataSource = null;
  loginAuditPoolOwner = null;
  loginAuditPoolOwnerMaster = undefined;
  loginAuditDataSourceInitPromise = null;

  if (activePool) {
    startDataSourceTeardown(activePool);
  }

  if (pendingInit) {
    let pendingInitSettled = false;
    const settledPendingInit = pendingInit.then(
      (ds) => {
        pendingInitSettled = true;
        if (ds !== activePool) {
          return startDataSourceTeardown(ds);
        }
      },
      () => {
        pendingInitSettled = true;
      },
    );
    const remainingMs = getRemainingMs();
    if (remainingMs > 0) {
      await waitWithTimeout(settledPendingInit, remainingMs);
    }
    if (!pendingInitSettled) {
      void trackLoginAuditPoolTeardown(settledPendingInit);
    }
  }

  await waitForActiveLoginAuditPoolTeardowns(getRemainingMs());
};

if (typeof registerDatabaseCloseHook === 'function') {
  registerDatabaseCloseHook(() => closeLoginAuditPool({ stopQueue: true }));
}

if (typeof registerDatabaseOpenHook === 'function') {
  registerDatabaseOpenHook(() => {
    loginAuditShuttingDown = false;
  });
}

const readLatestPrimaryPostgresDataSource = (fallback: DataSource): DataSource | null => {
  if (typeof isDatabaseInitialized === 'function' && !isDatabaseInitialized()) {
    return null;
  }
  try {
    const candidate = typeof getAppDataSource === 'function' ? getAppDataSource() : fallback;
    return isRealInitializedPostgresDataSource(candidate) ? candidate : null;
  } catch {
    return null;
  }
};

const getOrCreateLoginAuditDataSource = async (
  primary: DataSource,
  epoch: number,
  initTimeoutMs: number,
): Promise<DataSource> => {
  const boundedInitTimeoutMs =
    Number.isFinite(initTimeoutMs) && initTimeoutMs > 0
      ? Math.max(1, Math.floor(initTimeoutMs))
      : LOGIN_AUDIT_WRITE_TIMEOUT_MS;
  const acquireDeadline = Date.now() + boundedInitTimeoutMs;
  const getRemainingAcquireMs = (): number => Math.floor(acquireDeadline - Date.now());

  let latestPrimary = primary;
  let shouldRefreshPrimary = false;

  while (true) {
    if (loginAuditShuttingDown || epoch !== loginAuditRuntimeEpoch) {
      throw new Error('Login audit runtime reset or shutting down while acquiring audit pool');
    }

    if (shouldRefreshPrimary) {
      const refreshed = readLatestPrimaryPostgresDataSource(latestPrimary);
      if (!refreshed) {
        throw new Error('Primary PostgreSQL DataSource is no longer initialized');
      }
      latestPrimary = refreshed;
    }

    if (activeLoginAuditPoolTeardowns.size > 0) {
      const remainingMs = getRemainingAcquireMs();
      if (remainingMs <= 0) {
        throw new LoginAuditTimeoutError(boundedInitTimeoutMs);
      }
      const drained = await waitForActiveLoginAuditPoolTeardowns(remainingMs);
      if (!drained) {
        throw new LoginAuditTimeoutError(boundedInitTimeoutMs);
      }
      shouldRefreshPrimary = true;
      continue;
    }

    const currentMaster = getDataSourcePoolMaster(latestPrimary);

    if (
      loginAuditDataSource?.isInitialized &&
      loginAuditPoolOwner === latestPrimary &&
      loginAuditPoolOwnerMaster === currentMaster
    ) {
      return loginAuditDataSource;
    }

    if (
      loginAuditDataSourceInitPromise &&
      loginAuditPoolOwner === latestPrimary &&
      loginAuditPoolOwnerMaster === currentMaster
    ) {
      const remainingMs = getRemainingAcquireMs();
      if (remainingMs <= 0) {
        throw new LoginAuditTimeoutError(boundedInitTimeoutMs);
      }
      const outcome = await waitWithTimeout(loginAuditDataSourceInitPromise, remainingMs);
      if (!outcome.settled) {
        throw new LoginAuditTimeoutError(boundedInitTimeoutMs);
      }
      return outcome.value;
    }

    if (loginAuditDataSource || loginAuditDataSourceInitPromise) {
      const remainingMs = getRemainingAcquireMs();
      await closeLoginAuditPool({ waitTimeoutMs: Math.max(0, remainingMs) });
      shouldRefreshPrimary = true;
      continue;
    }

    const remainingInitMs = getRemainingAcquireMs();
    if (remainingInitMs <= 0) {
      throw new LoginAuditTimeoutError(boundedInitTimeoutMs);
    }

    loginAuditPoolGeneration += 1;
    const generation = loginAuditPoolGeneration;
    const candidate = new DataSource(buildLoginAuditDataSourceOptions(latestPrimary));
    const rawDestroy = candidate.destroy.bind(candidate);
    rawDataSourceDestroys.set(candidate, rawDestroy);
    candidate.destroy = () => destroyDataSourceSafely(candidate).then(() => undefined);
    loginAuditPoolOwner = latestPrimary;
    loginAuditPoolOwnerMaster = currentMaster;

    const runInit = async (): Promise<DataSource> => {
      const rawInit = candidate.initialize();
      let rawInitSettled = false;
      const settledRawInit = rawInit.then(
        () => {
          rawInitSettled = true;
        },
        () => {
          rawInitSettled = true;
        },
      );
      try {
        const outcome = await waitWithTimeout(rawInit, remainingInitMs);
        if (!outcome.settled) {
          throw new LoginAuditTimeoutError(boundedInitTimeoutMs);
        }

        const currentPrimary = readLatestPrimaryPostgresDataSource(latestPrimary);
        const currentPrimaryMaster = currentPrimary
          ? getDataSourcePoolMaster(currentPrimary)
          : undefined;
        if (
          loginAuditShuttingDown ||
          generation !== loginAuditPoolGeneration ||
          epoch !== loginAuditRuntimeEpoch ||
          currentPrimary !== latestPrimary ||
          currentPrimaryMaster !== currentMaster
        ) {
          throw new Error('Login audit pool closed or superseded before initialization completed');
        }

        loginAuditDataSource = candidate;
        return candidate;
      } catch (error) {
        const teardownPromise = startDataSourceTeardown(candidate);
        if (
          !rawInitSettled &&
          !candidate.isInitialized &&
          getDataSourcePoolMaster(candidate) == null
        ) {
          // If initialize() is still hung before creating driver.master, keep the replacement gate closed until it settles and tears down.
          void trackLoginAuditPoolTeardown(
            settledRawInit.then(() => startDataSourceTeardown(candidate)),
          );
        } else if (!rawInitSettled) {
          void settledRawInit.then(() => startDataSourceTeardown(candidate));
        }
        if (loginAuditPoolGeneration === generation) {
          loginAuditDataSource = null;
          loginAuditPoolOwner = null;
          loginAuditPoolOwnerMaster = undefined;
        }
        await waitWithTimeout(teardownPromise, LOGIN_AUDIT_POOL_TEARDOWN_WAIT_TIMEOUT_MS);
        throw error;
      } finally {
        if (loginAuditDataSourceInitPromise === initPromise) {
          loginAuditDataSourceInitPromise = null;
        }
      }
    };
    const initPromise: Promise<DataSource> = runInit();

    loginAuditDataSourceInitPromise = initPromise;
    return await initPromise;
  }
};

export interface LoginAuditOutcomeDropCounts {
  cap_skip: number;
  timeout: number;
  queue_overflow: number;
  write_error: number;
}

export interface LoginAuditDropCounts {
  success: LoginAuditOutcomeDropCounts;
  failure: LoginAuditOutcomeDropCounts;
}

const createEmptyOutcomeCounts = (): LoginAuditOutcomeDropCounts => ({
  cap_skip: 0,
  timeout: 0,
  queue_overflow: 0,
  write_error: 0,
});

const loginAuditDropCounts: LoginAuditDropCounts = {
  success: createEmptyOutcomeCounts(),
  failure: createEmptyOutcomeCounts(),
};

interface QueuedLoginSuccessAuditEntry {
  payload: CreateAuditEventInput;
  attempts: number;
  timeoutMs: number;
  retryDelayMs: number;
}

const loginAuditSuccessQueue: QueuedLoginSuccessAuditEntry[] = [];
let loginAuditQueueTimer: NodeJS.Timeout | null = null;
let drainingLoginAuditQueue = false;

const incrementLoginAuditDropCount = (
  outcome: 'success' | 'failure',
  reason: LoginAuditDropReason,
): void => {
  loginAuditDropCounts[outcome][reason] += 1;
  recordLoginAuditDropMetric(outcome, reason);
};

export const getLoginAuditDropCounts = (): LoginAuditDropCounts => ({
  success: { ...loginAuditDropCounts.success },
  failure: { ...loginAuditDropCounts.failure },
});

export const getLoginAuditSuccessQueueDepth = (): number => loginAuditSuccessQueue.length;

export const resetLoginAuditRuntimeForTests = (): void => {
  void closeLoginAuditPool({ stopQueue: true });
  loginAuditShuttingDown = false;
  missingAuditTableWarned = false;
  loginAuditDropCounts.success = createEmptyOutcomeCounts();
  loginAuditDropCounts.failure = createEmptyOutcomeCounts();
};

const resolveAuditTableTarget = (
  dataSource: DataSource,
): { schema?: string; tableName: string } => {
  let tableName = 'audit_events';
  let schema: string | undefined;

  if (
    typeof dataSource.hasMetadata === 'function' &&
    typeof dataSource.getMetadata === 'function' &&
    dataSource.hasMetadata(AuditEvent)
  ) {
    const metadata = dataSource.getMetadata(AuditEvent);
    if (typeof metadata.tableName === 'string' && metadata.tableName.trim().length > 0) {
      tableName = metadata.tableName.trim();
    }
    if (typeof metadata.schema === 'string' && metadata.schema.trim().length > 0) {
      schema = metadata.schema.trim();
    }
  }

  if (
    !schema &&
    dataSource.options &&
    'schema' in dataSource.options &&
    typeof dataSource.options.schema === 'string' &&
    dataSource.options.schema.trim().length > 0
  ) {
    schema = dataSource.options.schema.trim();
  }

  return { schema, tableName };
};

/**
 * Verify that the AuditEvent entity's PostgreSQL table exists in its resolved ORM schema
 * (falling back to search_path visibility when no explicit schema is configured).
 * Returns true when audit logging is disabled or when no DataSource query API is active (mocked unit tests).
 */
export const isAuditTableAvailable = async (): Promise<boolean> => {
  if (!isAuditAvailable()) {
    return false;
  }
  const dbReady = typeof isDatabaseInitialized === 'function' && isDatabaseInitialized();
  if (!dbReady) {
    return true;
  }
  try {
    return await runOutsideDatabaseTransaction(async () => {
      const dataSource = typeof getAppDataSource === 'function' ? getAppDataSource() : undefined;
      if (!dataSource || typeof dataSource.query !== 'function') {
        return true;
      }
      const { schema, tableName } = resolveAuditTableTarget(dataSource);
      const rows = schema
        ? ((await dataSource.query(
            `SELECT 1 AS exists_flag
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1
               AND c.relname = $2
               AND c.relkind IN ('r', 'p', 'f')
             LIMIT 1`,
            [schema, tableName],
          )) as Array<{ exists_flag?: number }> | undefined)
        : ((await dataSource.query(
            `SELECT 1 AS exists_flag
             FROM pg_catalog.pg_class c
             WHERE c.relname = $1
               AND c.relkind IN ('r', 'p', 'f')
               AND pg_catalog.pg_table_is_visible(c.oid)
             LIMIT 1`,
            [tableName],
          )) as Array<{ exists_flag?: number }> | undefined);
      const exists = Array.isArray(rows) && rows.length > 0;
      if (exists) {
        missingAuditTableWarned = false;
        return true;
      }
      if (!missingAuditTableWarned) {
        missingAuditTableWarned = true;
        const qualifiedTable = schema ? `${schema}.${tableName}` : tableName;
        logger.warn(
          `Audit logging is enabled in PostgreSQL mode, but table "${qualifiedTable}" does not exist. Apply docs/migrations/0016-audit-events.sql to enable audit storage.`,
        );
      }
      return false;
    });
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    const errorCode = extractSafeAuditErrorCode(error);
    logger.error('Failed to verify audit_events table availability', {
      errorName,
      ...(errorCode ? { errorCode } : {}),
    });
    return false;
  }
};

const withLoginAuditTimeout = async <T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return await work;
  }
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const safeWork = work.catch((lateError) => {
    if (timedOut) {
      return undefined as T;
    }
    throw lateError;
  });
  const timeoutPromise = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      onTimeout?.();
      reject(new LoginAuditTimeoutError(timeoutMs));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([safeWork, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
};

/**
 * Filter detail metadata to a fixed allowlist of scalar/ID-list fields.
 * Unknown keys, request bodies, credentials, and raw values are always dropped.
 */
export const sanitizeAuditDetail = (
  detail?: Record<string, unknown> | null,
): Record<string, AuditDetailValue> | null => {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
    return null;
  }

  const sanitized: Record<string, AuditDetailValue> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (!ALLOWED_DETAIL_KEYS.has(key) || value === undefined || value === null) {
      continue;
    }

    if (key === 'targetIds') {
      if (!Array.isArray(value)) continue;
      const ids = value
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => sanitizeDetailString(item.trim()));
      if (ids.length > MAX_BATCH_TARGET_IDS) {
        sanitized.targetIds = ids.slice(0, MAX_BATCH_TARGET_IDS);
        sanitized.truncated = true;
      } else {
        sanitized.targetIds = ids;
      }
      continue;
    }

    if (typeof value === 'string') {
      sanitized[key] = sanitizeDetailString(
        key === 'resourceUri' ? sanitizeResourceUriForAudit(value) : value,
      );
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      sanitized[key] = value;
    } else if (typeof value === 'boolean') {
      sanitized[key] = value;
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : null;
};

/**
 * Extract authenticated actor identity and request metadata from trusted Express context.
 */
const auditSurfaces = new WeakMap<object, 'admin_mcp'>();

/** Mark a server-built request as originating from a non-dashboard management surface. */
export const setAuditSurface = (req: Request, surface: 'admin_mcp'): void => {
  auditSurfaces.set(req, surface);
};

export const getAuditSurface = (req: Request): 'admin_mcp' | undefined => auditSurfaces.get(req);

export const extractAuditActor = (req: Request): AuditActorInfo => {
  const reqAny = req as Request & {
    user?: { username?: string };
    authVia?: unknown;
    bearerKey?: { id?: string };
    forwardAuthUser?: unknown;
    requestId?: unknown;
  };

  let actorVia: AuditActorVia = 'jwt';
  if (typeof reqAny.authVia === 'string' && VALID_ACTOR_VIA.has(reqAny.authVia as AuditActorVia)) {
    actorVia = reqAny.authVia as AuditActorVia;
  } else if (reqAny.bearerKey) {
    actorVia = 'bearer';
  } else if (reqAny.forwardAuthUser) {
    actorVia = 'forward-auth';
  }

  const actorUsername =
    typeof reqAny.user?.username === 'string' && reqAny.user.username.trim().length > 0
      ? reqAny.user.username.trim()
      : 'anonymous';
  const actorKeyId =
    actorVia === 'bearer' && typeof reqAny.bearerKey?.id === 'string' && reqAny.bearerKey.id.trim()
      ? reqAny.bearerKey.id.trim()
      : null;
  const { ip, requestId } = extractAuditRequestMetadata(req);

  return {
    actorUsername,
    actorVia,
    actorKeyId,
    ip,
    requestId,
  };
};

/**
 * Append a configuration audit event inside the current request's database transaction.
 * Failures abort the transaction and propagate so configuration writes cannot commit without audit.
 */
export const recordAuditEvent = async (
  req: Request,
  entry: RecordAuditInput,
): Promise<IAuditEvent | null> => {
  const auditDao = getSafeAuditDao();
  if (!auditDao) {
    return null;
  }

  if (isDatabaseInitialized() && !isInDatabaseTransaction()) {
    markTransactionAborted();
    throw new Error('Audit event requires an active database transaction');
  }

  const actor = extractAuditActor(req);
  const changedFields = entry.changedFields
    ? sanitizeChangedFields(entry.changedFields, entry.changedFieldAllowlist)
    : [];
  // Writes dispatched by the admin MCP endpoint carry a trusted surface marker
  // set server-side, never taken from the request body (ADR 0007 §7).
  const surface = getAuditSurface(req);
  const detail = sanitizeAuditDetail(surface ? { ...(entry.detail ?? {}), surface } : entry.detail);

  try {
    return await auditDao.create({
      actorUsername: actor.actorUsername,
      actorVia: actor.actorVia,
      actorKeyId: actor.actorKeyId,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      outcome: entry.outcome ?? 'success',
      changedFields: changedFields.length > 0 ? changedFields : null,
      detail,
      ip: actor.ip,
      requestId: actor.requestId,
    });
  } catch (error) {
    markTransactionAborted();
    throw error;
  }
};

type LoginAuditPersistAttemptResult =
  | { status: 'saved'; event: IAuditEvent }
  | { status: 'timeout'; commitDispatched: boolean }
  | { status: 'error'; error: unknown; commitDispatched: boolean };

let loginAuditQueueTimerIsBackoff = false;
let scheduleLoginAuditQueueDrainRef: ((delayMs?: number, forceImmediate?: boolean) => void) | null =
  null;

const logLoginAuditWriteFailure = (
  outcome: 'success' | 'failure',
  action: string,
  requestId: string | null,
  result: Exclude<LoginAuditPersistAttemptResult, { status: 'saved' }>,
  effectiveTimeoutMs: number,
  extra?: Record<string, string | number | boolean>,
): void => {
  if (result.status === 'timeout') {
    logger.error('Login audit write timed out', {
      action,
      outcome,
      requestId: requestId ?? 'none',
      timeoutMs: effectiveTimeoutMs,
      commitDispatched: result.commitDispatched,
      ...extra,
    });
    return;
  }
  const errorName = result.error instanceof Error ? result.error.name : 'UnknownError';
  const errorCode = extractSafeAuditErrorCode(result.error);
  logger.error('Login audit write failed', {
    action,
    outcome,
    requestId: requestId ?? 'none',
    errorName,
    ...(errorCode ? { errorCode } : {}),
    ...extra,
  });
};

const enqueueLoginSuccessAudit = (
  entry: QueuedLoginSuccessAuditEntry,
  epoch: number,
  requestId: string | null,
): boolean => {
  if (epoch !== loginAuditRuntimeEpoch) {
    return false;
  }
  if (loginAuditSuccessQueue.length >= MAX_LOGIN_AUDIT_SUCCESS_QUEUE_SIZE) {
    incrementLoginAuditDropCount('success', 'queue_overflow');
    logger.error('Login audit success queue full; dropping event', {
      action: LOCAL_LOGIN_SUCCESS_ACTION,
      outcome: 'success',
      requestId: requestId ?? 'none',
      maxQueueSize: MAX_LOGIN_AUDIT_SUCCESS_QUEUE_SIZE,
    });
    return false;
  }
  loginAuditSuccessQueue.push({
    ...entry,
    payload: {
      ...entry.payload,
      occurredAt: entry.payload.occurredAt ?? new Date(),
    },
  });
  return true;
};

const attemptPersistLoginAuditEvent = async (
  auditDao: { create(event: CreateAuditEventInput): Promise<IAuditEvent> },
  eventPayload: CreateAuditEventInput,
  effectiveTimeoutMs: number,
  hasFiniteTimeout: boolean,
  epoch: number,
): Promise<LoginAuditPersistAttemptResult> => {
  inFlightLoginAuditWrites += 1;
  let timedOut = false;
  let commitDispatched = false;
  let usedDedicatedPgRunner = false;

  const persistPromise = runOutsideDatabaseTransaction(async () => {
    const dataSource = typeof getAppDataSource === 'function' ? getAppDataSource() : undefined;
    const useDedicatedPgRunner =
      isDatabaseInitialized() &&
      Boolean(dataSource && typeof dataSource.createQueryRunner === 'function');

    if (!useDedicatedPgRunner || !dataSource) {
      return await auditDao.create(eventPayload);
    }

    usedDedicatedPgRunner = true;
    const deadline = hasFiniteTimeout ? Date.now() + effectiveTimeoutMs : null;
    const isOverdue = (): boolean => timedOut || (deadline !== null && Date.now() >= deadline);

    const initTimeoutMs =
      deadline !== null ? Math.max(1, Math.floor(deadline - Date.now())) : LOGIN_AUDIT_WRITE_TIMEOUT_MS;
    const targetDataSource = isRealInitializedPostgresDataSource(dataSource)
      ? await getOrCreateLoginAuditDataSource(dataSource, epoch, initTimeoutMs)
      : dataSource;
    if (isOverdue()) {
      throw new LoginAuditTimeoutError(effectiveTimeoutMs);
    }

    const runner = targetDataSource.createQueryRunner();
    try {
      // Wait for connect() before ever calling release() so TypeORM never marks an
      // unacquired runner as released and leaks the late-arriving pooled client.
      await runner.connect();
      if (isOverdue()) {
        throw new LoginAuditTimeoutError(effectiveTimeoutMs);
      }

      await runner.startTransaction();
      if (isOverdue()) {
        throw new LoginAuditTimeoutError(effectiveTimeoutMs);
      }

      if (deadline !== null) {
        const lockRemainingMs = Math.floor(deadline - Date.now());
        if (isOverdue() || lockRemainingMs <= 0) {
          throw new LoginAuditTimeoutError(effectiveTimeoutMs);
        }
        const lockTimeoutMs = Math.min(effectiveTimeoutMs, lockRemainingMs);
        await runner.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);

        const statementRemainingMs = Math.floor(deadline - Date.now());
        if (isOverdue() || statementRemainingMs <= 0) {
          throw new LoginAuditTimeoutError(effectiveTimeoutMs);
        }
        const statementTimeoutMs = Math.min(effectiveTimeoutMs, statementRemainingMs);
        await runner.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`);
      }
      if (isOverdue()) {
        throw new LoginAuditTimeoutError(effectiveTimeoutMs);
      }

      const { result } = runInDatabaseTransaction(runner, () => auditDao.create(eventPayload));
      const saved = await result;
      if (isOverdue()) {
        throw new LoginAuditTimeoutError(effectiveTimeoutMs);
      }
      // Once COMMIT is dispatched, a caller-side timeout leaves persistence outcome unknown; never auto-retry.
      commitDispatched = true;
      await runner.commitTransaction();
      return saved;
    } catch (err) {
      if (runner.isTransactionActive) {
        await runner.rollbackTransaction().catch(() => undefined);
      }
      throw err;
    } finally {
      if (!runner.isReleased) {
        await runner.release().catch(() => undefined);
      }
    }
  });

  // Hold the concurrency slot until the underlying DB write and connection release settle.
  const trackedPromise = persistPromise.finally(() => {
    inFlightLoginAuditWrites = Math.max(0, inFlightLoginAuditWrites - 1);
    if (
      epoch === loginAuditRuntimeEpoch &&
      loginAuditSuccessQueue.length > 0 &&
      inFlightLoginAuditWrites < MAX_CONCURRENT_LOGIN_AUDIT_WRITES
    ) {
      scheduleLoginAuditQueueDrainRef?.(0);
    }
  });

  try {
    const saved = await withLoginAuditTimeout(trackedPromise, effectiveTimeoutMs, () => {
      timedOut = true;
    });
    return { status: 'saved', event: saved };
  } catch (error) {
    if (error instanceof LoginAuditTimeoutError) {
      return {
        status: 'timeout',
        commitDispatched: usedDedicatedPgRunner ? commitDispatched : true,
      };
    }
    return {
      status: 'error',
      error,
      commitDispatched,
    };
  }
};

const drainLoginAuditSuccessQueue = async (): Promise<void> => {
  if (drainingLoginAuditQueue) {
    return;
  }
  const epoch = loginAuditRuntimeEpoch;
  drainingLoginAuditQueue = true;
  let backoffDelayMs: number | null = null;
  try {
    const runWorker = async (): Promise<void> => {
      while (
        epoch === loginAuditRuntimeEpoch &&
        backoffDelayMs === null &&
        loginAuditSuccessQueue.length > 0 &&
        inFlightLoginAuditWrites < MAX_CONCURRENT_LOGIN_AUDIT_WRITES
      ) {
        const entry = loginAuditSuccessQueue.shift();
        if (!entry) break;
        const auditDao = getSafeAuditDao();
        if (!auditDao) {
          break;
        }

        const timeoutMs = entry.timeoutMs;
        const hasFiniteTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
        const effectiveTimeoutMs = hasFiniteTimeout ? Math.max(1, Math.floor(timeoutMs)) : 0;

        const result = await attemptPersistLoginAuditEvent(
          auditDao,
          entry.payload,
          effectiveTimeoutMs,
          hasFiniteTimeout,
          epoch,
        );
        if (epoch !== loginAuditRuntimeEpoch) {
          return;
        }
        if (result.status === 'saved') {
          continue;
        }

        const reason: LoginAuditDropReason = result.status === 'timeout' ? 'timeout' : 'write_error';
        incrementLoginAuditDropCount('success', reason);
        const errorCode =
          result.status === 'error' ? extractSafeAuditErrorCode(result.error) : null;
        const isNonRetryableSchemaError = errorCode === '42P01';
        const nextAttempts = entry.attempts + 1;
        const canRetry =
          !result.commitDispatched &&
          !isNonRetryableSchemaError &&
          nextAttempts < MAX_LOGIN_AUDIT_SUCCESS_RETRY_ATTEMPTS;

        logLoginAuditWriteFailure(
          'success',
          LOCAL_LOGIN_SUCCESS_ACTION,
          entry.payload.requestId ?? null,
          result,
          effectiveTimeoutMs,
          {
            queuedAttempt: nextAttempts,
            willRetry: canRetry,
          },
        );

        if (canRetry) {
          if (
            enqueueLoginSuccessAudit(
              {
                ...entry,
                attempts: nextAttempts,
              },
              epoch,
              entry.payload.requestId ?? null,
            )
          ) {
            backoffDelayMs = Math.max(backoffDelayMs ?? 0, entry.retryDelayMs);
          }
        }
      }
    };

    const availableSlots = Math.max(
      0,
      Math.min(
        MAX_CONCURRENT_LOGIN_AUDIT_WRITES - inFlightLoginAuditWrites,
        loginAuditSuccessQueue.length,
      ),
    );
    if (availableSlots > 0) {
      await Promise.allSettled(Array.from({ length: availableSlots }, () => runWorker()));
    }
  } finally {
    drainingLoginAuditQueue = false;
    if (
      epoch === loginAuditRuntimeEpoch &&
      loginAuditSuccessQueue.length > 0 &&
      !loginAuditQueueTimer
    ) {
      if (backoffDelayMs !== null) {
        scheduleLoginAuditQueueDrainRef?.(backoffDelayMs);
      } else if (inFlightLoginAuditWrites < MAX_CONCURRENT_LOGIN_AUDIT_WRITES) {
        scheduleLoginAuditQueueDrainRef?.(0);
      }
    }
  }
};

const scheduleLoginAuditQueueDrain = (delayMs = 0, forceImmediate = false): void => {
  if (loginAuditQueueTimer) {
    if (!forceImmediate || delayMs > 0 || !loginAuditQueueTimerIsBackoff) {
      return;
    }
    clearTimeout(loginAuditQueueTimer);
    loginAuditQueueTimer = null;
  }
  const normalizedDelay = Math.max(0, Math.floor(delayMs));
  loginAuditQueueTimerIsBackoff = normalizedDelay > 0;
  loginAuditQueueTimer = setTimeout(() => {
    loginAuditQueueTimer = null;
    loginAuditQueueTimerIsBackoff = false;
    void drainLoginAuditSuccessQueue();
  }, normalizedDelay);
  loginAuditQueueTimer.unref?.();
};

scheduleLoginAuditQueueDrainRef = scheduleLoginAuditQueueDrain;

/**
 * Record a PostgreSQL local password sign-in attempt independently of any outer transaction.
 *
 * Best-effort policy (confirmed in #1683 / #1685):
 * - Audit failures/timeouts emit metrics and sanitized operational logs without altering HTTP login results.
 * - Success events that hit the concurrency cap or fail/time out before `COMMIT` is dispatched retry
 *   through a bounded in-memory queue (`overflow` counted); once `COMMIT` is dispatched, unknown outcomes never retry.
 * - Failure events drop immediately on concurrency cap saturation, failure, or timeout with per-outcome counters.
 */
export const recordLoginAuditEvent = async (
  req: Request,
  input: RecordLoginAuditInput,
  options?: { timeoutMs?: number; retryDelayMs?: number },
): Promise<IAuditEvent | null> => {
  if (loginAuditShuttingDown) {
    return null;
  }
  const auditDao = getSafeAuditDao();
  if (!auditDao) {
    return null;
  }

  const epoch = loginAuditRuntimeEpoch;
  const { ip, requestId } = extractAuditRequestMetadata(req);
  const timeoutMs = options?.timeoutMs ?? LOGIN_AUDIT_WRITE_TIMEOUT_MS;
  const hasFiniteTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const effectiveTimeoutMs = hasFiniteTimeout ? Math.max(1, Math.floor(timeoutMs)) : 0;
  const retryDelayMs = Math.max(
    0,
    Math.floor(options?.retryDelayMs ?? LOGIN_AUDIT_QUEUE_RETRY_DELAY_MS),
  );

  const isSuccess = input.outcome === 'success';
  const action = isSuccess ? LOCAL_LOGIN_SUCCESS_ACTION : LOCAL_LOGIN_FAILURE_ACTION;
  const occurredAt = new Date();

  // Preserve exact database usernames without trimming so whitespace-distinct accounts stay separable,
  // and keep unknown/lookup-error targets fixed at `unknown` so mistyped credentials are never stored.
  const actorUsername = isSuccess ? input.verifiedUsername : 'anonymous';
  const targetId = isSuccess
    ? input.verifiedUsername
    : 'verifiedTargetUsername' in input
      ? input.verifiedTargetUsername
      : 'unknown';
  const detail = isSuccess ? null : sanitizeAuditDetail({ reason: input.reason });

  const eventPayload: CreateAuditEventInput = {
    occurredAt,
    actorUsername,
    actorVia: 'password' as const,
    actorKeyId: null,
    action,
    targetType: 'user' as const,
    targetId,
    outcome: input.outcome,
    changedFields: null,
    detail,
    ip,
    requestId,
  };

  if (inFlightLoginAuditWrites >= MAX_CONCURRENT_LOGIN_AUDIT_WRITES) {
    incrementLoginAuditDropCount(input.outcome, 'cap_skip');
    if (isSuccess) {
      const queued = enqueueLoginSuccessAudit(
        {
          payload: eventPayload,
          attempts: 0,
          timeoutMs: effectiveTimeoutMs,
          retryDelayMs,
        },
        epoch,
        requestId,
      );
      if (queued) {
        logger.warn('Login audit write deferred to retry queue due to concurrency limit', {
          action,
          outcome: input.outcome,
          requestId: requestId ?? 'none',
          maxConcurrent: MAX_CONCURRENT_LOGIN_AUDIT_WRITES,
          queueDepth: loginAuditSuccessQueue.length,
        });
      }
    } else {
      logger.error('Login audit write skipped due to concurrency limit', {
        action,
        outcome: input.outcome,
        requestId: requestId ?? 'none',
        maxConcurrent: MAX_CONCURRENT_LOGIN_AUDIT_WRITES,
      });
    }
    return null;
  }

  const result = await attemptPersistLoginAuditEvent(
    auditDao,
    eventPayload,
    effectiveTimeoutMs,
    hasFiniteTimeout,
    epoch,
  );

  if (result.status === 'saved') {
    if (epoch === loginAuditRuntimeEpoch && loginAuditSuccessQueue.length > 0) {
      scheduleLoginAuditQueueDrain(0, true);
    }
    return result.event;
  }

  if (epoch !== loginAuditRuntimeEpoch) {
    return null;
  }

  const dropReason: LoginAuditDropReason = result.status === 'timeout' ? 'timeout' : 'write_error';
  incrementLoginAuditDropCount(input.outcome, dropReason);

  const errorCode = result.status === 'error' ? extractSafeAuditErrorCode(result.error) : null;
  const isNonRetryableSchemaError = errorCode === '42P01';
  let queuedForRetry = false;
  if (isSuccess && !result.commitDispatched && !isNonRetryableSchemaError) {
    queuedForRetry = enqueueLoginSuccessAudit(
      {
        payload: eventPayload,
        attempts: 1,
        timeoutMs: effectiveTimeoutMs,
        retryDelayMs,
      },
      epoch,
      requestId,
    );
    if (queuedForRetry) {
      scheduleLoginAuditQueueDrain(
        inFlightLoginAuditWrites < MAX_CONCURRENT_LOGIN_AUDIT_WRITES ? retryDelayMs : retryDelayMs,
      );
    }
  }

  logLoginAuditWriteFailure(input.outcome, action, requestId, result, effectiveTimeoutMs, {
    ...(isSuccess ? { queuedForRetry } : {}),
  });
  return null;
};

interface EncodedCursorPayload {
  v: 1;
  ts: string;
  id: string;
}

export const encodeAuditCursor = (cursor: IAuditCursor): string => {
  const payload: EncodedCursorPayload = {
    v: 1,
    ts: cursor.occurredAt.toISOString(),
    id: String(cursor.id),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
};

export const decodeAuditCursor = (raw: string): IAuditCursor | null => {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<EncodedCursorPayload>;
    if (decoded.v !== 1 || typeof decoded.ts !== 'string' || typeof decoded.id !== 'string') {
      return null;
    }
    if (!/^\d+$/.test(decoded.id)) {
      return null;
    }
    const numericId = BigInt(decoded.id);
    if (numericId < 1n || numericId > 9223372036854775807n) {
      return null;
    }
    const parsedDate = new Date(decoded.ts);
    if (!Number.isFinite(parsedDate.getTime())) {
      return null;
    }
    return {
      occurredAt: parsedDate,
      id: decoded.id,
    };
  } catch {
    return null;
  }
};

export const queryAuditEvents = async (
  limit: number,
  filter?: IAuditEventFilter,
  cursor?: IAuditCursor,
): Promise<IAuditPage> => {
  const auditDao = typeof getAuditDao === 'function' ? getAuditDao() : undefined;
  if (!auditDao) {
    throw new Error('Audit logging is only available in PostgreSQL database mode');
  }
  const { data, hasMore } = await auditDao.findByCursor(limit, filter, cursor);
  const last = hasMore && data.length > 0 ? data[data.length - 1] : null;
  return {
    data,
    limit,
    hasMore,
    nextCursor: last ? encodeAuditCursor({ occurredAt: last.occurredAt, id: last.id }) : null,
  };
};

export const AUDIT_CSV_COLUMNS = [
  'id',
  'occurredAt',
  'actorUsername',
  'actorVia',
  'actorKeyId',
  'action',
  'targetType',
  'targetId',
  'outcome',
  'changedFields',
  'detail',
  'ip',
  'requestId',
] as const;

export const AUDIT_CSV_HEADER = AUDIT_CSV_COLUMNS.join(',');

const CSV_FORMULA_PREFIX_RE = /^(?:[\t\r ]*[=+\-@]|[\t\r])/;

/**
 * Format a single CSV cell per RFC 4180 and neutralize spreadsheet formula injection
 * (`=`, `+`, `-`, `@`, leading tab/CR) by prefixing a single quote.
 */
export const sanitizeCsvCell = (value: unknown): string => {
  let raw: string;
  if (value === null || value === undefined) {
    raw = '';
  } else if (value instanceof Date) {
    raw = value.toISOString();
  } else if (typeof value === 'object') {
    raw = JSON.stringify(value);
  } else {
    raw = String(value);
  }

  const safe = CSV_FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
};

const toIsoTimestamp = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : String(value);

export const formatAuditEventAsCsvRow = (event: IAuditEvent): string =>
  [
    event.id,
    toIsoTimestamp(event.occurredAt),
    event.actorUsername,
    event.actorVia,
    event.actorKeyId ?? '',
    event.action,
    event.targetType,
    event.targetId,
    event.outcome,
    event.changedFields ?? '',
    event.detail ?? '',
    event.ip ?? '',
    event.requestId ?? '',
  ]
    .map(sanitizeCsvCell)
    .join(',');

export const formatAuditEventAsJsonlLine = (event: IAuditEvent): string =>
  JSON.stringify({
    id: event.id,
    occurredAt: toIsoTimestamp(event.occurredAt),
    actorUsername: event.actorUsername,
    actorVia: event.actorVia,
    actorKeyId: event.actorKeyId ?? null,
    action: event.action,
    targetType: event.targetType,
    targetId: event.targetId,
    outcome: event.outcome,
    changedFields: event.changedFields ?? null,
    detail: event.detail ?? null,
    ip: event.ip ?? null,
    requestId: event.requestId ?? null,
  });

export const formatAuditEventsExport = (
  events: IAuditEvent[],
  format: AuditExportFormat,
): string => {
  if (format === 'csv') {
    const lines = [AUDIT_CSV_HEADER, ...events.map(formatAuditEventAsCsvRow)];
    return `${lines.join('\n')}\n`;
  }
  if (events.length === 0) {
    return '';
  }
  return `${events.map(formatAuditEventAsJsonlLine).join('\n')}\n`;
};

/**
 * Collect audit events across keyset cursor pages up to `maxRows` for bounded export.
 */
export const exportAuditEvents = async (
  filter?: IAuditEventFilter,
  options?: { maxRows?: number; batchSize?: number },
): Promise<{ events: IAuditEvent[]; truncated: boolean }> => {
  const auditDao = typeof getAuditDao === 'function' ? getAuditDao() : undefined;
  if (!auditDao) {
    throw new Error('Audit logging is only available in PostgreSQL database mode');
  }

  const maxRows = Math.min(
    AUDIT_EXPORT_MAX_ROWS,
    Math.max(1, options?.maxRows ?? AUDIT_EXPORT_MAX_ROWS),
  );
  const batchSize = Math.min(
    AUDIT_EXPORT_BATCH_SIZE,
    Math.max(1, options?.batchSize ?? AUDIT_EXPORT_BATCH_SIZE),
  );

  const events: IAuditEvent[] = [];
  let cursor: IAuditCursor | undefined;
  let truncated = false;

  while (events.length < maxRows) {
    const remaining = maxRows - events.length;
    const pageLimit = Math.min(batchSize, remaining);
    const { data, hasMore } = await auditDao.findByCursor(pageLimit, filter, cursor);
    if (data.length === 0) {
      break;
    }
    events.push(...data);
    if (!hasMore) {
      break;
    }
    if (events.length >= maxRows) {
      truncated = true;
      break;
    }
    const last = data[data.length - 1];
    cursor = {
      occurredAt: last.occurredAt instanceof Date ? last.occurredAt : new Date(last.occurredAt),
      id: last.id,
    };
  }

  return { events, truncated };
};

export const normalizeAuditRetentionDays = (value: unknown): number | null => {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return null;
  }
  if (value < MIN_AUDIT_RETENTION_DAYS || value > MAX_AUDIT_RETENTION_DAYS) {
    return null;
  }
  return value;
};

/**
 * Prune expired audit rows according to `retentionDaysOverride` or configured `audit.retentionDays`.
 * Coordinates concurrent replicas with a dedicated PostgreSQL transaction-scoped advisory lock.
 */
export const pruneExpiredAuditEvents = async (
  retentionDaysOverride?: number,
): Promise<{ deletedCount: number; retentionDays: number; skipped: boolean }> => {
  const auditDao = getSafeAuditDao();
  if (!auditDao) {
    return { deletedCount: 0, retentionDays: DEFAULT_AUDIT_RETENTION_DAYS, skipped: true };
  }

  let retentionDays: number;
  if (retentionDaysOverride !== undefined) {
    const normalized = normalizeAuditRetentionDays(retentionDaysOverride);
    if (normalized === null) {
      throw new Error(
        `Audit retention days must be an integer between ${MIN_AUDIT_RETENTION_DAYS} and ${MAX_AUDIT_RETENTION_DAYS}`,
      );
    }
    retentionDays = normalized;
  } else {
    const systemConfig = await getSystemConfigDao().get();
    retentionDays =
      normalizeAuditRetentionDays(systemConfig?.audit?.retentionDays) ??
      DEFAULT_AUDIT_RETENTION_DAYS;
  }

  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);

  if (!isDatabaseInitialized()) {
    const deletedCount = await auditDao.deleteOlderThan(cutoff);
    return { deletedCount, retentionDays, skipped: false };
  }

  const runner = getAppDataSource().createQueryRunner();
  try {
    await runner.connect();
    await runner.startTransaction();
    const [{ locked }] = await runner.query(
      'SELECT pg_try_advisory_xact_lock($1, 0) AS locked',
      [AUDIT_RETENTION_LOCK_CLASS],
    );
    if (!locked) {
      await runner.rollbackTransaction();
      return { deletedCount: 0, retentionDays, skipped: true };
    }
    const { result: deletionPromise } = runInDatabaseTransaction(runner, () =>
      auditDao.deleteOlderThan(cutoff),
    );
    const deletedCount = await deletionPromise;
    await runner.commitTransaction();
    return { deletedCount, retentionDays, skipped: false };
  } catch (error) {
    if (runner.isTransactionActive) {
      await runner.rollbackTransaction().catch(() => undefined);
    }
    throw error;
  } finally {
    if (!runner.isReleased) {
      await runner.release().catch(() => undefined);
    }
  }
};

let retentionTimer: NodeJS.Timeout | null = null;

export const startAuditRetentionScheduler = (): void => {
  if (retentionTimer || !isAuditAvailable()) {
    return;
  }
  retentionTimer = setInterval(() => {
    void pruneExpiredAuditEvents().catch((error) => {
      logger.error('Scheduled audit retention cleanup failed:', error);
    });
  }, AUDIT_RETENTION_INTERVAL_MS);
  retentionTimer.unref();
};

export const stopAuditRetentionScheduler = (): void => {
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
  if (loginAuditQueueTimer) {
    clearTimeout(loginAuditQueueTimer);
    loginAuditQueueTimer = null;
  }
  loginAuditQueueTimerIsBackoff = false;
};
