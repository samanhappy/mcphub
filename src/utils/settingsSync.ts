import { validPluginName } from './marketplaceBase.js';
import { assertSmartRoutingNameAvailable } from './smartRoutingPath.js';
import fs from 'node:fs';
import { pbkdf2, randomBytes, randomUUID } from 'node:crypto';
import { promisify, isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { getSettingsPath } from '../config/index.js';
import { getUserGroupDao } from '../dao/index.js';
import { getAppDataSource } from '../db/connection.js';
import { Server } from '../db/entities/Server.js';
import { CredentialBinding } from '../db/entities/CredentialBinding.js';
import { Group } from '../db/entities/Group.js';
import { SystemConfig } from '../db/entities/SystemConfig.js';
import { runInDatabaseTransaction } from '../db/transactionContext.js';
import {
  createDefaultSystemConfigFields,
  SYSTEM_CONFIG_ROW_ID,
} from '../db/repositories/SystemConfigRepository.js';
import { expandServerConfig } from '../services/serverConfigEnvironment.js';
import {
  ensureUserGroupsBackfilled,
  MAX_USER_GROUP_DESCRIPTION_LENGTH,
  MAX_USER_GROUP_NAME_LENGTH,
  setUserGroupMembersForSource,
} from '../services/userGroupService.js';
import { SKILLS_DELIVERY_MODES } from '../types/hostedSkill.js';
import { ServerConfig, SETTINGS_SYNC_USER_GROUP_SOURCE } from '../types/index.js';
import type { ToolPolicyRule } from '../types/toolPolicy.js';
import { remapServerIdReferences } from './serverIdReferences.js';
import { normalizeServerConfigForPersistence } from './serverConfigPersistence.js';
import {
  hasPlaintextOAuthSecrets,
  decryptServerOAuth,
  encryptServerOAuth,
  decryptServerSecretRecord,
  encryptServerSecretRecord,
  getServerSecretEncryptionKey,
  isEncryptedServerSecret,
} from './serverSecretEncryption.js';
import { logger } from './logger.js';
import { isLegacyServerId } from './serverIdentity.js';
import { validateAllowedCidrs } from './ssrf.js';
import { validateToolPolicies } from './toolPolicy.js';

const deriveFingerprint = promisify(pbkdf2);

// The declaration may contain client secrets. Salt and stretch it before persistence.
const fingerprintDeclaration = async (declaration: string, previous?: string): Promise<string> => {
  const [previousSalt, previousHash] = previous?.split(':') ?? [];
  const salt =
    /^[a-f0-9]{32}$/.test(previousSalt ?? '') && /^[a-f0-9]{64}$/.test(previousHash ?? '')
      ? previousSalt
      : randomBytes(16).toString('hex');
  const hash = (await deriveFingerprint(declaration, salt, 600_000, 32, 'sha256')).toString('hex');
  return `${salt}:${hash}`;
};

const name = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => value === value.trim());
const selection = z.union([z.literal('all'), z.array(z.string())]);
const declarationSchema = z.object({
  mcpServers: z
    .record(
      name,
      z
        .object({
          id: z.string().uuid().optional(),
          type: z
            .enum(['stdio', 'sse', 'streamable-http', 'openapi', 'graphql', 'route'])
            .optional(),
          url: z.string().optional(),
          command: z.string().optional(),
          args: z.array(z.string()).optional(),
          env: z.record(z.string(), z.string()).optional(),
          headers: z.record(z.string(), z.string()).optional(),
          description: z.string().optional(),
          tags: z.array(z.string()).optional(),
          repositoryUrl: z.string().optional(),
          documentationUrl: z.string().optional(),
          owner: z.string().optional(),
          sharedWithUserGroups: z.array(z.string()).optional(),
          sharedWithUsers: z.array(z.string()).optional(),
          allowGroupGrants: z.boolean().optional(),
          enableKeepAlive: z.boolean().optional(),
          protocolNegotiation: z.enum(['auto', 'legacy']).optional(),
          keepAliveInterval: z.number().int().positive().optional(),
          startOnDemand: z.boolean().optional(),
          idleTimeoutMs: z.number().positive().optional(),
          proxySkills: z.boolean().optional(),
          perSessionClient: z.boolean().optional(),
          passthroughHeaders: z.array(z.string()).optional(),
          options: z.record(z.string(), z.unknown()).optional(),
          tools: z
            .record(
              z.string(),
              z.object({
                enabled: z.boolean(),
                description: z.string().optional(),
                hiddenParams: z.array(z.string()).optional(),
                disableResultCompression: z.boolean().optional(),
                fileStaging: z
                  .object({
                    enabled: z.boolean(),
                    inputParams: z.array(z.string()).optional(),
                    outputParams: z.array(z.string()).optional(),
                  })
                  .optional(),
              }),
            )
            .optional(),
          staging: z
            .object({
              shared: z.boolean().optional(),
              adapter: z.enum(['ssh']).optional(),
            })
            .optional(),
          prompts: z
            .record(
              z.string(),
              z.object({ enabled: z.boolean(), description: z.string().optional() }),
            )
            .optional(),
          resources: z
            .record(
              z.string(),
              z.object({ enabled: z.boolean(), description: z.string().optional() }),
            )
            .optional(),
          enabled: z.boolean().optional(),
          visibility: z.enum(['private', 'group', 'public']).optional(),
          oauth: z.record(z.string(), z.unknown()).optional(),
          route: z
            .object({
              primary: z.string().min(1),
              requireIdentical: z.boolean().optional(),
              defaultRoute: z.string().optional(),
              members: z.record(z.string(), z.string()),
            })
            .optional(),
        })
        .passthrough(),
    )
    .optional(),
  groups: z
    .array(
      z.object({
        name,
        description: z.string().optional(),
        instructions: z.string().optional(),
        skillsDelivery: z.enum(SKILLS_DELIVERY_MODES).optional(),
        pluginName: z.string().refine(validPluginName).optional(),
        owner: z.string().optional(),
        visibility: z.enum(['private', 'group', 'public']).optional(),
        sharedWithUserGroups: z.array(z.string()).optional(),
        sharedWithUsers: z.array(z.string()).optional(),
        servers: z
          .array(
            z.union([
              z.string(),
              z.object({
                name,
                alias: z.string().optional(),
                preserveToolNames: z.boolean().optional(),
                tools: selection.optional(),
                prompts: selection.optional(),
                resources: selection.optional(),
                skills: selection.optional(),
                pinnedTools: z.array(z.string()).optional(),
              }),
            ]),
          )
          .default([]),
      }),
    )
    .optional(),
  userGroups: z
    .array(
      z.object({
        name: name.max(MAX_USER_GROUP_NAME_LENGTH),
        description: z.string().max(MAX_USER_GROUP_DESCRIPTION_LENGTH).optional(),
        // Omitted members are managed elsewhere; [] revokes every synced membership.
        members: z.array(name).optional(),
      }),
    )
    .optional(),
  // Only `toolPolicies` and, when opted in, `network.allowedCidrs` are reconciled;
  // everything else in systemConfig stays seed-only.
  systemConfig: z.object({ toolPolicies: z.unknown().optional() }).passthrough().optional(),
});

