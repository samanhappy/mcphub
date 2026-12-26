import { GroupDao } from './index.js';
import { IGroup } from '../types/index.js';
import { GroupRepository } from '../db/repositories/GroupRepository.js';

/**
 * Database-backed implementation of GroupDao
 */
export class GroupDaoDbImpl implements GroupDao {
  private repository: GroupRepository;

  constructor() {
    this.repository = new GroupRepository();
  }

  async findAll(): Promise<IGroup[]> {
    const groups = await this.repository.findAll();
    return groups.map((g) => ({
      id: g.id,
      name: g.name,
      description: g.description,
      instructions: g.instructions ?? undefined,
      skillsDelivery: g.skillsDelivery ?? undefined,
      pluginName: g.pluginName ?? undefined,
      servers: g.servers as any,
      owner: g.owner,
      visibility: g.visibility ?? undefined,
      sharedWithUserGroups: g.sharedWithUserGroups ?? undefined,
      sharedWithUsers: g.sharedWithUsers ?? undefined,
    }));
  }

  async findById(id: string): Promise<IGroup | null> {
    const group = await this.repository.findById(id);
    if (!group) return null;
    return {
      id: group.id,
      name: group.name,
      description: group.description,
      instructions: group.instructions ?? undefined,
      skillsDelivery: group.skillsDelivery ?? undefined,
      pluginName: group.pluginName ?? undefined,
      servers: group.servers as any,
      owner: group.owner,
      visibility: group.visibility ?? undefined,
      sharedWithUserGroups: group.sharedWithUserGroups ?? undefined,
      sharedWithUsers: group.sharedWithUsers ?? undefined,
    };
  }

  async create(entity: Omit<IGroup, 'id'>): Promise<IGroup> {
    const group = await this.repository.create({
      name: entity.name,
      description: entity.description,
      instructions: entity.instructions ?? undefined,
      skillsDelivery: entity.skillsDelivery ?? undefined,
      pluginName: entity.pluginName ?? undefined,
      servers: entity.servers as any,
      owner: entity.owner,
      visibility: entity.visibility,
      sharedWithUserGroups: entity.sharedWithUserGroups,
      sharedWithUsers: entity.sharedWithUsers,
    });
    return {
      id: group.id,
      name: group.name,
      description: group.description,
      instructions: group.instructions ?? undefined,
      skillsDelivery: group.skillsDelivery ?? undefined,
      pluginName: group.pluginName ?? undefined,
      servers: group.servers as any,
      owner: group.owner,
      visibility: group.visibility ?? undefined,
      sharedWithUserGroups: group.sharedWithUserGroups ?? undefined,
      sharedWithUsers: group.sharedWithUsers ?? undefined,
    };
  }

  async update(id: string, entity: Partial<IGroup>): Promise<IGroup | null> {
    const group = await this.repository.update(id, {
      name: entity.name,
      description: entity.description,
      instructions: entity.instructions ?? undefined,
      skillsDelivery: entity.skillsDelivery ?? undefined,
      pluginName: entity.pluginName ?? undefined,
      servers: entity.servers as any,
      owner: entity.owner,
      visibility: entity.visibility,
      sharedWithUserGroups: entity.sharedWithUserGroups,
      sharedWithUsers: entity.sharedWithUsers,
    });
    if (!group) return null;
    return {
      id: group.id,
      name: group.name,
      description: group.description,
      instructions: group.instructions ?? undefined,
      skillsDelivery: group.skillsDelivery ?? undefined,
      pluginName: group.pluginName ?? undefined,
      servers: group.servers as any,
      owner: group.owner,
      visibility: group.visibility ?? undefined,
      sharedWithUserGroups: group.sharedWithUserGroups ?? undefined,
      sharedWithUsers: group.sharedWithUsers ?? undefined,
    };
  }

  async updateWithKeyScopes(id: string, entity: Partial<IGroup>): Promise<IGroup | null> {
    const group = await this.repository.updateWithKeyScopes(id, {
      name: entity.name,
      description: entity.description,
      instructions: entity.instructions ?? undefined,
      skillsDelivery: entity.skillsDelivery ?? undefined,
      pluginName: entity.pluginName ?? undefined,
      servers: entity.servers as any,
      owner: entity.owner,
      visibility: entity.visibility,
      sharedWithUserGroups: entity.sharedWithUserGroups,
      sharedWithUsers: entity.sharedWithUsers,
    });
    if (!group) return null;
    return {
      id: group.id,
      name: group.name,
      description: group.description,
      instructions: group.instructions ?? undefined,
      skillsDelivery: group.skillsDelivery ?? undefined,
      pluginName: group.pluginName ?? undefined,
      servers: group.servers as any,
      owner: group.owner,
      visibility: group.visibility ?? undefined,
      sharedWithUserGroups: group.sharedWithUserGroups ?? undefined,
      sharedWithUsers: group.sharedWithUsers ?? undefined,
    };
  }

