import { randomUUID } from 'node:crypto';
import { BuiltinResource } from '../types/index.js';
import { JsonFileBaseDao } from './base/JsonFileBaseDao.js';

/**
 * DAO interface for built-in configuration-driven resources
 */
export interface BuiltinResourceDao {
  findAll(): Promise<BuiltinResource[]>;
  findEnabled(): Promise<BuiltinResource[]>;
  findById(id: string): Promise<BuiltinResource | null>;
  findByUri(uri: string): Promise<BuiltinResource | null>;
  create(data: Omit<BuiltinResource, 'id'>): Promise<BuiltinResource>;
  update(id: string, data: Partial<Omit<BuiltinResource, 'id'>>): Promise<BuiltinResource | null>;
  setGroupLink(id: string, groupId: string, linked: boolean): Promise<BuiltinResource | null>;
  delete(id: string): Promise<boolean>;
}

/**
 * JSON file-based BuiltinResource DAO implementation
 * Stores resources under the top-level `resources` field in mcp_settings.json
 */
export class BuiltinResourceDaoImpl extends JsonFileBaseDao implements BuiltinResourceDao {
  private async loadResources(): Promise<BuiltinResource[]> {
    const settings = await this.loadSettings();
    return settings.resources || [];
  }

  async findAll(): Promise<BuiltinResource[]> {
    return this.loadResources();
  }

  async findEnabled(): Promise<BuiltinResource[]> {
    const resources = await this.loadResources();
    return resources.filter((r) => r.enabled !== false);
  }

  async findById(id: string): Promise<BuiltinResource | null> {
    const resources = await this.loadResources();
    return resources.find((r) => r.id === id) || null;
  }

  async findByUri(uri: string): Promise<BuiltinResource | null> {
    const resources = await this.loadResources();
    return resources.find((r) => r.uri === uri) || null;
  }

  async create(data: Omit<BuiltinResource, 'id'>): Promise<BuiltinResource> {
    const settings = this.loadSettingsSync();
    const resources = settings.resources ?? [];

    // Check for duplicate URI
    if (resources.find((r) => r.uri === data.uri)) {
      throw new Error(`Builtin resource with URI '${data.uri}' already exists`);
    }

    const newResource: BuiltinResource = {
      id: randomUUID(),
      enabled: true,
      ...data,
    };
    resources.push(newResource);
    this.saveSettingsSync({ ...settings, resources });
    return newResource;
  }

  async update(
    id: string,
    data: Partial<Omit<BuiltinResource, 'id'>>,
  ): Promise<BuiltinResource | null> {
    const settings = this.loadSettingsSync(true);
    const resources = settings.resources ?? [];
    const index = resources.findIndex((r) => r.id === id);
    if (index === -1) return null;

    // If URI is being changed, check for duplicates
    if (data.uri && data.uri !== resources[index].uri) {
      if (resources.find((r) => r.uri === data.uri)) {
        throw new Error(`Builtin resource with URI '${data.uri}' already exists`);
      }
    }

    // The id comes from the route, not the body. A body `id` would rename the
    // resource and can collide with another resource's id.
    const { id: _ignoredId, ...updates } = data as Partial<BuiltinResource>;
    resources[index] = { ...resources[index], ...updates };
    this.saveSettingsSync({ ...settings, resources });
    return resources[index];
  }

  async setGroupLink(
    id: string,
    groupId: string,
    linked: boolean,
  ): Promise<BuiltinResource | null> {
    const settings = this.loadSettingsSync(true);
    const item = settings.resources?.find((entry) => entry.id === id);
    if (!item) return null;
    if (!linked && item.groupIds == null) return item;
    const ids = new Set(item.groupIds);
    if (linked) ids.add(groupId);
    else ids.delete(groupId);
    const updated = { ...item, groupIds: [...ids] };
    this.saveSettingsSync({
      ...settings,
      resources: settings.resources!.map((entry) => (entry.id === id ? updated : entry)),
    });
    return updated;
  }

  async delete(id: string): Promise<boolean> {
    const settings = this.loadSettingsSync(true);
    const resources = settings.resources ?? [];
    const index = resources.findIndex((r) => r.id === id);
    if (index === -1) return false;

    resources.splice(index, 1);
    this.saveSettingsSync({ ...settings, resources });
    return true;
  }
}
