import { getUserDao } from './index.js';
import { assertSmartRoutingNameAvailable } from '../utils/smartRoutingPath.js';
import { McpSettings, ServerConfig } from '../types/index.js';
import { BaseDao } from './base/BaseDao.js';
import { JsonFileBaseDao } from './base/JsonFileBaseDao.js';
import {
  readStoredMetadataUrl,
  readStoredServerTags,
  readStoredToolsTags,
  unpackStartOnDemandOptions,
} from '../utils/serverConfigPersistence.js';
import {
  decryptServerOAuth,
  encryptServerOAuth,
  decryptServerSecretRecord,
  encryptServerSecretRecord,
} from '../utils/serverSecretEncryption.js';
import { randomUUID } from 'node:crypto';

import {
  notifyServerIdRemap,
  remapServerIdReferences,
  rewriteConfigServerIdReferences,
} from '../utils/serverIdReferences.js';
import { isLegacyServerId, legacyServerId } from '../utils/serverIdentity.js';

/**
 * Pagination result interface
 */
export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/**
 * Server DAO interface with server-specific operations
 */
export interface ServerDao extends BaseDao<ServerConfigWithName, string> {
  /** Runtime OAuth writes preserve the last reconciled declaration fingerprint. */
  update(
    name: string,
    entity: Partial<ServerConfigWithName>,
    options?: { runtimeOAuth?: boolean },
  ): Promise<ServerConfigWithName | null>;

  /**
   * Find all servers with pagination
   */
  findAllPaginated(page: number, limit: number): Promise<PaginatedResult<ServerConfigWithName>>;

  /**
   * Find servers by owner with pagination
   */
  findByOwnerPaginated(
    owner: string,
    page: number,
    limit: number,
  ): Promise<PaginatedResult<ServerConfigWithName>>;

  /**
   * Find servers visible to a non-admin user with pagination.
   * Visible means owned by the user or marked public.
   */
  findVisibleToUserPaginated(
    username: string,
    page: number,
    limit: number,
  ): Promise<PaginatedResult<ServerConfigWithName>>;

  /**
   * Find servers by owner
   */
  findByOwner(owner: string): Promise<ServerConfigWithName[]>;

  /**
   * Find enabled servers only
   */
  findEnabled(): Promise<ServerConfigWithName[]>;

  /**
   * Find servers by type
   */
  findByType(type: string): Promise<ServerConfigWithName[]>;

  /**
   * Enable/disable server
   */
  setEnabled(name: string, enabled: boolean): Promise<boolean>;

  /**
   * Update server tools configuration
   */
  updateTools(
    name: string,
    tools: NonNullable<ServerConfig['tools']>,
  ): Promise<boolean>;

  /**
   * Update server prompts configuration
   */
  updatePrompts(
    name: string,
    prompts: Record<string, { enabled: boolean; description?: string }>,
  ): Promise<boolean>;

  /**
   * Update server resources configuration
   */
  updateResources(
    name: string,
    resources: Record<string, { enabled: boolean; description?: string }>,
  ): Promise<boolean>;

  /**
   * Rename a server (change its name/key)
   */
  rename(oldName: string, newName: string): Promise<boolean>;
}

/**
 * Server configuration with name for DAO operations
 */
export interface ServerConfigWithName extends ServerConfig {
  name: string;
}

const rewritePersonalKeyServerId = (settings: McpSettings, previous: string, current: string) => {
  for (const key of settings.bearerKeys ?? []) {
    if (key.kind !== 'user' || key.accessType !== 'servers' || !key.allowedServers) continue;
    key.allowedServers = key.allowedServers.map((id) => (id === previous ? current : id));
  }
};

/**
 * JSON file-based Server DAO implementation
 */
export class ServerDaoImpl extends JsonFileBaseDao implements ServerDao {
  private writes: Promise<unknown> = Promise.resolve();
  private pendingIdBackfills = new Map<string, Promise<string | undefined>>();

  private withWrite<T>(action: () => Promise<T>): Promise<T> {
    const result = this.writes.then(action);
    this.writes = result.catch(() => undefined);
    return result;
  }

