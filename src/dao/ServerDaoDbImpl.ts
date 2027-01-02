import { isDeepStrictEqual } from 'node:util';
import { ServerDao, ServerConfigWithName, PaginatedResult } from './index.js';
import { ServerRepository } from '../db/repositories/ServerRepository.js';
import { ServerConfig } from '../types/index.js';
import {
  readStoredMetadataUrl,
  readStoredServerTags,
  readStoredToolsTags,
  unpackStartOnDemandOptions,
  mirrorStartOnDemandIntoOptions,
} from '../utils/serverConfigPersistence.js';
import {
  decryptServerOAuth,
  encryptServerOAuth,
  decryptServerSecretRecord,
  encryptServerSecretRecord,
} from '../utils/serverSecretEncryption.js';

/**
 * Database-backed implementation of ServerDao
 */
export class ServerDaoDbImpl implements ServerDao {
  private repository: ServerRepository;

  constructor() {
    this.repository = new ServerRepository();
  }

  async findAll(): Promise<ServerConfigWithName[]> {
    const servers = await this.repository.findAll();
    return servers.map((s) => this.mapToServerConfig(s));
  }

  async findAllPaginated(
    page: number,
    limit: number,
  ): Promise<PaginatedResult<ServerConfigWithName>> {
    const { data, total } = await this.repository.findAllPaginated(page, limit);
    const totalPages = Math.ceil(total / limit);

    return {
      data: data.map((s) => this.mapToServerConfig(s)),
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
    const { data, total } = await this.repository.findByOwnerPaginated(owner, page, limit);
    const totalPages = Math.ceil(total / limit);

    return {
      data: data.map((s) => this.mapToServerConfig(s)),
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
    const { data, total } = await this.repository.findVisibleToUserPaginated(username, page, limit);
    const totalPages = Math.ceil(total / limit);

    return {
      data: data.map((s) => this.mapToServerConfig(s)),
      total,
      page,
      limit,
      totalPages,
    };
  }

  async findById(name: string): Promise<ServerConfigWithName | null> {
    const server = await this.repository.findByName(name);
    return server ? this.mapToServerConfig(server) : null;
  }

  // Replica CAS must compare the original ciphertext from the same read as the grant.
  async findWithOAuthSnapshot(name: string) {
    const row = await this.repository.findByName(name);
    return row ? { server: this.mapToServerConfig(row), storedOAuth: structuredClone(row.oauth) } : null;
  }

  async create(entity: ServerConfigWithName): Promise<ServerConfigWithName> {
    // Mirror startOnDemand/idleTimeoutMs into `options` here (rather than only
    // relying on callers to have already run normalizeServerConfigForPersistence)
    // so paths that call the DAO directly - e.g.
    // templateService.importTemplate() -> mcpService.addServer() -> create() -
    // still persist both fields in database mode instead of silently dropping
    // them. See #1095 review discussion.
    const options = mirrorStartOnDemandIntoOptions(
      entity.options,
      entity.startOnDemand === true,
      entity.idleTimeoutMs,
    );

    const server = await this.repository.create({
      name: entity.name,
      type: entity.type,
      description: entity.description,
      tags: entity.tags,
      repositoryUrl: entity.repositoryUrl,
      documentationUrl: entity.documentationUrl,
      url: entity.url,
      command: entity.command,
      requiresStdioOwnerGrant: entity.requiresStdioOwnerGrant === true,
      args: entity.args,
      env: encryptServerSecretRecord('env', entity.env),
      headers: encryptServerSecretRecord('headers', entity.headers),
      visibleValues: entity.visibleValues ?? undefined,
      enabled: entity.enabled !== undefined ? entity.enabled : true,
      owner: entity.owner,
      visibility: entity.visibility ?? 'private',
      sharedWithUserGroups: entity.sharedWithUserGroups,
      sharedWithUsers: entity.sharedWithUsers,
      allowGroupGrants: entity.allowGroupGrants === true,
      enableKeepAlive: entity.enableKeepAlive,
      keepAliveInterval: entity.keepAliveInterval,
      protocolNegotiation: entity.protocolNegotiation,
      tools: entity.tools,
      staging: entity.staging,
      prompts: entity.prompts,
      resources: entity.resources,
      options,
      oauth: encryptServerOAuth(entity.oauth),
      proxy: entity.proxy,
      openapi: entity.openapi,
      graphql: entity.graphql,
      route: entity.route,
      passthroughHeaders: entity.passthroughHeaders,
      proxySkills: entity.proxySkills,
      perSessionClient: entity.perSessionClient,
      credentialTemplate: entity.credentialTemplate,
    });
    return this.mapToServerConfig(server);
  }

  async update(
    name: string,
    entity: Partial<ServerConfigWithName>,
    options?: { runtimeOAuth?: boolean },
  ): Promise<ServerConfigWithName | null> {
    const updateData: Record<string, unknown> = {};
    const hasOwn = <K extends keyof ServerConfigWithName>(key: K) =>
      Object.prototype.hasOwnProperty.call(entity, key);

    const assignNullable = <K extends keyof ServerConfigWithName>(key: K) => {
      if (!hasOwn(key)) {
        return;
      }

      updateData[key] = entity[key] === undefined ? null : entity[key];
    };

    const assign = <K extends keyof ServerConfigWithName>(key: K) => {
      if (!hasOwn(key)) {
        return;
      }

      updateData[key] = entity[key];
    };

    assignNullable('type');
    assignNullable('description');
    assignNullable('tags');
    assignNullable('repositoryUrl');
    assignNullable('documentationUrl');
    assignNullable('url');
    assignNullable('command');
    assign('requiresStdioOwnerGrant');
    assignNullable('args');
    if (hasOwn('env')) {
      updateData.env =
        entity.env === undefined || entity.env === null
          ? null
          : encryptServerSecretRecord('env', entity.env);
    }
    if (hasOwn('headers')) {
      updateData.headers =
        entity.headers === undefined || entity.headers === null
          ? null
          : encryptServerSecretRecord('headers', entity.headers);
    }
    assignNullable('visibleValues');
    assign('enabled');
    assignNullable('owner');
    assign('visibility');
    assignNullable('sharedWithUsers');
    assignNullable('sharedWithUserGroups');
    assign('allowGroupGrants');
    if (hasOwn('enableKeepAlive')) {
      updateData.enableKeepAlive = entity.enableKeepAlive ?? false;
    }
    assignNullable('keepAliveInterval');
    assignNullable('protocolNegotiation');
    assignNullable('tools');
    assignNullable('staging');
    assignNullable('prompts');
    assignNullable('resources');
    if (hasOwn('oauth')) updateData.oauth = encryptServerOAuth(entity.oauth) ?? null;
    assignNullable('proxy');
    assignNullable('openapi');
    assignNullable('graphql');
    assignNullable('route');
    assignNullable('passthroughHeaders');
    assignNullable('proxySkills');
    assignNullable('perSessionClient');
    assignNullable('credentialTemplate');

    // Mirror startOnDemand/idleTimeoutMs into `options`, the same way create()
    // does, so partial updates that bypass normalizeServerConfigForPersistence
    // still persist both fields. If this update doesn't touch `options` at all,
    // read the current row first so we merge into (rather than clobber) any
    // options already stored - startOnDemand/idleTimeoutMs-only updates must not
    // wipe out unrelated options like timeout/resetTimeoutOnProgress.
    if (hasOwn('options') || hasOwn('startOnDemand') || hasOwn('idleTimeoutMs')) {
      let baseOptions = entity.options;
      let existingStartOnDemand: boolean | undefined;
      let existingIdleTimeoutMs: number | undefined;

      if (!hasOwn('options')) {
        const current = await this.repository.findByName(name);
        const unpacked = unpackStartOnDemandOptions(current?.options as ServerConfig['options']);
        baseOptions = unpacked.options;
        existingStartOnDemand = unpacked.startOnDemand;
        existingIdleTimeoutMs = unpacked.idleTimeoutMs;
      }

      const startOnDemand = hasOwn('startOnDemand')
        ? entity.startOnDemand === true
        : existingStartOnDemand === true;
      const idleTimeoutMs = hasOwn('idleTimeoutMs') ? entity.idleTimeoutMs : existingIdleTimeoutMs;

      const options = mirrorStartOnDemandIntoOptions(baseOptions, startOnDemand, idleTimeoutMs);
      updateData.options = options ?? null;
    }

    if (!options?.runtimeOAuth) {
      const authorizationFields = ['type', 'url', 'owner', 'env', 'oauth'] as const;
      if (authorizationFields.some((key) => hasOwn(key))) {
        const current = await this.repository.findByName(name);
        if (
          current?.settingsSyncHash &&
          authorizationFields.some((key) => {
            if (!hasOwn(key)) return false;
            const currentValue =
              key === 'env'
                ? (decryptServerSecretRecord('env', current.env) ?? null)
                : key === 'oauth'
                  ? (decryptServerOAuth(current.oauth) ?? null)
                  : (current[key] ?? null);
            return !isDeepStrictEqual(currentValue, entity[key] ?? null);
          })
        ) {
          // Keep a marker so the next sync cannot mistake this for first adoption.
          updateData.settingsSyncHash = 'invalidated';
        }
      }
    }

    const server = await this.repository.update(name, updateData as any);
    return server ? this.mapToServerConfig(server) : null;
  }

  async delete(name: string): Promise<boolean> {
    return await this.repository.delete(name);
  }

  async exists(name: string): Promise<boolean> {
    return await this.repository.exists(name);
  }

  async count(): Promise<number> {
    return await this.repository.count();
  }

  async findByOwner(owner: string): Promise<ServerConfigWithName[]> {
    const servers = await this.repository.findByOwner(owner);
    return servers.map((s) => this.mapToServerConfig(s));
  }

  async findEnabled(): Promise<ServerConfigWithName[]> {
    const servers = await this.repository.findEnabled();
    return servers.map((s) => this.mapToServerConfig(s));
  }

  async findByType(type: string): Promise<ServerConfigWithName[]> {
    const allServers = await this.repository.findAll();
    return allServers.filter((s) => s.type === type).map((s) => this.mapToServerConfig(s));
  }

  async setEnabled(name: string, enabled: boolean): Promise<boolean> {
    const server = await this.repository.setEnabled(name, enabled);
    return server !== null;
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
    // Check if newName already exists
    if (await this.repository.exists(newName)) {
      throw new Error(`Server ${newName} already exists`);
    }

    return await this.repository.rename(oldName, newName);
  }

  private mapToServerConfig(server: {
    id?: string;
    name: string;
    type?: string;
    description?: string;
    tags?: string[];
    repositoryUrl?: string;
    documentationUrl?: string;
    url?: string;
    command?: string;
    requiresStdioOwnerGrant?: boolean;
    args?: string[];
    env?: Record<string, string>;
    headers?: Record<string, string>;
    visibleValues?: ServerConfig['visibleValues'];
    enabled: boolean;
    owner?: string;
    visibility?: 'private' | 'group' | 'public';
    sharedWithUserGroups?: string[];
    sharedWithUsers?: string[];
    allowGroupGrants?: boolean;
    enableKeepAlive?: boolean;
    keepAliveInterval?: number;
    tools?: ServerConfig['tools'];
    staging?: ServerConfig['staging'];
    prompts?: Record<string, { enabled: boolean; description?: string }>;
    resources?: Record<string, { enabled: boolean; description?: string }>;
    options?: Record<string, any>;
    oauth?: Record<string, any>;
    proxy?: Record<string, any>;
    openapi?: Record<string, any>;
    graphql?: Record<string, any>;
    route?: ServerConfig['route'];
    passthroughHeaders?: string[];
    protocolNegotiation?: ServerConfig['protocolNegotiation'];
    proxySkills?: boolean;
    perSessionClient?: boolean;
    credentialTemplate?: ServerConfig['credentialTemplate'];
  }): ServerConfigWithName {
    // startOnDemand/idleTimeoutMs (#1012) have no dedicated columns on the `servers`
    // table; they are piggybacked onto the schema-less `options` JSON blob by
    // normalizeServerConfigForPersistence() (see src/utils/serverConfigPersistence.ts)
    // so they survive a save when running in database mode. Unpack them back to
    // top-level ServerConfig fields here, since every other consumer (mcpService.ts,
    // the dashboard, etc.) reads config.startOnDemand / config.idleTimeoutMs directly.
    const { options, startOnDemand, idleTimeoutMs } = unpackStartOnDemandOptions(
      server.options as ServerConfig['options'],
    );

    return {
      id: server.id,
      name: server.name,
      type: server.type as
        | 'stdio'
        | 'sse'
        | 'streamable-http'
        | 'openapi'
        | 'graphql'
        | 'route'
        | undefined,
      description: server.description,
      tags: readStoredServerTags(server.name, server.tags),
      repositoryUrl: readStoredMetadataUrl(server.name, 'repositoryUrl', server.repositoryUrl),
      documentationUrl: readStoredMetadataUrl(
        server.name,
        'documentationUrl',
        server.documentationUrl,
      ),
      url: server.url,
      command: server.command,
      ...(server.requiresStdioOwnerGrant === true ? { requiresStdioOwnerGrant: true } : {}),
      args: server.args,
      env: decryptServerSecretRecord('env', server.env),
      headers: decryptServerSecretRecord('headers', server.headers),
      visibleValues: server.visibleValues,
      enabled: server.enabled,
      owner: server.owner,
      visibility: server.visibility ?? 'private',
      sharedWithUserGroups: server.sharedWithUserGroups,
      sharedWithUsers: server.sharedWithUsers,
      allowGroupGrants: server.allowGroupGrants === true,
      enableKeepAlive: server.enableKeepAlive,
      keepAliveInterval: server.keepAliveInterval,
      protocolNegotiation: server.protocolNegotiation ?? undefined,
      tools: readStoredToolsTags(server.name, server.tools),
      staging: server.staging,
      prompts: server.prompts,
      resources: server.resources,
      options,
      oauth: decryptServerOAuth(server.oauth),
      proxy: server.proxy,
      openapi: server.openapi,
      graphql: server.graphql,
      route: server.route,
      passthroughHeaders: server.passthroughHeaders,
      proxySkills: server.proxySkills ?? undefined,
      perSessionClient: server.perSessionClient,
      credentialTemplate: server.credentialTemplate,
      startOnDemand,
      idleTimeoutMs,
    };
  }
}
