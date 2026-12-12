import crypto from 'crypto';
import { IUserGroup, IUserGroupMembership } from '../types/index.js';
import { JsonFileBaseDao } from './base/JsonFileBaseDao.js';

/**
 * DAO interface for first-class flat User Groups and membership provenance.
 */
export interface UserGroupDao {
  findAll(): Promise<IUserGroup[]>;
  findById(id: string): Promise<IUserGroup | null>;
  findByName(name: string): Promise<IUserGroup | null>;
  create(data: { id?: string; name: string; description?: string }): Promise<IUserGroup>;
  update(id: string, data: { name?: string; description?: string }): Promise<IUserGroup | null>;
  delete(id: string): Promise<boolean>;

  listMemberships(filter?: {
    groupId?: string;
    username?: string;
    source?: string;
  }): Promise<IUserGroupMembership[]>;

  setMembershipsForGroupBySource(
    groupId: string,
    source: string,
    usernames: string[],
    grantedBy?: string,
  ): Promise<void>;

  setMembershipsForUserBySource(
    username: string,
    source: string,
    groupIds: string[],
    grantedBy?: string,
  ): Promise<void>;

  deleteMembershipsByUsername(username: string): Promise<void>;

  /**
   * Removes all memberships created by a given source (e.g. an OIDC strategy)
   * and returns the usernames that were affected.
   */
  deleteMembershipsBySource(source: string): Promise<string[]>;
}

let userGroupWriteQueue: Promise<unknown> = Promise.resolve();

const runUserGroupWrite = <T>(write: () => Promise<T>): Promise<T> => {
  const result = userGroupWriteQueue.then(write);
  userGroupWriteQueue = result.catch(() => undefined);
  return result;
};

/**
 * JSON file-based implementation of UserGroupDao.
 */
export class UserGroupDaoImpl extends JsonFileBaseDao implements UserGroupDao {
  async findAll(): Promise<IUserGroup[]> {
    const settings = await this.loadSettings();
    return [...(settings.userGroups || [])].sort((a, b) => a.name.localeCompare(b.name));
  }

  async findById(id: string): Promise<IUserGroup | null> {
    const settings = await this.loadSettings();
    return (settings.userGroups || []).find((group) => group.id === id) || null;
  }

  async findByName(name: string): Promise<IUserGroup | null> {
    const settings = await this.loadSettings();
    return (settings.userGroups || []).find((group) => group.name === name) || null;
  }

  async create(data: { id?: string; name: string; description?: string }): Promise<IUserGroup> {
    return runUserGroupWrite(async () => {
      const settings = await this.loadSettings();
      const groups = settings.userGroups || [];
      if (groups.some((group) => group.name === data.name)) {
        throw new Error(`User group "${data.name}" already exists`);
      }

      const now = new Date().toISOString();
      const created: IUserGroup = {
        id: data.id || crypto.randomUUID(),
        name: data.name,
        ...(data.description ? { description: data.description } : {}),
        createdAt: now,
        updatedAt: now,
      };
      settings.userGroups = [...groups, created];
      await this.saveSettings(settings);
      return created;
    });
  }