  async pinLegacyId(name: string, id: string): Promise<string | undefined> {
    const pending = this.pendingIdBackfills.get(id);
    if (pending) return pending;
    const backfill = this.withWrite(async () => {
      // Settings and ID-bound permissions must become visible in one file write.
      const settings = structuredClone(this.loadSettingsSync(true));
      if (!Object.prototype.hasOwnProperty.call(settings.mcpServers ?? {}, name)) return;
      const server = settings.mcpServers[name];
      if ((server.id ?? legacyServerId(name)) !== id || !isLegacyServerId(id, name)) return;

      const current = randomUUID();
      rewriteConfigServerIdReferences(settings.systemConfig, id, current);
      rewritePersonalKeyServerId(settings, id, current);
      server.id = current;
      this.saveSettingsSync(settings);
      await notifyServerIdRemap(id, current);
      return current;
    });
    this.pendingIdBackfills.set(id, backfill);
    try {
      return await backfill;
    } finally {
      this.pendingIdBackfills.delete(id);
    }
  }

  protected async getAll(): Promise<ServerConfigWithName[]> {
    const settings = await this.loadSettings();
    const servers: ServerConfigWithName[] = [];

    for (const [name, config] of Object.entries(settings.mcpServers || {})) {
      // startOnDemand/idleTimeoutMs are mirrored into `options` by
      // normalizeServerConfigForPersistence() so database-backed installs can
      // persist them (see ServerDaoDbImpl). Unpack + strip the mirrored keys
      // here too so JSON-mode behaves the same way: no duplicate/stale
      // options.startOnDemand noise in mcp_settings.json or API responses.
      const { options, startOnDemand, idleTimeoutMs } = unpackStartOnDemandOptions(
        config.options,
      );

      servers.push({
        name,
        ...config,
        ...(config.oauth !== undefined ? { oauth: decryptServerOAuth(config.oauth) } : {}),
        ...(config.env !== undefined ? { env: decryptServerSecretRecord('env', config.env) } : {}),
        ...(config.headers !== undefined
          ? { headers: decryptServerSecretRecord('headers', config.headers) }
          : {}),
        id: config.id ?? legacyServerId(name),
        ...(config.tags !== undefined ? { tags: readStoredServerTags(name, config.tags) } : {}),
        ...(config.tools !== undefined ? { tools: readStoredToolsTags(name, config.tools) } : {}),
        ...(config.repositoryUrl !== undefined
          ? { repositoryUrl: readStoredMetadataUrl(name, 'repositoryUrl', config.repositoryUrl) }
          : {}),
        ...(config.documentationUrl !== undefined
          ? {
              documentationUrl: readStoredMetadataUrl(
                name,
                'documentationUrl',
                config.documentationUrl,
              ),
            }
          : {}),
        options,
        ...(startOnDemand !== undefined ? { startOnDemand } : {}),
        ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
      });
    }

    return servers;
  }

  protected async saveAll(
    servers: ServerConfigWithName[],
    idChange?: { previous: string; current: string },
  ): Promise<void> {
    const settings = this.loadSettingsSync();
    settings.mcpServers = {};

    for (const server of servers) {
      const { name, ...config } = server;
      settings.mcpServers[name] = {
        ...config,
        ...(config.oauth !== undefined ? { oauth: encryptServerOAuth(config.oauth) } : {}),
        ...(config.env !== undefined ? { env: encryptServerSecretRecord('env', config.env) } : {}),
        ...(config.headers !== undefined
          ? { headers: encryptServerSecretRecord('headers', config.headers) }
          : {}),
      };
    }
    // Legacy ID backfill and its personal key references share the same file write.
    if (idChange) {
      rewritePersonalKeyServerId(settings, idChange.previous, idChange.current);
    }

    await this.saveSettings(settings);
  }

  protected getEntityId(server: ServerConfigWithName): string {
    return server.name;
  }

  protected createEntity(_data: Omit<ServerConfigWithName, 'name'>): ServerConfigWithName {
    throw new Error('Server name must be provided');
  }

