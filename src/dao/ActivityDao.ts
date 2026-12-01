import { IActivity, IActivityFilter, IActivityStats } from '../types/index.js';
import { PaginatedResult } from './index.js';
import { ActivityRepository } from '../db/repositories/ActivityRepository.js';

type NewActivity = Omit<IActivity, 'id'> & { ownerId?: string };

/**
 * Activity DAO interface - only available in database mode
 */
export interface ActivityDao {
  create(activity: NewActivity): Promise<IActivity>;
  findById(id: string, ownerId?: string): Promise<IActivity | null>;
  findPaginated(
    page: number,
    limit: number,
    filter?: IActivityFilter,
    ownerId?: string,
  ): Promise<PaginatedResult<IActivity>>;
  getStats(filter?: IActivityFilter, ownerId?: string): Promise<IActivityStats>;
  deleteOlderThan(date: Date): Promise<number>;
  getDistinctServers(ownerId?: string): Promise<string[]>;
  getDistinctTools(ownerId?: string): Promise<string[]>;
  getDistinctGroups(ownerId?: string): Promise<string[]>;
  getDistinctUsernames(): Promise<string[]>;
  getDistinctKeyNames(ownerId?: string): Promise<string[]>;
}

/**
 * Database implementation of ActivityDao
 * Activity logging is only available in database mode
 */
export class ActivityDaoDbImpl implements ActivityDao {
  private repository: ActivityRepository;

  constructor() {
    this.repository = new ActivityRepository();
  }

  async create(activity: NewActivity): Promise<IActivity> {
    const created = await this.repository.create({
      policy: activity.policy,
      timestamp: activity.timestamp,
      server: activity.server,
      tool: activity.tool,
      duration: activity.duration,
      status: activity.status,
      input: activity.input,
      output: activity.output,
      group: activity.group,
      username: activity.username,
      ownerId: activity.ownerId,
      keyId: activity.keyId,
      keyName: activity.keyName,
      sourceIp: activity.sourceIp,
      errorMessage: activity.errorMessage,
    });

    return this.mapToActivity(created);
  }

  async findById(id: string, ownerId?: string): Promise<IActivity | null> {
    const activity = await this.repository.findById(id, ownerId);
    return activity ? this.mapToActivity(activity) : null;
  }

  async findPaginated(
    page: number,
    limit: number,
    filter?: IActivityFilter,
    ownerId?: string,
  ): Promise<PaginatedResult<IActivity>> {
    const { data, total } = await this.repository.findPaginated(page, limit, filter, ownerId);
    const totalPages = Math.ceil(total / limit);

    return {
      data: data.map((a) => this.mapToActivity(a)),
      total,
      page,
      limit,
      totalPages,
    };
  }

  async getStats(filter?: IActivityFilter, ownerId?: string): Promise<IActivityStats> {
    return await this.repository.getStats(filter, ownerId);
  }

  async deleteOlderThan(date: Date): Promise<number> {
    return await this.repository.deleteOlderThan(date);
  }

  async getDistinctServers(ownerId?: string): Promise<string[]> {
    return await this.repository.getDistinctServers(ownerId);
  }

  async getDistinctTools(ownerId?: string): Promise<string[]> {
    return await this.repository.getDistinctTools(ownerId);
  }

  async getDistinctGroups(ownerId?: string): Promise<string[]> {
    return await this.repository.getDistinctGroups(ownerId);
  }

  async getDistinctUsernames(): Promise<string[]> {
    return await this.repository.getDistinctUsernames();
  }

  async getDistinctKeyNames(ownerId?: string): Promise<string[]> {
    return await this.repository.getDistinctKeyNames(ownerId);
  }

  private mapToActivity(entity: any): IActivity {
    return {
      policy: entity.policy,
      id: entity.id,
      timestamp: entity.timestamp,
      server: entity.server,
      tool: entity.tool,
      duration: entity.duration,
      status: entity.status as 'success' | 'error',
      input: entity.input,
      output: entity.output,
      group: entity.group,
      username: entity.username,
      keyId: entity.keyId,
      keyName: entity.keyName,
      sourceIp: entity.sourceIp,
      errorMessage: entity.errorMessage,
    };
  }
}
