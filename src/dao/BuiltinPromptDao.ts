import { randomUUID } from 'node:crypto';
import { BuiltinPrompt } from '../types/index.js';
import { JsonFileBaseDao } from './base/JsonFileBaseDao.js';

/**
 * DAO interface for built-in configuration-driven prompts
 */
export interface BuiltinPromptDao {
  findAll(): Promise<BuiltinPrompt[]>;
  findEnabled(): Promise<BuiltinPrompt[]>;
  findById(id: string): Promise<BuiltinPrompt | null>;
  findByName(name: string): Promise<BuiltinPrompt | null>;
  create(data: Omit<BuiltinPrompt, 'id'>): Promise<BuiltinPrompt>;
  update(id: string, data: Partial<Omit<BuiltinPrompt, 'id'>>): Promise<BuiltinPrompt | null>;
  setGroupLink(id: string, groupId: string, linked: boolean): Promise<BuiltinPrompt | null>;
  delete(id: string): Promise<boolean>;
}

/**
 * JSON file-based BuiltinPrompt DAO implementation
 * Stores prompts under the top-level `prompts` field in mcp_settings.json
 */
export class BuiltinPromptDaoImpl extends JsonFileBaseDao implements BuiltinPromptDao {
  private async loadPrompts(): Promise<BuiltinPrompt[]> {
    const settings = await this.loadSettings();
    return settings.prompts || [];
  }

  async findAll(): Promise<BuiltinPrompt[]> {
    return this.loadPrompts();
  }

  async findEnabled(): Promise<BuiltinPrompt[]> {
    const prompts = await this.loadPrompts();
    return prompts.filter((p) => p.enabled !== false);
  }

  async findById(id: string): Promise<BuiltinPrompt | null> {
    const prompts = await this.loadPrompts();
    return prompts.find((p) => p.id === id) || null;
  }

  async findByName(name: string): Promise<BuiltinPrompt | null> {
    const prompts = await this.loadPrompts();
    return prompts.find((p) => p.name === name) || null;
  }

  async create(data: Omit<BuiltinPrompt, 'id'>): Promise<BuiltinPrompt> {
    const settings = this.loadSettingsSync();
    const prompts = settings.prompts ?? [];

    // Check for duplicate name
    if (prompts.find((p) => p.name === data.name)) {
      throw new Error(`Builtin prompt with name '${data.name}' already exists`);
    }

    const newPrompt: BuiltinPrompt = {
      id: randomUUID(),
      enabled: true,
      ...data,
    };
    prompts.push(newPrompt);
    this.saveSettingsSync({ ...settings, prompts });
    return newPrompt;
  }

  async update(
    id: string,
    data: Partial<Omit<BuiltinPrompt, 'id'>>,
  ): Promise<BuiltinPrompt | null> {
    const settings = this.loadSettingsSync(true);
    const prompts = settings.prompts ?? [];
    const index = prompts.findIndex((p) => p.id === id);
    if (index === -1) return null;

    // If name is being changed, check for duplicates
    if (data.name && data.name !== prompts[index].name) {
      if (prompts.find((p) => p.name === data.name)) {
        throw new Error(`Builtin prompt with name '${data.name}' already exists`);
      }
    }

    // The id comes from the route, not the body. A body `id` would rename the
    // prompt and can collide with another prompt's id.
    const { id: _ignoredId, ...updates } = data as Partial<BuiltinPrompt>;
    prompts[index] = { ...prompts[index], ...updates };
    this.saveSettingsSync({ ...settings, prompts });
    return prompts[index];
  }

  async setGroupLink(id: string, groupId: string, linked: boolean): Promise<BuiltinPrompt | null> {
    const settings = this.loadSettingsSync(true);
    const item = settings.prompts?.find((entry) => entry.id === id);
    if (!item) return null;
    if (!linked && item.groupIds == null) return item;
    const ids = new Set(item.groupIds);
    if (linked) ids.add(groupId);
    else ids.delete(groupId);
    const updated = { ...item, groupIds: [...ids] };
    this.saveSettingsSync({
      ...settings,
      prompts: settings.prompts!.map((entry) => (entry.id === id ? updated : entry)),
    });
    return updated;
  }

  async delete(id: string): Promise<boolean> {
    const settings = this.loadSettingsSync(true);
    const prompts = settings.prompts ?? [];
    const index = prompts.findIndex((p) => p.id === id);
    if (index === -1) return false;

    prompts.splice(index, 1);
    this.saveSettingsSync({ ...settings, prompts });
    return true;
  }
}
