import { Repository } from 'typeorm';
import { BuiltinPrompt } from '../entities/BuiltinPrompt.js';
import { getAppDataSource } from '../connection.js';

/**
 * Repository for BuiltinPrompt entity
 */
export class BuiltinPromptRepository {
  private get repository(): Repository<BuiltinPrompt> {
    return getAppDataSource().getRepository(BuiltinPrompt);
  }

  async findAll(): Promise<BuiltinPrompt[]> {
    return await this.repository.find({ order: { createdAt: 'ASC' } });
  }

  async findEnabled(): Promise<BuiltinPrompt[]> {
    return await this.repository.find({ where: { enabled: true }, order: { createdAt: 'ASC' } });
  }

  async findById(id: string): Promise<BuiltinPrompt | null> {
    return await this.repository.findOne({ where: { id } });
  }

  async findByName(name: string): Promise<BuiltinPrompt | null> {
    return await this.repository.findOne({ where: { name } });
  }

  async create(
    data: Omit<BuiltinPrompt, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<BuiltinPrompt> {
    const entity = this.repository.create(data);
    return await this.repository.save(entity);
  }

  async update(id: string, updates: Partial<BuiltinPrompt>): Promise<BuiltinPrompt | null> {
    // Update only supplied fields so a concurrent group edit survives a content save.
    const result = await this.repository.update(id, updates);
    return result.affected ? this.findById(id) : null;
  }

  async setGroupLink(id: string, groupId: string, linked: boolean): Promise<BuiltinPrompt | null> {
    return this.repository.manager.transaction(async (manager) => {
      const repo = manager.getRepository(BuiltinPrompt);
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

export default BuiltinPromptRepository;