/**
 * The declared tool policies, or `undefined` when the file does not declare
 * them (stored policies are then left untouched). Fails closed: `null` and any
 * invalid value reject the whole sync before the transaction starts; `[]` is a
 * valid declaration that clears all policies.
 */
const declaredToolPolicies = (
  systemConfig: Record<string, unknown> | undefined,
): ToolPolicyRule[] | undefined => {
  if (!systemConfig || !Object.prototype.hasOwnProperty.call(systemConfig, 'toolPolicies'))
    return undefined;
  const value = systemConfig.toolPolicies;
  if (value === null || value === undefined)
    throw new Error(
      'Settings sync: systemConfig.toolPolicies must be an array; use [] to clear all policies or omit the key to keep the stored ones',
    );
  try {
    validateToolPolicies(value);
  } catch (error) {
    throw new Error(
      `Settings sync: invalid systemConfig.toolPolicies: ${(error as Error).message}`,
      { cause: error },
    );
  }
  return value;
};

/**
 * The allowlist relaxes SSRF protection for every upstream, so a range left in
 * an existing settings file must not take effect without a separate opt-in.
 */
export const isAllowedCidrsSyncEnabled = (): boolean =>
  process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS === 'true';

/**
 * The declared upstream CIDR allowlist, or `undefined` when its sync is not
 * enabled or the file does not declare it. Invalid values, including `null`,
 * reject the whole sync before the transaction starts; `[]` clears the list.
 */
