import type { Request, Response } from 'express';
import { isAuditLoggingEnabled } from '../dao/DaoFactory.js';
import {
  decodeAuditCursor,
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
]);

const parseIsoDate = (raw: unknown): Date | null => {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = new Date(raw.trim());
  return Number.isFinite(parsed.getTime()) ? parsed : null;
};

const requireAuditPermission = async (
  req: Request,
  res: Response,
  action: Extract<AuthorizationAction, 'audit.read' | 'audit.manage'>,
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
  res.json({
    success: true,
    data: {
      available: isAuditLoggingEnabled(),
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

    const filter: IAuditEventFilter = {};
    if (typeof req.query.actor === 'string' && req.query.actor.trim()) {
      filter.actor = req.query.actor.trim();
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
        return;
      }
      filter.targetType = req.query.targetType as AuditTargetType;
    }
    if (typeof req.query.targetId === 'string' && req.query.targetId.trim()) {
      filter.targetId = req.query.targetId.trim();
    }
    if (req.query.startDate !== undefined) {
      const startDate = parseIsoDate(req.query.startDate);
      if (!startDate) {
        res.status(400).json({ success: false, message: 'Invalid startDate' });
        return;
      }
      filter.startDate = startDate;
    }
    if (req.query.endDate !== undefined) {
      const endDate = parseIsoDate(req.query.endDate);
      if (!endDate) {
        res.status(400).json({ success: false, message: 'Invalid endDate' });
        return;
      }
      filter.endDate = endDate;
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
