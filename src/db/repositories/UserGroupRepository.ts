import { In, Repository } from 'typeorm';
import { UserGroup } from '../entities/UserGroup.js';
import { UserGroupMembership } from '../entities/UserGroupMembership.js';
import { User } from '../entities/User.js';
import { getAppDataSource } from '../connection.js';
import { withDbRetry, RetryOptions } from '../../utils/dbRetry.js';

const DEFAULT_RETRY_OPTIONS: RetryOptions = {
  maxRetries: 3,
  initialDelayMs: 500,
  maxDelayMs: 10000,
  backoffMultiplier: 2,
  jitter: true,
};

export interface UserGroupMembershipRow {
  userId: string;
  username: string;
  groupId: string;
  source: string;
  grantedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Repository for UserGroup and UserGroupMembership entities.
 */
export class UserGroupRepository {
  private get groupRepo(): Repository<UserGroup> {
    return getAppDataSource().getRepository(UserGroup);
  }

  private get membershipRepo(): Repository<UserGroupMembership> {
    return getAppDataSource().getRepository(UserGroupMembership);
  }

  private get userRepo(): Repository<User> {
    return getAppDataSource().getRepository(User);
  }

  private retryOptions: RetryOptions;

  constructor(retryOptions?: RetryOptions) {
    this.retryOptions = { ...DEFAULT_RETRY_OPTIONS, ...retryOptions };
  }

  private async withRetry<T>(operation: () => Promise<T>, operationName: string): Promise<T> {
    return withDbRetry(operation, {
      ...this.retryOptions,
      operationName: `UserGroupRepository.${operationName}`,
    });
  }

  async findAll(): Promise<UserGroup[]> {
    return this.withRetry(() => this.groupRepo.find({ order: { name: 'ASC' } }), 'findAll');
  }

  async findById(id: string): Promise<UserGroup | null> {
    return this.withRetry(() => this.groupRepo.findOne({ where: { id } }), 'findById');
  }

  async findByName(name: string): Promise<UserGroup | null> {
    return this.withRetry(() => this.groupRepo.findOne({ where: { name } }), 'findByName');
  }

  async create(data: { id?: string; name: string; description?: string | null }): Promise<UserGroup> {
    return this.withRetry(async () => {
      const entity = this.groupRepo.create({
        ...(data.id ? { id: data.id } : {}),
        name: data.name,
        description: data.description ?? null,
      });
      return await this.groupRepo.save(entity);
    }, 'create');
  }

  async update(
    id: string,
    data: { name?: string; description?: string | null },
  ): Promise<UserGroup | null> {
    return this.withRetry(async () => {
      const updateData: Partial<UserGroup> = {};
      if (data.name !== undefined) updateData.name = data.name;
      if (data.description !== undefined) updateData.description = data.description;
      const result = await this.groupRepo.update({ id }, updateData);
      return result.affected ? this.groupRepo.findOne({ where: { id } }) : null;
    }, 'update');
  }

  async delete(id: string): Promise<boolean> {
    return this.withRetry(async () => {
      const result = await this.groupRepo.delete({ id });
      return (result.affected ?? 0) > 0;
    }, 'delete');
  }

  async listMemberships(filter?: {
    groupId?: string;
    username?: string;
    source?: string;
  }): Promise<UserGroupMembershipRow[]> {
    return this.withRetry(async () => {
      const qb = this.membershipRepo
        .createQueryBuilder('m')
        .innerJoin(User, 'u', 'u.id = m.user_id')
        .select([
          'm.user_id AS "userId"',
          'u.username AS "username"',
          'm.group_id AS "groupId"',
          'm.source AS "source"',
          'm.granted_by AS "grantedBy"',
          'm.created_at AS "createdAt"',
          'm.updated_at AS "updatedAt"',
        ])
        .orderBy('u.username', 'ASC')
        .addOrderBy('m.source', 'ASC');

      if (filter?.groupId) {
        qb.andWhere('m.group_id = :groupId', { groupId: filter.groupId });
      }
      if (filter?.username) {
        qb.andWhere('u.username = :username', { username: filter.username });
      }
      if (filter?.source) {
        qb.andWhere('m.source = :source', { source: filter.source });
      }

      return await qb.getRawMany<UserGroupMembershipRow>();
    }, 'listMemberships');
  }

  async setMembershipsForGroupBySource(
    groupId: string,
    source: string,
    usernames: string[],
    grantedBy?: string,
  ): Promise<void> {
    return this.withRetry(async () => {
      const uniqueUsernames = [...new Set(usernames)];
      const users =
        uniqueUsernames.length > 0
          ? await this.userRepo.find({ where: { username: In(uniqueUsernames) } })
          : [];
      const desiredUserIds = new Set(users.map((u) => u.id));

      const existing = await this.membershipRepo.find({ where: { groupId, source } });
      const existingUserIds = new Set(existing.map((m) => m.userId));

      const toDelete = existing.filter((m) => !desiredUserIds.has(m.userId));
      if (toDelete.length > 0) {
        await this.membershipRepo.delete({
          groupId,
          source,
          userId: In(toDelete.map((m) => m.userId)),
        });
      }

      const toInsert = [...desiredUserIds]
        .filter((userId) => !existingUserIds.has(userId))
        .map((userId) =>
          this.membershipRepo.create({
            userId,
            groupId,
            source,
            grantedBy: grantedBy ?? null,
          }),
        );
      if (toInsert.length > 0) {
        await this.membershipRepo.save(toInsert);
      }
    }, 'setMembershipsForGroupBySource');
  }

  async setMembershipsForUserBySource(
    username: string,
    source: string,
    groupIds: string[],
    grantedBy?: string,
  ): Promise<void> {
    return this.withRetry(async () => {
      const user = await this.userRepo.findOne({ where: { username } });
      if (!user) return;

      const desiredGroupIds = new Set(groupIds);
      const existing = await this.membershipRepo.find({ where: { userId: user.id, source } });
      const existingGroupIds = new Set(existing.map((m) => m.groupId));

      const toDelete = existing.filter((m) => !desiredGroupIds.has(m.groupId));
      if (toDelete.length > 0) {
        await this.membershipRepo.delete({
          userId: user.id,
          source,
          groupId: In(toDelete.map((m) => m.groupId)),
        });
      }

      const toInsert = [...desiredGroupIds]
        .filter((groupId) => !existingGroupIds.has(groupId))
        .map((groupId) =>
          this.membershipRepo.create({
            userId: user.id,
            groupId,
            source,
            grantedBy: grantedBy ?? null,
          }),
        );
      if (toInsert.length > 0) {
        await this.membershipRepo.save(toInsert);
      }
    }, 'setMembershipsForUserBySource');
  }

  async deleteMembershipsByUsername(username: string): Promise<void> {
    return this.withRetry(async () => {
      const user = await this.userRepo.findOne({ where: { username } });
      if (!user) return;
      await this.membershipRepo.delete({ userId: user.id });
    }, 'deleteMembershipsByUsername');
  }

  async deleteMembershipsBySource(source: string): Promise<string[]> {
    return this.withRetry(async () => {
      const rows = await this.listMemberships({ source });
      const affectedUsernames = [...new Set(rows.map((r) => r.username))];
      if (rows.length > 0) {
        await this.membershipRepo.delete({ source });
      }
      return affectedUsernames;
    }, 'deleteMembershipsBySource');
  }
}