const declaredAllowedCidrs = (
  systemConfig: Record<string, unknown> | undefined,
): string[] | undefined => {
  if (!isAllowedCidrsSyncEnabled()) return undefined;
  const { network } = z
    .object({ network: z.object({ allowedCidrs: z.unknown().optional() }).optional() })
    .parse(systemConfig ?? {});
  const value = network?.allowedCidrs;
  if (value === undefined) return undefined;
  if (!validateAllowedCidrs(value))
    throw new Error(
      'Settings sync: systemConfig.network.allowedCidrs must be an array of CIDR ranges such as 10.40.2.10/32; use [] to clear it or omit the key to keep the stored list',
    );
  return [...new Set(value)];
};

// Stable object ordering makes a formatting-only Git change harmless to authorization.
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
};

/**
 * Pick the persisted server id for a settings-sync write.
 *
 * An existing row's id is authoritative and preserved. Otherwise the
 * declaration may not carry an id, and an id read from a file is not
 * trustworthy: a name-derived placeholder (`legacyServerId`) is what old
 * file-mode layers materialized on read, and persisting it would make staging
 * refuse the server forever (`isLegacyServerId`). A server that exists only in
 * the synced declaration therefore gets a random UUID instead.
 */
export const resolveSyncedServerId = (
  existingId: string | undefined,
  declaredId: string | undefined,
  serverName: string,
): string => {
  // A name-derived placeholder is not an identity: keeping it would leave the
  // synced server permanently ineligible for staging. Any real id wins.
  if (existingId && !isLegacyServerId(existingId, serverName)) return existingId;
  if (declaredId && !isLegacyServerId(declaredId, serverName)) return declaredId;
  return randomUUID();
};

/** Runs inside the sync transaction: the DAOs used here must see the ambient query runner. */
const reconcileUserGroups = async (
  userGroups: NonNullable<z.infer<typeof declarationSchema>['userGroups']>,
  counts: { created: number; updated: number; unchanged: number },
): Promise<void> => {
  const userGroupDao = getUserGroupDao();
  const groupIds = new Map<string, string>();
  for (const { name, description = '' } of userGroups) {
    const existing = await userGroupDao.findByName(name);
    const unchanged = existing && (existing.description ?? '') === description;
    counts[!existing ? 'created' : unchanged ? 'unchanged' : 'updated']++;
    const group = existing ?? (await userGroupDao.create({ name, description }));
    if (existing && !unchanged) await userGroupDao.update(existing.id, { description });
    groupIds.set(name, group.id);
  }
  // Startup backfills legacy `users.userGroups` only after sync. Do it before touching
  // members, or the recomputed projection would drop groups without a membership row.
  await ensureUserGroupsBackfilled();
  for (const { name, members } of userGroups) {
    if (members === undefined) continue;
    try {
      await setUserGroupMembersForSource(
        groupIds.get(name)!,
        SETTINGS_SYNC_USER_GROUP_SOURCE,
        members,
      );
    } catch (error) {
      throw new Error(
        `Settings sync: could not set members of user group ${name}: ${(error as Error).message}`,
        { cause: error },
      );
    }
  }
};

