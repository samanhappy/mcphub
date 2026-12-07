import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request } from 'express';
import { getAuditDao, getSystemConfigDao, isAuditLoggingEnabled } from '../dao/DaoFactory.js';
import { getAppDataSource, isDatabaseInitialized } from '../db/connection.js';
import {
  isInDatabaseTransaction,
  markTransactionAborted,
  runInDatabaseTransaction,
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

export const DEFAULT_AUDIT_RETENTION_DAYS = 365;
export const MIN_AUDIT_RETENTION_DAYS = 1;
export const MAX_AUDIT_RETENTION_DAYS = 3650;
export const AUDIT_RETENTION_LOCK_CLASS = 1530;
export const MAX_BATCH_TARGET_IDS = 50;
export const AUDIT_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const AUDIT_EXPORT_BATCH_SIZE = 500;
export const AUDIT_EXPORT_MAX_ROWS = 10_000;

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

export interface AuditActorInfo {
  actorUsername: string;
  actorVia: AuditActorVia;
  actorKeyId: string | null;
  ip: string | null;
  requestId: string | null;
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
  const ip = normalizeAuditIp(req.ip);
  const requestId =
    typeof reqAny.requestId === 'string' && reqAny.requestId.trim().length > 0
      ? reqAny.requestId.trim().slice(0, 128)
      : null;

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
  const detail = sanitizeAuditDetail(entry.detail);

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
};
