import type { Request, Response } from 'express';
import { isAuditLoggingEnabled } from '../dao/DaoFactory.js';
import {
  AUDIT_EXPORT_MAX_ROWS,
  type AuditExportFormat,
  decodeAuditCursor,
  exportAuditEvents,
  formatAuditEventsExport,
  isAuditTableAvailable,
  MAX_AUDIT_RETENTION_DAYS,
  MIN_AUDIT_RETENTION_DAYS,
  normalizeAuditRetentionDays,
  pruneExpiredAuditEvents,
  queryAuditEvents,
} from '../services/auditService.js';
import {
  authorizationEngine,
  resolveAuthorizationSubject,
} from '../services/authorization/index.js';
import type { AuthorizationAction } from '../services/authorization/types.js';
import type { AuditTargetType, IAuditEventFilter } from '../types/index.js';
import { logger } from '../utils/logger.js';

const VALID_TARGET_TYPES = new Set<AuditTargetType>([
  'server',
  'group',
  'bearer_key',
  'user',
  'system_config',
  'template',
  'skill',
]);

const parseIsoDate = (raw: unknown): Date | null => {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = new Date(raw.trim());
  return Number.isFinite(parsed.getTime()) ? parsed : null;
};

const parseAuditFilterFromQuery = (req: Request, res: Response): IAuditEventFilter | null => {
  const filter: IAuditEventFilter = {};
  if (typeof req.query.actor === 'string' && req.query.actor.length > 0) {
    filter.actor = req.query.actor;
  }
  if (typeof req.query.actionPrefix === 'string' && req.query.actionPrefix.trim()) {
    filter.actionPrefix = req.query.actionPrefix.trim();
  }
  if (req.query.targetType !== undefined) {
    if (
      typeof req.query.targetType !== 'string' ||
      !VALID_TARGET_TYPES.has(req.query.targetType as AuditTargetType)
    ) {
      res.status(400).json({ success: false, message: 'Invalid targetType' });
      return null;
    }
    filter.targetType = req.query.targetType as AuditTargetType;
  }
  if (typeof req.query.targetId === 'string' && req.query.targetId.length > 0) {
    filter.targetId = req.query.targetId;
  }
  if (req.query.startDate !== undefined) {
    const startDate = parseIsoDate(req.query.startDate);
    if (!startDate) {
      res.status(400).json({ success: false, message: 'Invalid startDate' });
      return null;
    }
    filter.startDate = startDate;
  }
  if (req.query.endDate !== undefined) {
    const endDate = parseIsoDate(req.query.endDate);
    if (!endDate) {
      res.status(400).json({ success: false, message: 'Invalid endDate' });
      return null;
    }
    filter.endDate = endDate;
  }
  return filter;
};

const requireAuditPermission = async (
  req: Request,
  res: Response,
  action: Extract<AuthorizationAction, 'audit.read' | 'audit.export' | 'audit.manage'>,
): Promise<boolean> => {
  try {
    const decision = await authorizationEngine.evaluate({
      subject: resolveAuthorizationSubject({ principal: (req as any).user ?? null }),
      action,
      resource: { type: 'system' },
      context: { routeKind: 'dashboard_api' },
    });
    if (decision.allowed) {
      return true;
    }
  } catch (error) {
    logger.error(`Audit permission check failed for ${action}:`, error);
  }
  res.status(403).json({
    success: false,
    message: 'Forbidden',
  });
  return false;
};

/**
 * Check if audit logging is available (PostgreSQL database mode only).
 */
export const checkAuditAvailable = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAuditPermission(req, res, 'audit.read'))) return;
  const available = await isAuditTableAvailable();
  res.json({
    success: true,
    data: {
      available,
    },
  });
};

/**
 * Query configuration audit events with stable keyset cursor pagination.
 */
