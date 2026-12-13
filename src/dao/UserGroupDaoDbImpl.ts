import { UserGroupDao } from './UserGroupDao.js';
import { IUserGroup, IUserGroupMembership } from '../types/index.js';
import { UserGroup } from '../db/entities/UserGroup.js';
import {
  UserGroupMembershipRow,
  UserGroupRepository,
} from '../db/repositories/UserGroupRepository.js';

/**
 * Database-backed implementation of UserGroupDao.
 */
export class UserGroupDaoDbImpl implements UserGroupDao {
  private repository: UserGroupRepository;

  constructor() {
    this.repository = new UserGroupRepository();
  }

  private toIUserGroup(entity: UserGroup): IUserGroup {
    return {
      id: entity.id,
      name: entity.name,
      ...(entity.description ? { description: entity.description } : {}),
      createdAt: entity.createdAt?.toISOString(),
      updatedAt: entity.updatedAt?.toISOString(),
    };
  }

  private toMembership(row: UserGroupMembershipRow): IUserGroupMembership {
    return {
      userId: row.userId,
      username: row.username,
      groupId: row.groupId,
      source: row.source,
      ...(row.grantedBy ? { grantedBy: row.grantedBy } : {}),
      createdAt:
        row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      updatedAt:
        row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
    };
  }

  async findAll(): Promise<IUserGroup[]> {
    const groups = await this.repository.findAll();
    return groups.map((group) => this.toIUserGroup(group));
  }

  async findById(id: string): Promise<IUserGroup | null> {
    const group = await this.repository.findById(id);
    return group ? this.toIUserGroup(group) : null;
  }

  async findByName(name: string): Promise<IUserGroup | null> {
    const group = await this.repository.findByName(name);
    return group ? this.toIUserGroup(group) : null;
  }

  async create(data: { id?: string; name: string; description?: string }): Promise<IUserGroup> {
    const created = await this.repository.create({
      id: data.id,
      name: data.name,
      description: data.description ?? null,
    });
    return this.toIUserGroup(created);
  }

  async update(
    id: string,
    data: { name?: string; description?: string },
  ): Promise<IUserGroup | null> {
    const updated = await this.repository.update(id, {
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.description !== undefined ? { description: data.description || null } : {}),
    });
    return updated ? this.toIUserGroup(updated) : null;
  }

  async delete(id: string): Promise<boolean> {
    return await this.repository.delete(id);
  }

  async listMemberships(filter?: {
    groupId?: string;
    username?: string;
    source?: string;
  }): Promise<IUserGroupMembership[]> {
    const rows = await this.repository.listMemberships(filter);
    return rows.map((row) => this.toMembership(row));
  }

  async setMembershipsForGroupBySource(
    groupId: string,
    source: string,
    usernames: string[],
    grantedBy?: string,
  ): Promise<void> {
    await this.repository.setMembershipsForGroupBySource(groupId, source, usernames, grantedBy);
  }

  async setMembershipsForUserBySource(
    username: string,
    source: string,
    groupIds: string[],
    grantedBy?: string,
  ): Promise<void> {
    await this.repository.setMembershipsForUserBySource(username, source, groupIds, grantedBy);
  }

  async deleteMembershipsByUsername(username: string): Promise<void> {
    await this.repository.deleteMembershipsByUsername(username);
  }

  async deleteMembershipsBySource(source: string): Promise<string[]> {
    return await this.repository.deleteMembershipsBySource(source);
  }
}