  async delete(id: string): Promise<boolean> {
    return await this.repository.delete(id);
  }

  async exists(id: string): Promise<boolean> {
    return await this.repository.exists(id);
  }

  async count(): Promise<number> {
    return await this.repository.count();
  }

  async findByOwner(owner: string): Promise<IGroup[]> {
    const groups = await this.repository.findByOwner(owner);
    return groups.map((g) => ({
      id: g.id,
      name: g.name,
      description: g.description,
      instructions: g.instructions ?? undefined,
      skillsDelivery: g.skillsDelivery ?? undefined,
      pluginName: g.pluginName ?? undefined,
      servers: g.servers as any,
      owner: g.owner,
      visibility: g.visibility ?? undefined,
      sharedWithUserGroups: g.sharedWithUserGroups ?? undefined,
      sharedWithUsers: g.sharedWithUsers ?? undefined,
    }));
  }

  async findByServer(serverName: string): Promise<IGroup[]> {
    const allGroups = await this.repository.findAll();
    return allGroups
      .filter((g) =>
        g.servers.some((s) => (typeof s === 'string' ? s === serverName : s.name === serverName)),
      )
      .map((g) => ({
        id: g.id,
        name: g.name,
        description: g.description,
        instructions: g.instructions ?? undefined,
        skillsDelivery: g.skillsDelivery ?? undefined,
        pluginName: g.pluginName ?? undefined,
        servers: g.servers as any,
        owner: g.owner,
        visibility: g.visibility ?? undefined,
        sharedWithUserGroups: g.sharedWithUserGroups ?? undefined,
        sharedWithUsers: g.sharedWithUsers ?? undefined,
      }));
  }

  async addServerToGroup(groupId: string, serverName: string): Promise<boolean> {
    const group = await this.repository.findById(groupId);
    if (!group) return false;

    // Check if server already exists
    const serverExists = group.servers.some((s) =>
      typeof s === 'string' ? s === serverName : s.name === serverName,
    );

    if (!serverExists) {
      group.servers.push(serverName);
      await this.update(groupId, { servers: group.servers as any });
    }

    return true;
  }

  async removeServerFromGroup(groupId: string, serverName: string): Promise<boolean> {
    const group = await this.repository.findById(groupId);
    if (!group) return false;

    group.servers = group.servers.filter((s) =>
      typeof s === 'string' ? s !== serverName : s.name !== serverName,
    ) as any;

    await this.update(groupId, { servers: group.servers as any });
    return true;
  }

  async updateServers(groupId: string, servers: string[] | IGroup['servers']): Promise<boolean> {
    const result = await this.update(groupId, { servers: servers as any });
    return result !== null;
  }

  async findByName(name: string): Promise<IGroup | null> {
    const group = await this.repository.findByName(name);
    if (!group) return null;
    return {
      id: group.id,
      name: group.name,
      description: group.description,
      instructions: group.instructions ?? undefined,
      skillsDelivery: group.skillsDelivery ?? undefined,
      pluginName: group.pluginName ?? undefined,
      servers: group.servers as any,
      owner: group.owner,
      visibility: group.visibility ?? undefined,
      sharedWithUserGroups: group.sharedWithUserGroups ?? undefined,
      sharedWithUsers: group.sharedWithUsers ?? undefined,
    };
  }

  async updateServerName(oldName: string, newName: string): Promise<number> {
    const allGroups = await this.repository.findAll();
    let updatedCount = 0;

    for (const group of allGroups) {
      let updated = false;
      const newServers = group.servers.map((server) => {
        if (typeof server === 'string') {
          if (server === oldName) {
            updated = true;
            return newName;
          }
          return server;
        } else {
          if (server.name === oldName) {
            updated = true;
            return { ...server, name: newName };
          }
          return server;
        }
      });

      if (updated) {
        await this.update(group.id, { servers: newServers as any });
        updatedCount++;
      }
    }

    return updatedCount;
  }
}