export const getAuditEvents = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAuditPermission(req, res, 'audit.read'))) return;

  if (!isAuditLoggingEnabled()) {
    res.status(404).json({
      success: false,
      message: 'Audit logging is only available in PostgreSQL database mode',
    });
    return;
  }

  try {
    let limit = 50;
    if (req.query.limit !== undefined) {
      const parsedLimit = Number(req.query.limit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        res.status(400).json({
          success: false,
          message: 'Limit must be an integer between 1 and 100',
        });
        return;
      }
      limit = parsedLimit;
    }

    let cursor;
    if (req.query.cursor !== undefined) {
      if (typeof req.query.cursor !== 'string' || !req.query.cursor.trim()) {
        res.status(400).json({ success: false, message: 'Invalid cursor' });
        return;
      }
      const decoded = decodeAuditCursor(req.query.cursor.trim());
      if (!decoded) {
        res.status(400).json({ success: false, message: 'Invalid cursor' });
        return;
      }
      cursor = decoded;
    }

    const filter = parseAuditFilterFromQuery(req, res);
    if (!filter) {
      return;
    }

    const page = await queryAuditEvents(limit, filter, cursor);
    res.json({
      success: true,
      data: page.data,
      pagination: {
        limit: page.limit,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      },
    });
  } catch (error) {
    logger.error('Error fetching audit events:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch audit events',
    });
  }
};

/**
 * Export configuration audit events as JSONL or CSV (bounded to AUDIT_EXPORT_MAX_ROWS).
 */
export const exportAuditEventsHandler = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAuditPermission(req, res, 'audit.export'))) return;

  if (!isAuditLoggingEnabled()) {
    res.status(404).json({
      success: false,
      message: 'Audit logging is only available in PostgreSQL database mode',
    });
    return;
  }

  let format: AuditExportFormat = 'jsonl';
  if (req.query.format !== undefined) {
    if (req.query.format !== 'jsonl' && req.query.format !== 'csv') {
      res.status(400).json({
        success: false,
        message: 'Invalid format; must be jsonl or csv',
      });
      return;
    }
    format = req.query.format;
  }

  let maxRows = AUDIT_EXPORT_MAX_ROWS;
  if (req.query.maxRows !== undefined) {
    const parsedMax = Number(req.query.maxRows);
    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > AUDIT_EXPORT_MAX_ROWS) {
      res.status(400).json({
        success: false,
        message: `maxRows must be an integer between 1 and ${AUDIT_EXPORT_MAX_ROWS}`,
      });
      return;
    }
    maxRows = parsedMax;
  }

  const filter = parseAuditFilterFromQuery(req, res);
  if (!filter) {
    return;
  }

  try {
    const { events, truncated } = await exportAuditEvents(filter, { maxRows });
    const body = formatAuditEventsExport(events, format);
    const dateStamp = new Date().toISOString().slice(0, 10);
    const filename = `mcphub-audit-${dateStamp}.${format}`;

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Audit-Export-Count', String(events.length));
    res.setHeader('X-Audit-Export-Truncated', truncated ? 'true' : 'false');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Disposition, X-Audit-Export-Count, X-Audit-Export-Truncated',
    );
    res.setHeader(
      'Content-Type',
      format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.status(200).send(body);
  } catch (error) {
    logger.error('Error exporting audit events:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to export audit events',
    });
  }
};

/**
 * Prune expired audit events using configured or explicit retention days.
 */
export const cleanupAuditEvents = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAuditPermission(req, res, 'audit.manage'))) return;

  if (!isAuditLoggingEnabled()) {
    res.status(404).json({
      success: false,
      message: 'Audit logging is only available in PostgreSQL database mode',
    });
    return;
  }

  try {
    let retentionDaysOverride: number | undefined;
    const rawDays = req.query.days;
    if (rawDays !== undefined) {
      const parsedDays = normalizeAuditRetentionDays(Number(rawDays));
      if (parsedDays === null) {
        res.status(400).json({
          success: false,
          message: `Retention days must be an integer between ${MIN_AUDIT_RETENTION_DAYS} and ${MAX_AUDIT_RETENTION_DAYS}`,
        });
        return;
      }
      retentionDaysOverride = parsedDays;
    }

    const result = await pruneExpiredAuditEvents(retentionDaysOverride);
    if (result.skipped) {
      res.status(409).json({
        success: false,
        message: 'Audit cleanup is already running on another worker; try again later',
        data: result,
      });
      return;
    }
    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    logger.error('Error cleaning up audit events:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to clean up audit events',
    });
  }
};
