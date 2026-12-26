import { Request, Response } from 'express';
import { getActivityDao, isActivityLoggingEnabled } from '../dao/DaoFactory.js';
import { IActivityFilter, IUser } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { requireAdmin } from '../utils/requireAdmin.js';

function getActivityReadScope(req: Request, res: Response): { ownerId?: string } | null {
  const { user } = req as Request & { user?: Pick<IUser, 'id' | 'isAdmin'> };
  if (user?.isAdmin) return {};
  if (user?.id) {
    res.setHeader('Cache-Control', 'no-store');
    return { ownerId: user.id };
  }

  res.status(403).json({ success: false, message: 'Admin privileges required' });
  return null;
}

const parseIsoDate = (raw: unknown): Date | null => {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = new Date(raw.trim());
  return Number.isFinite(parsed.getTime()) ? parsed : null;
};

/**
 * Parse an optional pagination query value. Missing or empty values keep the
 * fallback. A provided value must be a positive integer: `0`, `1.5`, and `abc`
 * are rejected instead of being replaced with the default.
 */
const parsePaginationQuery = (raw: unknown, fallback: number): number | null => {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return null;
  }
  return parsed;
};

/**
 * Copy the startDate/endDate query params into the filter. Answers 400 and
 * returns false when a provided value is not a date; an empty value is ignored.
 */
function applyDateFilters(req: Request, res: Response, filter: IActivityFilter): boolean {
  for (const key of ['startDate', 'endDate'] as const) {
    if (!req.query[key]) continue;
    const date = parseIsoDate(req.query[key]);
    if (!date) {
      res.status(400).json({ success: false, message: `Invalid ${key}` });
      return false;
    }
    filter[key] = date;
  }
  return true;
}

/**
 * Check if activity feature is available (database mode only)
 */
export const checkActivityAvailable = async (req: Request, res: Response): Promise<void> => {
  res.json({
    success: true,
    data: {
      available: isActivityLoggingEnabled(),
    },
  });
};

/**
 * Get paginated list of activities
 */
export const getActivities = async (req: Request, res: Response): Promise<void> => {
  const scope = getActivityReadScope(req, res);
  if (!scope) return;
  const { ownerId } = scope;

  try {
    const activityDao = getActivityDao();
    if (!activityDao) {
      res.status(404).json({
        success: false,
        message: 'Activity logging is only available in database mode',
      });
      return;
    }

    // A provided page or limit must be a positive integer. Falling back to the
    // defaults for `0` or a typo would hide the range checks below.
    const page = parsePaginationQuery(req.query.page, 1);
    const limit = parsePaginationQuery(req.query.limit, 20);

    if (page === null) {
      res.status(400).json({
        success: false,
        message: 'Page number must be greater than 0',
      });
      return;
    }

    if (limit === null || limit > 100) {
      res.status(400).json({
        success: false,
        message: 'Limit must be between 1 and 100',
      });
      return;
    }

    // Build filter from query parameters
    const filter: IActivityFilter = {};
    if (req.query.server) {
      filter.server = req.query.server as string;
    }
    if (req.query.tool) {
      filter.tool = req.query.tool as string;
    }
    if (req.query.status && (req.query.status === 'success' || req.query.status === 'error')) {
      filter.status = req.query.status as 'success' | 'error';
    }
    if (req.query.group) {
      filter.group = req.query.group as string;
    }
    if (!ownerId && req.query.username) {
      filter.username = req.query.username as string;
    }
    if (req.query.keyId) {
      filter.keyId = req.query.keyId as string;
    }
    if (req.query.keyName) {
      filter.keyName = req.query.keyName as string;
    }
    if (!applyDateFilters(req, res, filter)) {
      return;
    }

    const result = await activityDao.findPaginated(page, limit, filter, ownerId);

    res.json({
      success: true,
      data: result.data,
      pagination: {
        page: result.page,
        limit: result.limit,
        total: result.total,
        totalPages: result.totalPages,
        hasNextPage: result.page < result.totalPages,
        hasPrevPage: result.page > 1,
      },
    });
  } catch (error) {
    logger.error('Error fetching activities:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch activities',
    });
  }
};

/**
 * Get activity by ID (for viewing full details including input/output)
 */
export const getActivityById = async (req: Request, res: Response): Promise<void> => {
  const scope = getActivityReadScope(req, res);
  if (!scope) return;
  const { ownerId } = scope;

  try {
    const activityDao = getActivityDao();
    if (!activityDao) {
      res.status(404).json({
        success: false,
        message: 'Activity logging is only available in database mode',
      });
      return;
    }

    const { id } = req.params;
    const activity = await activityDao.findById(id, ownerId);

    if (!activity) {
      res.status(404).json({
        success: false,
        message: 'Activity not found',
      });
      return;
    }

    res.json({
      success: true,
      data: activity,
    });
  } catch (error) {
    logger.error('Error fetching activity:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch activity',
    });
  }
};