/** Startup-only reconciliation. Never use loadOriginalSettings: it can write defaults. */
export async function syncSettingsToDatabase(): Promise<void> {
  const mode = process.env.MCPHUB_SETTINGS_SYNC;
  if (!mode) return;
  if (mode !== 'upsert' && mode !== 'prune')
    throw new Error(`Unsupported MCPHUB_SETTINGS_SYNC: ${mode}`);

  const declaration = declarationSchema.parse(
    JSON.parse(fs.readFileSync(getSettingsPath(), 'utf8').replace(/^\uFEFF/, '')),
  );
  for (const name of Object.keys(declaration.mcpServers ?? {}))
    assertSmartRoutingNameAvailable(name);
  for (const group of declaration.groups ?? []) assertSmartRoutingNameAvailable(group.name);
  const names = declaration.groups?.map((group) => group.name) ?? [];
  if (new Set(names).size !== names.length) throw new Error('Duplicate group names in settings');
  const { userGroups } = declaration;
  if (userGroups && new Set(userGroups.map((group) => group.name)).size !== userGroups.length)
    throw new Error('Duplicate user group names in settings');
  const toolPolicies = declaredToolPolicies(declaration.systemConfig);
  const allowedCidrs = declaredAllowedCidrs(declaration.systemConfig);

  // Normalize before opening a transaction so invalid declarations cannot partially apply.
  const servers = await Promise.all(
    Object.entries(declaration.mcpServers ?? {}).map(async ([serverName, input]) => {
      const config = normalizeServerConfigForPersistence(input as ServerConfig);
      if (
        !config.type ||
        (config.type === 'stdio' && !config.command) ||
        ((config.type === 'sse' || config.type === 'streamable-http') && !config.url) ||
        (config.type === 'openapi' && !config.openapi?.url && !config.openapi?.schema) ||
        (config.type === 'graphql' && !config.url) ||
        (config.type === 'route' && !config.route?.primary)
      ) {
        throw new Error(`Server ${serverName} has no connection configuration`);
      }
      if (config.type === 'route' && config.route) {
        for (const [synonym, targetName] of Object.entries(config.route.members)) {
          if (targetName === serverName) {
            throw new Error(
              `Route server ${serverName} member '${synonym}' cannot reference itself`,
            );
          }
          const targetDecl = declaration.mcpServers?.[targetName];
          if (targetDecl?.type === 'route') {
            throw new Error(
              `Route server ${serverName} member '${synonym}' cannot reference another route server '${targetName}'`,
            );
          }
        }
      }
      const oauth = config.oauth ? { ...config.oauth } : undefined;
      // Tokens and pending authorization are runtime state, never declarations.
      if (oauth) {
        delete oauth.accessToken;
        delete oauth.accessTokenExpiresAt;
        delete oauth.refreshToken;
        delete oauth.pendingAuthorization;
      }
      config.oauth = decryptServerOAuth(oauth);
      // Encrypting the declaration file must not change the OAuth fingerprint.
      const expanded = await expandServerConfig({
        ...config,
        env: decryptServerSecretRecord('env', config.env),
      });
      const signature = JSON.stringify(
        canonical({
          type: expanded.type,
          url: expanded.url,
          owner: config.owner ?? null,
          oauth: expanded.oauth ?? null,
        }),
      );
      return { serverName, config, signature };
    }),
  );

  const counts = {
    servers: { created: 0, updated: 0, unchanged: 0, deleted: 0 },
    groups: { created: 0, updated: 0, unchanged: 0, deleted: 0 },
    userGroups: { created: 0, updated: 0, unchanged: 0 },
  };
  let toolPoliciesResult = '';
  let allowedCidrsResult = '';

  await getAppDataSource().transaction(async (manager) => {
    const serverRepo = manager.getRepository(Server);
    for (const { serverName, config, signature } of servers) {
      const existing = await serverRepo.findOneBy({ name: serverName });
      if (existing && config.id && config.id !== existing.id) {
        logger.warn(
          'Settings sync: ignoring declared ID; existing database server ID is retained',
          {
            serverName,
            declaredId: config.id,
            retainedId: existing.id,
          },
        );
      }
      const hash = await fingerprintDeclaration(signature, existing?.settingsSyncHash);
      const sameTarget =
        existing &&
        normalizeServerConfigForPersistence(existing as ServerConfig).type === config.type &&
        existing.url === config.url &&
        (existing.owner ?? null) === (config.owner ?? null);
      const existingOAuth: Server['oauth'] = decryptServerOAuth(existing?.oauth);
      const declaredOAuthMatches = Object.entries(config.oauth ?? {}).every(([key, value]) =>
        isDeepStrictEqual(value, existingOAuth?.[key]),
      );
      const sameOAuth = existing?.settingsSyncHash
        ? existing.settingsSyncHash === hash
        : declaredOAuthMatches;
      // Runtime registration may refine scopes/endpoints. Restore declared fields
      // missing after a disconnect, but retain the upstream's existing values.
      const oauth = sameTarget && sameOAuth ? { ...config.oauth, ...existingOAuth } : config.oauth;
      const data: Record<string, unknown> = {
        id: resolveSyncedServerId(existing?.id, config.id, serverName),
        name: serverName,
        enabled: config.enabled ?? true,
        visibility: config.visibility ?? 'private',
        allowGroupGrants: config.allowGroupGrants === true,
        enableKeepAlive: config.enableKeepAlive ?? false,
        requiresStdioOwnerGrant: config.requiresStdioOwnerGrant === true,
        settingsSyncHash: hash,
        settingsSyncManaged: true,
      };
      // Emit null for every omitted nullable configuration column. TypeORM skips undefined.
      for (const column of serverRepo.metadata.columns) {
        if (column.isNullable && column.propertyName !== 'settingsSyncHash') {
          data[column.propertyName] =
            column.propertyName === 'oauth'
              ? oauth && Object.keys(oauth).length
                ? oauth
                : null
              : (config[column.propertyName as keyof ServerConfig] ?? null);
        }
      }
      const encryptionEnabled = getServerSecretEncryptionKey() !== null;
      const recordAlreadyEncrypted = (record: unknown): boolean => {
        if (!encryptionEnabled || !record || typeof record !== 'object') {
          return true;
        }
        return Object.values(record as Record<string, unknown>).every(
          (val) => typeof val !== 'string' || isEncryptedServerSecret(val),
        );
      };

      const unchanged =
        existing &&
        Object.entries(data).every(([key, value]) => {
          if (key === 'oauth') {
            return (
              isDeepStrictEqual(existingOAuth ?? null, value) &&
              !(encryptionEnabled && hasPlaintextOAuthSecrets(existing.oauth))
            );
          }
          if (key === 'env' || key === 'headers') {
            const existingRaw = existing[key];
            const existingPlain =
              decryptServerSecretRecord(key, existingRaw as Record<string, string> | undefined) ??
              null;
            const targetPlain =
              decryptServerSecretRecord(key, value as Record<string, string> | undefined) ?? null;
            return (
              isDeepStrictEqual(existingPlain, targetPlain) && recordAlreadyEncrypted(existingRaw)
            );
          }
          return isDeepStrictEqual(existing[key as keyof Server] ?? null, value ?? null);
        });
      counts.servers[!existing ? 'created' : unchanged ? 'unchanged' : 'updated']++;
      if (!unchanged) {
        const persistedData: Record<string, unknown> = {
          ...data,
          oauth: encryptServerOAuth(data.oauth as ServerConfig['oauth']) ?? null,
          env:
            data.env === null
              ? null
              : encryptServerSecretRecord(
                  'env',
                  decryptServerSecretRecord('env', data.env as Record<string, string>),
                ),
          headers:
            data.headers === null
              ? null
              : encryptServerSecretRecord(
                  'headers',
                  decryptServerSecretRecord('headers', data.headers as Record<string, string>),
                ),
        };
        const rotatingId = Boolean(existing?.id) && existing!.id !== persistedData.id;
        if (rotatingId) {
          // A new id is an update of the existing row, not a second row with the
          // same name: `save()` on a fresh id would insert and hit the unique
          // name constraint before the references could be remapped.
          await serverRepo.update({ id: existing!.id }, persistedData as never);
          // Same transaction: a deny rule keyed by the old id must move with it,
          // or it silently stops matching.
          await remapServerIdReferences(existing!.id, String(persistedData.id), manager);
        } else {
          await serverRepo.save(serverRepo.create({ ...existing, ...persistedData }));
        }
      }
    }
    const groupRepo = manager.getRepository(Group);
    for (const group of declaration.groups ?? []) {
      const existing = await groupRepo.findOneBy({ name: group.name });
      const data = {
        name: group.name,
        settingsSyncManaged: true,
        servers: group.servers,
        description: group.description ?? null,
        instructions: group.instructions ?? null,
        skillsDelivery: group.skillsDelivery ?? null,
        pluginName: group.pluginName ?? null,
        owner: group.owner ?? null,
        visibility: group.visibility ?? null,
        sharedWithUserGroups: group.sharedWithUserGroups ?? null,
        sharedWithUsers: group.sharedWithUsers ?? null,
      };
      const unchanged =
        existing &&
        Object.entries(data).every(([key, value]) =>
          isDeepStrictEqual(existing[key as keyof Group] ?? null, value ?? null),
        );
      counts.groups[!existing ? 'created' : unchanged ? 'unchanged' : 'updated']++;
      if (!unchanged)
        await groupRepo.save(groupRepo.create({ ...existing, ...data } as unknown as Group));
    }
    if (mode === 'prune') {
      const declaredServers = new Set(Object.keys(declaration.mcpServers ?? {}));
      const declaredGroups = new Set(names);
      const removedServers = new Set<string>();
      if (declaration.mcpServers !== undefined) {
        for (const server of await serverRepo.find()) {
          // Fingerprints identify servers adopted before the ownership column existed.
          if (
            (server.settingsSyncManaged || server.settingsSyncHash) &&
            !declaredServers.has(server.name)
          ) {
            removedServers.add(server.name);
          }
        }
      }
      for (const group of await groupRepo.find()) {
        if (
          declaration.groups !== undefined &&
          group.settingsSyncManaged &&
          !declaredGroups.has(group.name)
        ) {
          await groupRepo.delete({ id: group.id });
          counts.groups.deleted++;
          continue;
        }
        const remaining = group.servers.filter(
          (server) => !removedServers.has(typeof server === 'string' ? server : server.name),
        );
        if (remaining.length !== group.servers.length) {
          if (declaredGroups.has(group.name)) {
            throw new Error(`Group ${group.name} references a server being pruned`);
          }
          await groupRepo.update({ id: group.id }, { servers: remaining });
        }
      }
      if (removedServers.size) {
        // Vector storage is optional; a missing table must not prevent pruning.
        const [{ exists }] = await manager.query(
          "SELECT to_regclass('vector_embeddings') IS NOT NULL AS exists",
        );
        for (const serverName of removedServers) {
          await manager.getRepository(CredentialBinding).delete({ serverName });
          if (exists) {
            await manager.query(
              `DELETE FROM vector_embeddings
               WHERE (content_type = 'server' AND content_id = $1)
                  OR (content_type = 'tool' AND left(content_id, length($1) + 1) = $1 || ':')`,
              [serverName],
            );
          }
          await serverRepo.delete({ name: serverName });
          counts.servers.deleted++;
        }
      }
    }
    if (toolPolicies !== undefined || allowedCidrs !== undefined) {
      // Last, after any server id rotation has remapped the stored rules and
      // fake-IP exceptions: the declared arrays replace the stored ones as a
      // whole, in upsert and prune mode alike.
      const configRepo = manager.getRepository(SystemConfig);
      const existing = await configRepo.findOne({
        where: { id: SYSTEM_CONFIG_ROW_ID },
        lock: { mode: 'pessimistic_write' },
      });
      const patch: Partial<SystemConfig> = {};
      if (toolPolicies !== undefined) {
        const unchanged =
          existing && isDeepStrictEqual(existing.toolPolicies ?? null, toolPolicies);
        if (!unchanged) patch.toolPolicies = toolPolicies;
        toolPoliciesResult = `${unchanged ? 'unchanged' : 'replaced'} (${toolPolicies.length} rules)`;
      }
      if (allowedCidrs !== undefined) {
        const unchanged =
          existing && isDeepStrictEqual(existing.network?.allowedCidrs ?? null, allowedCidrs);
        // Only the allowlist is declared; keep the other network settings.
        if (!unchanged) patch.network = { ...existing?.network, allowedCidrs };
        allowedCidrsResult = `${unchanged ? 'unchanged' : 'replaced'} (${allowedCidrs.length} ranges)`;
      }
      if (!existing) {
        await configRepo.save(
          configRepo.create({ ...createDefaultSystemConfigFields(), ...patch }),
        );
      } else if (Object.keys(patch).length > 0) {
        await configRepo.update({ id: existing.id ?? SYSTEM_CONFIG_ROW_ID }, patch as never);
      }
    }
    if (userGroups !== undefined) {
      if (!manager.queryRunner) throw new Error('Missing settings sync transaction runner');
      await runInDatabaseTransaction(manager.queryRunner, () =>
        reconcileUserGroups(userGroups, counts.userGroups),
      ).result;
    }
  });
  logger.log(
    `Settings sync completed: servers (${counts.servers.created} created, ${counts.servers.updated} updated, ${counts.servers.unchanged} unchanged, ${counts.servers.deleted} deleted); groups (${counts.groups.created} created, ${counts.groups.updated} updated, ${counts.groups.unchanged} unchanged, ${counts.groups.deleted} deleted)`,
  );
  if (userGroups !== undefined)
    logger.log(
      `Settings sync: user groups (${counts.userGroups.created} created, ${counts.userGroups.updated} updated, ${counts.userGroups.unchanged} unchanged)`,
    );
  if (toolPolicies !== undefined)
    logger.log(`Settings sync: systemConfig.toolPolicies ${toolPoliciesResult}`);
  if (allowedCidrs !== undefined)
    logger.log(`Settings sync: systemConfig.network.allowedCidrs ${allowedCidrsResult}`);
}
