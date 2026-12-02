import { Repository } from 'typeorm';
import { BuiltinResource } from '../entities/BuiltinResource.js';
import { getAppDataSource } from '../connection.js';

/**
 * Repository for BuiltinResource entity
 */
export class BuiltinResourceRepository {
  private get repository(): Repository<BuiltinResource> {
    return getAppDataSource().getRepository(BuiltinResource);
  }

  async findAll(): Promise<BuiltinResource[]> {
    return await this.repository.find({ order: { createdAt: 'ASC' } });
  }

  async findEnabled(): Promise<BuiltinResource[]> {
    return await this.repository.find({ where: { enabled: true }, order: { createdAt: 'ASC' } });
  }

  async findById(id: string): Promise<BuiltinResource | null> {
    return await this.repository.findOne({ where: { id } });
  }

  async findByUri(uri: string): Promise<BuiltinResource | null> {
    return await this.repository.findOne({ where: { uri } });
  }

  async create(
    data: Omit<BuiltinResource, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<BuiltinResource> {
    const entity = this.repository.create(data);
    return await this.repository.save(entity);
  }

  async update(id: string, updates: Partial<BuiltinResource>): Promise<BuiltinResource | null> {
    // Update only supplied fields so a concurrent group edit survives a content save.
    const result = await this.repository.update(id, updates);
    return result.affected ? this.findById(id) : null;
  }

  async setGroupLink(
    id: string,
    groupId: string,
    linked: boolean,
  ): Promise<BuiltinResource | null> {
    return this.repository.manager.transaction(async (manager) => {
      const repo = manager.getRepository(BuiltinResource);
      const item = await repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!item || (!linked && item.groupIds == null)) return item;
      const ids = new Set(item.groupIds);
      if (linked) ids.add(groupId);
      else ids.delete(groupId);
      item.groupIds = [...ids];
      return repo.save(item);
    });
  }

  async delete(id: string): Promise<boolean> {
    const result = await this.repository.delete({ id });
    return (result.affected ?? 0) > 0;
  }
}

export default BuiltinResourceRepository;