  protected updateEntity(
    existing: ServerConfigWithName,
    updates: Partial<ServerConfigWithName>,
  ): ServerConfigWithName {
    return {
      ...existing,
      ...updates,
      // A name-derived placeholder is not a stable identity: persist a random
      // UUID on the first write so staged refs (which bind to `id`) survive a
      // rename and cannot be inherited by a re-created server (#1056).
      id: isLegacyServerId(existing.id, existing.name) ? randomUUID() : existing.id,
      // Keep the existing name unless explicitly updating via rename
      name: updates.name ?? existing.name,
    };
  }

  async findAll(): Promise<ServerConfigWithName[]> {
    return this.getAll();
  }

  async findById(name: string): Promise<ServerConfigWithName | null> {
    const servers = await this.getAll();
    return servers.find((server) => server.name === name) || null;
  }

  async create(
    data: Omit<ServerConfigWithName, 'name'> & { name: string },
  ): Promise<ServerConfigWithName> {
    return this.withWrite(async () => {
      assertSmartRoutingNameAvailable(data.name);
      const servers = await this.getAll();

      // Check if server already exists
      if (servers.find((server) => server.name === data.name)) {
        throw new Error(`Server ${data.name} already exists`);
      }

      const newServer: ServerConfigWithName = {
        enabled: true, // Default to enabled
        owner: 'admin', // Default owner
        ...data,
        id: randomUUID(),
      };

      servers.push(newServer);
      await this.saveAll(servers);

      return newServer;
    });
  }

  async update(
    name: string,
    updates: Partial<ServerConfigWithName>,
  ): Promise<ServerConfigWithName | null> {
    return this.withWrite(async () => {
      const servers = await this.getAll();
      const index = servers.findIndex((server) => server.name === name);

      if (index === -1) {
        return null;
      }

      assertSmartRoutingNameAvailable(updates.name);
      const previousId = servers[index].id;
      const updatedServer = this.updateEntity(servers[index], updates);
      const idChanged = Boolean(previousId) && updatedServer.id !== previousId;
      if (idChanged && previousId && updatedServer.id) {
        // Rewrite policy bindings before persisting: if the rewrite fails the
        // server keeps its legacy id and the next save retries the migration.
        await remapServerIdReferences(previousId, updatedServer.id);
      }
      servers[index] = updatedServer;

      try {
        await this.saveAll(
          servers,
          idChanged && previousId && updatedServer.id
            ? { previous: previousId, current: updatedServer.id }
            : undefined,
        );
      } catch (error) {
        if (idChanged && previousId && updatedServer.id) {
          await remapServerIdReferences(updatedServer.id, previousId).catch(() => undefined);
        }
        throw error;
      }
      return updatedServer;
    });
  }

  async delete(name: string): Promise<boolean> {
    return this.withWrite(async () => {
      const servers = await this.getAll();
      const index = servers.findIndex((server) => server.name === name);
      if (index === -1) {
        return false;
      }

      servers.splice(index, 1);
      await this.saveAll(servers);
      return true;
    });
  }

  async exists(name: string): Promise<boolean> {
    const server = await this.findById(name);
    return server !== null;
  }

  async count(): Promise<number> {
    const servers = await this.getAll();
    return servers.length;
  }

  async findAllPaginated(
    page: number,
    limit: number,
  ): Promise<PaginatedResult<ServerConfigWithName>> {
    const allServers = await this.getAll();
    // Sort: enabled servers first, then by creation time
    const sortedServers = allServers.sort((a, b) => {
      const aEnabled = a.enabled !== false;
      const bEnabled = b.enabled !== false;
      if (aEnabled !== bEnabled) {
        return aEnabled ? -1 : 1;
      }
      return 0; // Keep original order for same enabled status
    });

    const total = sortedServers.length;
    const totalPages = Math.ceil(total / limit);
    const startIndex = (page - 1) * limit;
    const endIndex = startIndex + limit;
    const data = sortedServers.slice(startIndex, endIndex);

    return {
      data,
      total,
      page,
      limit,
      totalPages,
    };
  }

