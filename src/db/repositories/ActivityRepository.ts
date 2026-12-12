import {
  Repository,
  Between,
  LessThanOrEqual,
  Like,
  MoreThanOrEqual,
  FindOptionsWhere,
} from 'typeorm';
import { Activity } from '../entities/Activity.js';
import { getAppDataSource } from '../connection.js';
import { IActivityFilter, IActivityStats } from '../../types/index.js';

const personalActivityFields = {
  id: true,
  timestamp: true,
  server: true,
  tool: true,
  duration: true,
  status: true,
  group: true,
  username: true,
  keyId: true,
  keyName: true,
  sourceIp: true,
} as const;

/**
 * Repository for Activity entity
 */
export class ActivityRepository {
  private get repository(): Repository<Activity> {
    return getAppDataSource().getRepository(Activity);
  }

  /**
   * Create a new activity record
   */
  async create(activity: Omit<Activity, 'id'>): Promise<Activity> {
    const newActivity = this.repository.create(activity);
    return await this.repository.save(newActivity);
  }

  /**
   * Find activity by ID
   */
  async findById(id: string, ownerId?: string): Promise<Activity | null> {
    return await this.repository.findOne(
      ownerId
        ? {
            where: { id, ownerId },
            select: { ...personalActivityFields, input: true, output: true },
          }
        : { where: { id } },
    );
  }

  /**
   * Build where clause from filter
   */
  private buildWhereClause(filter?: IActivityFilter, ownerId?: string): FindOptionsWhere<Activity> {
    const where: FindOptionsWhere<Activity> = ownerId ? { ownerId } : {};

    if (filter?.server) {
      where.server = Like(`%${filter.server}%`);
    }
    if (filter?.tool) {
      where.tool = Like(`%${filter.tool}%`);
    }
    if (filter?.status) {
      where.status = filter.status;
    }
    if (filter?.group) {
      where.group = Like(`%${filter.group}%`);
    }
    if (!ownerId && filter?.username) {
      where.username = Like(`%${filter.username}%`);
    }
    if (filter?.keyId) {
      where.keyId = filter.keyId;
    }
    if (filter?.keyName) {
      where.keyName = Like(`%${filter.keyName}%`);
    }
    if (filter?.startDate && filter?.endDate) {
      where.timestamp = Between(filter.startDate, filter.endDate);
    } else if (filter?.startDate) {
      where.timestamp = MoreThanOrEqual(filter.startDate);
    } else if (filter?.endDate) {
      where.timestamp = LessThanOrEqual(filter.endDate);
    }

    return where;
  }

  /**
   * Find activities with pagination and filtering
   */
  async findPaginated(
    page: number,
    limit: number,
    filter?: IActivityFilter,
    ownerId?: string,
  ): Promise<{ data: Activity[]; total: number }> {
    const skip = (page - 1) * limit;
    const where = this.buildWhereClause(filter, ownerId);

    const [data, total] = await this.repository.findAndCount({
      where,
      select: ownerId ? personalActivityFields : undefined,
      order: { timestamp: 'DESC' },
      skip,
      take: limit,
    });

    return { data, total };
  }

  /**
   * Get activity statistics
   */
  async getStats(filter?: IActivityFilter, ownerId?: string): Promise<IActivityStats> {
    const where = this.buildWhereClause(filter, ownerId);

    // Get total count
    const totalCalls = await this.repository.count({ where });

    // Get success count
    const successWhere = { ...where, status: 'success' };
    const successCount = await this.repository.count({ where: successWhere });

    // Get error count
    const errorWhere = { ...where, status: 'error' };
    const errorCount = await this.repository.count({ where: errorWhere });

    const avgDuration =
      totalCalls > 0 ? Math.round((await this.repository.average('duration', where)) ?? 0) : 0;

    return {
      totalCalls,
      successCount,
      errorCount,
      avgDuration,
    };
  }

  /**
   * Delete activities older than specified date
   */
  async deleteOlderThan(date: Date): Promise<number> {
    const result = await this.repository
      .createQueryBuilder()
      .delete()
      .where('timestamp < :date', { date })
      .execute();

    return result.affected || 0;
  }

  /**
   * Get distinct values for filter dropdowns
   */
  async getDistinctServers(ownerId?: string): Promise<string[]> {
    return this.getDistinctValues('server', ownerId);
  }

  async getDistinctTools(ownerId?: string): Promise<string[]> {
    return this.getDistinctValues('tool', ownerId);
  }

  async getDistinctGroups(ownerId?: string): Promise<string[]> {
    return this.getDistinctValues('group_name', ownerId);
  }

  async getDistinctUsernames(): Promise<string[]> {
    return this.getDistinctValues('username');
  }

  async getDistinctKeyNames(ownerId?: string): Promise<string[]> {
    return this.getDistinctValues('key_name', ownerId);
  }

  private async getDistinctValues(
    column: 'server' | 'tool' | 'group_name' | 'username' | 'key_name',
    ownerId?: string,
  ): Promise<string[]> {
    const field = `activity.${column}`;
    const query = this.repository
      .createQueryBuilder('activity')
      .select(`DISTINCT ${field}`, 'value')
      .where(`${field} IS NOT NULL`)
      .orderBy(field, 'ASC');
    if (ownerId) query.andWhere('activity.owner_id = :ownerId', { ownerId });
    const result = await query.getRawMany<{ value: string }>();
    return result.map(({ value }) => value);
  }
}

export default ActivityRepository;