  async update(
    id: string,
    data: { name?: string; description?: string },
  ): Promise<IUserGroup | null> {
    return runUserGroupWrite(async () => {
      const settings = await this.loadSettings();
      const groups = settings.userGroups || [];
      const index = groups.findIndex((group) => group.id === id);
      if (index === -1) return null;

      if (data.name !== undefined && groups.some((g) => g.id !== id && g.name === data.name)) {
        throw new Error(`User group "${data.name}" already exists`);
      }

      const existing = groups[index];
      const updated: IUserGroup = {
        ...existing,
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.description !== undefined
          ? data.description
            ? { description: data.description }
            : { description: undefined }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      if (updated.description === undefined) {
        delete updated.description;
      }

      const nextGroups = [...groups];
      nextGroups[index] = updated;
      settings.userGroups = nextGroups;
      await this.saveSettings(settings);
      return updated;
    });
  }

  async delete(id: string): Promise<boolean> {
    return runUserGroupWrite(async () => {
      const settings = await this.loadSettings();
      const groups = settings.userGroups || [];
      const nextGroups = groups.filter((group) => group.id !== id);
      if (nextGroups.length === groups.length) return false;

      settings.userGroups = nextGroups;
      if (settings.userGroupMemberships) {
        settings.userGroupMemberships = settings.userGroupMemberships.filter(
          (membership) => membership.groupId !== id,
        );
      }
      await this.saveSettings(settings);
      return true;
    });
  }

  async listMemberships(filter?: {
    groupId?: string;
    username?: string;
    source?: string;
  }): Promise<IUserGroupMembership[]> {
    const settings = await this.loadSettings();
    const memberships = settings.userGroupMemberships || [];
    return memberships.filter((m) => {
      if (filter?.groupId && m.groupId !== filter.groupId) return false;
      if (filter?.username && m.username !== filter.username) return false;
      if (filter?.source && m.source !== filter.source) return false;
      return true;
    });
  }

  async setMembershipsForGroupBySource(
    groupId: string,
    source: string,
    usernames: string[],
    grantedBy?: string,
  ): Promise<void> {
    return runUserGroupWrite(async () => {
      const settings = await this.loadSettings();
      const existing = settings.userGroupMemberships || [];
      const existingByUsername = new Map<string, IUserGroupMembership>();
      for (const m of existing) {
        if (m.groupId === groupId && m.source === source) {
          existingByUsername.set(m.username, m);
        }
      }

      const preserved = existing.filter((m) => !(m.groupId === groupId && m.source === source));
      const now = new Date().toISOString();
      const nextForGroup: IUserGroupMembership[] = [...new Set(usernames)].map((username) => {
        const prev = existingByUsername.get(username);
        if (prev) return prev;
        return {
          username,
          groupId,
          source,
          ...(grantedBy ? { grantedBy } : {}),
          createdAt: now,
          updatedAt: now,
        };
      });

      settings.userGroupMemberships = [...preserved, ...nextForGroup];
      await this.saveSettings(settings);
    });
  }

  async setMembershipsForUserBySource(
    username: string,
    source: string,
    groupIds: string[],
    grantedBy?: string,
  ): Promise<void> {
    return runUserGroupWrite(async () => {
      const settings = await this.loadSettings();
      const existing = settings.userGroupMemberships || [];
      const existingByGroupId = new Map<string, IUserGroupMembership>();
      for (const m of existing) {
        if (m.username === username && m.source === source) {
          existingByGroupId.set(m.groupId, m);
        }
      }

      const preserved = existing.filter((m) => !(m.username === username && m.source === source));
      const now = new Date().toISOString();
      const nextForUser: IUserGroupMembership[] = [...new Set(groupIds)].map((groupId) => {
        const prev = existingByGroupId.get(groupId);
        if (prev) return prev;
        return {
          username,
          groupId,
          source,
          ...(grantedBy ? { grantedBy } : {}),
          createdAt: now,
          updatedAt: now,
        };
      });

      settings.userGroupMemberships = [...preserved, ...nextForUser];
      await this.saveSettings(settings);
    });
  }

  async deleteMembershipsByUsername(username: string): Promise<void> {
    return runUserGroupWrite(async () => {
      const settings = await this.loadSettings();
      const existing = settings.userGroupMemberships || [];
      const next = existing.filter((m) => m.username !== username);
      if (next.length === existing.length) return;
      settings.userGroupMemberships = next;
      await this.saveSettings(settings);
    });
  }

  async deleteMembershipsBySource(source: string): Promise<string[]> {
    return runUserGroupWrite(async () => {
      const settings = await this.loadSettings();
      const existing = settings.userGroupMemberships || [];
      const affected = new Set<string>();
      const next = existing.filter((m) => {
        if (m.source === source) {
          affected.add(m.username);
          return false;
        }
        return true;
      });
      if (affected.size > 0) {
        settings.userGroupMemberships = next;
        await this.saveSettings(settings);
      }
      return [...affected];
    });
  }
}