  async findByOwnerPaginated(
    owner: string,
    page: number,
    limit: number,
  ): Promise<PaginatedResult<ServerConfigWithName>> {
    const allServers = await this.getAll();
    const filteredServers = allServers.filter((server) => server.owner === owner);
    // Sort: enabled servers first, then by creation time
    const sortedServers = filteredServers.sort((a, b) => {
      const aEnabled = a.enabled !== false;
      const bEnabled = b.enabled !== false;
      if (aEnabled !== bEnabled) {
        return aEnabled ? -1 : 1;
      }
      return 0; // Keep original order for same enabled status
    });

    const total = sortedServers.length;
    const totalPages = Math.ceil(total / limit);
    const startIndex = (page - 1) * limit;
    const endIndex = startIndex + limit;
    const data = sortedServers.slice(startIndex, endIndex);

    return {
      data,
      total,
      page,
      limit,
      totalPages,
    };
  }

  async findVisibleToUserPaginated(
    username: string,
    page: number,
    limit: number,
  ): Promise<PaginatedResult<ServerConfigWithName>> {
    const allServers = await this.getAll();
    const userGroups = (await getUserDao().findByUsername(username))?.userGroups ?? [];
    const filteredServers = allServers.filter(
      (server) =>
        server.owner === username ||
        server.visibility === 'public' ||
        (server.visibility === 'group' &&
          (server.sharedWithUsers?.includes(username) ||
            server.sharedWithUserGroups?.some((group) => userGroups.includes(group)))),
    );
    const sortedServers = filteredServers.sort((a, b) => {
      const aEnabled = a.enabled !== false;
      const bEnabled = b.enabled !== false;
      if (aEnabled !== bEnabled) {
        return aEnabled ? -1 : 1;
      }
      return 0;
    });

    const total = sortedServers.length;
    const totalPages = Math.ceil(total / limit);
    const startIndex = (page - 1) * limit;
    const endIndex = startIndex + limit;
    const data = sortedServers.slice(startIndex, endIndex);

    return {
      data,
      total,
      page,
      limit,
      totalPages,
    };
  }

  async findByOwner(owner: string): Promise<ServerConfigWithName[]> {
    const servers = await this.getAll();
    return servers.filter((server) => server.owner === owner);
  }

  async findEnabled(): Promise<ServerConfigWithName[]> {
    const servers = await this.getAll();
    return servers.filter((server) => server.enabled !== false);
  }

  async findByType(type: string): Promise<ServerConfigWithName[]> {
    const servers = await this.getAll();
    return servers.filter((server) => server.type === type);
  }

  async setEnabled(name: string, enabled: boolean): Promise<boolean> {
    const result = await this.update(name, { enabled });
    return result !== null;
  }

  async updateTools(
    name: string,
    tools: NonNullable<ServerConfig['tools']>,
  ): Promise<boolean> {
    const result = await this.update(name, { tools });
    return result !== null;
  }

  async updatePrompts(
    name: string,
    prompts: Record<string, { enabled: boolean; description?: string }>,
  ): Promise<boolean> {
    const result = await this.update(name, { prompts });
    return result !== null;
  }

  async updateResources(
    name: string,
    resources: Record<string, { enabled: boolean; description?: string }>,
  ): Promise<boolean> {
    const result = await this.update(name, { resources });
    return result !== null;
  }

  async rename(oldName: string, newName: string): Promise<boolean> {
    return this.withWrite(async () => {
      assertSmartRoutingNameAvailable(newName);
      const servers = await this.getAll();
      const index = servers.findIndex((server) => server.name === oldName);

      if (index === -1) {
        return false;
      }

      // Check if newName already exists
      if (servers.find((server) => server.name === newName)) {
        throw new Error(`Server ${newName} already exists`);
      }

      // A rename must not keep a name-derived id: after the rename it would no
      // longer look legacy, yet it still hashes the old name (#1056).
      const existing = servers[index];
      const nextId = isLegacyServerId(existing.id, existing.name) ? randomUUID() : existing.id;
      const idChanged = Boolean(existing.id) && nextId !== existing.id;
      if (idChanged && existing.id && nextId) {
        await remapServerIdReferences(existing.id, nextId);
      }
      servers[index] = {
        ...existing,
        name: newName,
        id: nextId,
      };
      try {
        await this.saveAll(
          servers,
          idChanged && existing.id && nextId ? { previous: existing.id, current: nextId } : undefined,
        );
      } catch (error) {
        if (idChanged && existing.id && nextId) {
          await remapServerIdReferences(nextId, existing.id).catch(() => undefined);
        }
        throw error;
      }
      return true;
    });
  }
}