/**
 * Get activity statistics
 */
export const getActivityStats = async (req: Request, res: Response): Promise<void> => {
  const scope = getActivityReadScope(req, res);
  if (!scope) return;
  const { ownerId } = scope;

  try {
    const activityDao = getActivityDao();
    if (!activityDao) {
      res.status(404).json({
        success: false,
        message: 'Activity logging is only available in database mode',
      });
      return;
    }

    // Build filter from query parameters
    const filter: IActivityFilter = {};
    if (req.query.server) {
      filter.server = req.query.server as string;
    }
    if (req.query.tool) {
      filter.tool = req.query.tool as string;
    }
    if (req.query.status && (req.query.status === 'success' || req.query.status === 'error')) {
      filter.status = req.query.status as 'success' | 'error';
    }
    if (req.query.group) {
      filter.group = req.query.group as string;
    }
    if (!ownerId && req.query.username) {
      filter.username = req.query.username as string;
    }
    if (req.query.keyId) {
      filter.keyId = req.query.keyId as string;
    }
    if (req.query.keyName) {
      filter.keyName = req.query.keyName as string;
    }
    if (!applyDateFilters(req, res, filter)) {
      return;
    }

    const stats = await activityDao.getStats(filter, ownerId);

    res.json({
      success: true,
      data: stats,
    });
  } catch (error) {
    logger.error('Error fetching activity stats:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch activity statistics',
    });
  }
};

/**
 * Get distinct filter options (servers, tools, groups)
 */
export const getActivityFilterOptions = async (req: Request, res: Response): Promise<void> => {
  const scope = getActivityReadScope(req, res);
  if (!scope) return;
  const { ownerId } = scope;

  try {
    const activityDao = getActivityDao();
    if (!activityDao) {
      res.status(404).json({
        success: false,
        message: 'Activity logging is only available in database mode',
      });
      return;
    }

    const [servers, tools, groups, usernames, keyNames] = await Promise.all([
      activityDao.getDistinctServers(ownerId),
      activityDao.getDistinctTools(ownerId),
      activityDao.getDistinctGroups(ownerId),
      ownerId ? [] : activityDao.getDistinctUsernames(),
      activityDao.getDistinctKeyNames(ownerId),
    ]);

    res.json({
      success: true,
      data: {
        servers,
        tools,
        groups,
        usernames,
        keyNames,
      },
    });
  } catch (error) {
    logger.error('Error fetching filter options:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch filter options',
    });
  }
};

// Earliest cutoff accepted by the cleanup endpoint: 0001-01-01T00:00:00Z.
const MIN_CLEANUP_CUTOFF_TIME = new Date('0001-01-01T00:00:00.000Z').getTime();

/**
 * Delete old activity records
 */
export const deleteOldActivities = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAdmin(req, res))) return;

  try {
    const activityDao = getActivityDao();
    if (!activityDao) {
      res.status(404).json({
        success: false,
        message: 'Activity logging is only available in database mode',
      });
      return;
    }

    // Default to 30 days if not specified. A value that is given must be a
    // whole number of days: falling back to 30 for `0` or a typo, or rounding
    // `1.5` down to 1, would delete records the caller did not ask to delete.
    let daysOld = 30;
    const rawDaysOld = req.query.daysOld;
    if (rawDaysOld !== undefined && rawDaysOld !== '') {
      const parsed = typeof rawDaysOld === 'string' ? Number(rawDaysOld) : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        res.status(400).json({
          success: false,
          message: 'daysOld must be a positive integer',
        });
        return;
      }
      daysOld = parsed;
    }

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysOld);
    // A huge daysOld can yield an invalid Date, or a date the database cannot
    // store (PostgreSQL timestamps stop at 4713 BC), which would surface as a
    // 500 from the query. No activity predates year 1, so reject anything
    // earlier; the negated comparison also catches an invalid (NaN) date.
    if (!(cutoffDate.getTime() >= MIN_CLEANUP_CUTOFF_TIME)) {
      res.status(400).json({
        success: false,
        message: 'daysOld is too large',
      });
      return;
    }

    const deletedCount = await activityDao.deleteOlderThan(cutoffDate);

    res.json({
      success: true,
      data: {
        deletedCount,
        cutoffDate: cutoffDate.toISOString(),
      },
    });
  } catch (error) {
    logger.error('Error deleting old activities:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete old activities',
    });
  }
};
