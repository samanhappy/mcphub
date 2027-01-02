import {
  normalizeServerConfigForPersistence,
  readStoredMetadataUrl,
  readStoredServerTags,
  readStoredToolsTags,
} from './serverConfigPersistence.js';
import {
  decryptServerOAuth,
  encryptServerOAuth,
  decryptServerSecretRecord,
  encryptServerSecretRecord,
} from './serverSecretEncryption.js';
import { isReplicaMode } from './replicaMode.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { toStoredToken } from './bearerKeyToken.js';
import { assertSmartRoutingSettingsAvailable } from './smartRoutingPath.js';
import { isAllowedCidrsSyncEnabled, syncSettingsToDatabase } from './settingsSync.js';
import { migrateCredentialBindings } from './credentialBindingMigration.js';
import { getSettingsPath, loadOriginalSettings } from '../config/index.js';
import { initializeDatabase } from '../db/connection.js';
import { setDaoFactory } from '../dao/DaoFactory.js';
import { DatabaseDaoFactory } from '../dao/DatabaseDaoFactory.js';
import { UserRepository } from '../db/repositories/UserRepository.js';
import { UserGroupRepository } from '../db/repositories/UserGroupRepository.js';
import { ServerRepository } from '../db/repositories/ServerRepository.js';
import { GroupRepository } from '../db/repositories/GroupRepository.js';
import { SystemConfigRepository } from '../db/repositories/SystemConfigRepository.js';
import { UserConfigRepository } from '../db/repositories/UserConfigRepository.js';
import { OAuthClientRepository } from '../db/repositories/OAuthClientRepository.js';
import { OAuthTokenRepository } from '../db/repositories/OAuthTokenRepository.js';
import { BearerKeyRepository } from '../db/repositories/BearerKeyRepository.js';
import { BuiltinPromptRepository } from '../db/repositories/BuiltinPromptRepository.js';
import { BuiltinResourceRepository } from '../db/repositories/BuiltinResourceRepository.js';
import { PasskeyDaoImpl } from '../dao/PasskeyDao.js';
import { TotpDaoImpl } from '../dao/TotpDao.js';
import { TotpDaoDbImpl } from '../dao/TotpDaoDbImpl.js';
import { PasskeyDaoDbImpl } from '../dao/PasskeyDaoDbImpl.js';
import { ExternalIdentityDaoImpl } from '../dao/ExternalIdentityDao.js';
import { ExternalIdentityDaoDbImpl } from '../dao/ExternalIdentityDaoDbImpl.js';
import { isAuditTableAvailable } from '../services/auditService.js';
import { logger } from './logger.js';

/**
 * Replace usable bearer tokens left in the source settings file with their hashed form
 * (the format file mode already uses). Never fails the migration: the database copy is done.
 */
function scrubSourceFileSecrets(): void {
  let settingsPath = '';
  try {
    settingsPath = getSettingsPath();
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, ''));
    const routing = raw.systemConfig?.routing;
    const legacyKey: string = (routing?.bearerAuthKey || '').trim();
    const hasRawKeys =
      Array.isArray(raw.bearerKeys) && raw.bearerKeys.some((k: any) => k.token && !k.tokenHash);
    if (!hasRawKeys && !routing?.bearerAuthKey) return;

    // an existing array (even empty) is authoritative, as in BearerKeyDaoImpl.loadKeysWithMigration()
    if (Array.isArray(raw.bearerKeys)) {
      for (const key of raw.bearerKeys) {
        if (key.token && !key.tokenHash) {
          Object.assign(key, toStoredToken(key.token));
          delete key.token;
        }
      }
    } else if (legacyKey) {
      // same conversion as the file DAO's legacy migration
      raw.bearerKeys = [
        {
          id: randomUUID(),
          name: 'default',
          ...toStoredToken(legacyKey),
          enabled: !!routing.enableBearerAuth,
          kind: 'system',
          accessType: 'all',
          allowedGroups: [],
          allowedServers: [],
        },
      ];
    }
    if (routing) routing.bearerAuthKey = '';
    fs.writeFileSync(settingsPath, JSON.stringify(raw, null, 2), 'utf8');
    logger.log('  - Replaced plaintext bearer tokens in the source settings file with hashes');
  } catch (error) {
    logger.warn(
      `Migration succeeded, but plaintext bearer tokens may remain in ${settingsPath || 'the settings file'} ` +
        `(could not rewrite it: ${error instanceof Error ? error.message : error}). Remove them manually.`,
    );
  }
}

/**
 * Copies the file-mode JWT bearer identity links of the given users into the
 * database. Throws on any read or write failure, and on a conflicting link: an
 * existing row is accepted only when it pins the same issuer and subject to the
 * same user (an earlier, interrupted run), and is never replaced.
 */
async function migrateExternalIdentityLinks(usernames: string[]): Promise<void> {
  const sourceLinks = new ExternalIdentityDaoImpl();
  const targetLinks = new ExternalIdentityDaoDbImpl();
  for (const username of usernames) {
    for (const link of await sourceLinks.findByUsername(username)) {
      if (await targetLinks.create(link)) {
        logger.log(`  - Migrated an external identity link for user: ${username}`);
        continue;
      }
      const existing = await targetLinks.findByIssuerSubject(link.issuer, link.subjectHash);
      if (existing?.username !== link.username) {
        throw new Error(`Could not migrate the external identity link for user: ${username}`);
      }
    }
  }
}

/**
 * Migrate from file-based configuration to database
 */
export async function migrateToDatabase(seedServersAndGroups = true): Promise<boolean> {
  try {
    logger.log('Starting migration from file to database...');

    // Initialize database connection
    await initializeDatabase();
    logger.log('Database connection established');

    // Validate/import credentials before any configuration writes.
    await migrateCredentialBindings();

    // Load current settings from file
    const settings = loadOriginalSettings(
      !['upsert', 'prune'].includes(process.env.MCPHUB_SETTINGS_SYNC ?? ''),
    );
    logger.log('Loaded settings from file');
    if (seedServersAndGroups) assertSmartRoutingSettingsAvailable(settings);

    // Create repositories
    const userRepo = new UserRepository();
    const serverRepo = new ServerRepository();
    const groupRepo = new GroupRepository();
    const systemConfigRepo = new SystemConfigRepository();
    const userConfigRepo = new UserConfigRepository();
    const oauthClientRepo = new OAuthClientRepository();
    const oauthTokenRepo = new OAuthTokenRepository();
    const bearerKeyRepo = new BearerKeyRepository();
    const builtinPromptRepo = new BuiltinPromptRepository();
    const builtinResourceRepo = new BuiltinResourceRepository();
    const userGroupRepo = new UserGroupRepository();

    // Users that do not exist in the database yet; they and their identity links
    // are migrated, an existing account keeps only its own data.
    const usersToCreate: NonNullable<typeof settings.users> = [];
    for (const user of settings.users ?? []) {
      if (!(await userRepo.exists(user.username))) usersToCreate.push(user);
    }

    // Migrate the pinned JWT bearer identity links before the users they belong
    // to. Without them the next exchange would re-link by email, so a different
    // subject could claim an account that was already pinned. Any failure aborts
    // the migration while the database still has no users, so the next start
    // runs it again instead of skipping it. Links reference users by name only.
    if (usersToCreate.length > 0) {
      await migrateExternalIdentityLinks(usersToCreate.map((user) => user.username));
    }

    // Migrate users
    const createdUsernames = new Set<string>();
    if (settings.users && settings.users.length > 0) {
      logger.log(`Migrating ${settings.users.length} users...`);
      for (const user of settings.users) {
        if (usersToCreate.includes(user)) {
          await userRepo.create({
            username: user.username,
            password: user.password,
            isAdmin: user.isAdmin || false,
            allowStdioInstall: user.allowStdioInstall ?? false,
            email: user.email ?? null,
            ssoUserId: (user as any).ssoUserId ?? null,
            disabled: user.disabled ?? false,
            suspendedAt: user.suspendedAt,
            userGroups: user.userGroups,
          });
          createdUsernames.add(user.username);
          logger.log(`  - Created user: ${user.username}`);
        } else {
          logger.log(`  - User already exists: ${user.username}`);
        }
      }
    }

    // Migrate first-class user groups and memberships
    const migratedGroupIdByOldId = new Map<string, string>();
    if (settings.userGroups && settings.userGroups.length > 0) {
      logger.log(`Migrating ${settings.userGroups.length} user groups...`);
      for (const group of settings.userGroups) {
        const name = typeof group.name === 'string' ? group.name.trim() : '';
        if (!name) continue;
        // Startup sync creates declared groups in its own transaction. Seed only those that
        // exported membership rows point at by ID, so a failed sync leaves none behind.
        if (
          !seedServersAndGroups &&
          !settings.userGroupMemberships?.some((membership) => membership.groupId === group.id)
        )
          continue;
        const existingByName = await userGroupRepo.findByName(name);
        if (existingByName) {
          migratedGroupIdByOldId.set(group.id, existingByName.id);
        } else {
          const created = await userGroupRepo.create({
            id: group.id,
            name,
            description: group.description ?? null,
          });
          migratedGroupIdByOldId.set(group.id, created.id);
        }
      }
    }
    if (settings.userGroupMemberships && settings.userGroupMemberships.length > 0) {
      const groupedByGroupAndSource = new Map<string, { groupId: string; source: string; usernames: string[]; grantedBy?: string }>();
      for (const membership of settings.userGroupMemberships) {
        const resolvedGroupId = migratedGroupIdByOldId.get(membership.groupId) ?? membership.groupId;
        const key = `${resolvedGroupId}\0${membership.source}`;
        const bucket = groupedByGroupAndSource.get(key) ?? {
          groupId: resolvedGroupId,
          source: membership.source,
          usernames: [],
          grantedBy: membership.grantedBy,
        };
        bucket.usernames.push(membership.username);
        groupedByGroupAndSource.set(key, bucket);
      }
      for (const bucket of groupedByGroupAndSource.values()) {
        await userGroupRepo.setMembershipsForGroupBySource(
          bucket.groupId,
          bucket.source,
          bucket.usernames,
          bucket.grantedBy,
        );
      }
    }

    // Startup sync owns these declarations and applies them in one transaction.
    if (seedServersAndGroups && settings.mcpServers) {
      const serverNames = Object.keys(settings.mcpServers);
      logger.log(`Migrating ${serverNames.length} servers...`);
      for (const [name, config] of Object.entries(settings.mcpServers)) {
        const exists = await serverRepo.exists(name);
        if (!exists) {
          // startOnDemand/idleTimeoutMs have no dedicated DB columns and must be
          // mirrored into the schema-less `options` blob (see
          // serverConfigPersistence.ts / ServerDaoDbImpl.ts), otherwise a JSON-mode
          // user who already configured on-demand servers silently loses that
          // setting the moment they migrate to the database.
          const options = {
            ...(config.options ?? {}),
            ...(config.startOnDemand === true ? { startOnDemand: true } : {}),
            ...(typeof config.idleTimeoutMs === 'number' && config.idleTimeoutMs > 0
              ? { idleTimeoutMs: config.idleTimeoutMs }
              : {}),
          };

          // Validate trust on the way into the DB: a hand-edited JSON file must
          // not persist an adapter-less shared declaration or a staged tool.
          // The metadata links go through readStoredMetadataUrl for the same
          // reason tags do: one hand-edited bad URL must not abort the seed
          // after users were already written, which would leave every server
          // that sorts after it missing on the next startup.
          const normalized = normalizeServerConfigForPersistence({
            ...config,
            tags: readStoredServerTags(name, config.tags),
            tools: readStoredToolsTags(name, config.tools),
            repositoryUrl:
              config.repositoryUrl === undefined
                ? undefined
                : readStoredMetadataUrl(name, 'repositoryUrl', config.repositoryUrl),
            documentationUrl:
              config.documentationUrl === undefined
                ? undefined
                : readStoredMetadataUrl(
                    name,
                    'documentationUrl',
                    config.documentationUrl,
                  ),
            type: config.type ?? (config.url ? 'sse' : 'stdio'),
          });
          await serverRepo.create({
            id: config.id ?? randomUUID(),
            name,
            type: config.type,
            description: config.description,
            tags: normalized.tags,
            repositoryUrl: normalized.repositoryUrl,
            documentationUrl: normalized.documentationUrl,
            url: config.url,
            command: config.command,
            requiresStdioOwnerGrant: config.requiresStdioOwnerGrant === true,
            args: config.args,
            env: encryptServerSecretRecord('env', decryptServerSecretRecord('env', config.env)),
            headers: encryptServerSecretRecord(
              'headers',
              decryptServerSecretRecord('headers', config.headers),
            ),
            enabled: config.enabled !== undefined ? config.enabled : true,
            owner: config.owner,
            visibility: config.visibility ?? 'private',
            sharedWithUserGroups: config.sharedWithUserGroups,
            sharedWithUsers: config.sharedWithUsers,
            enableKeepAlive: config.enableKeepAlive,
            protocolNegotiation: config.protocolNegotiation,
            keepAliveInterval: config.keepAliveInterval,
            tools: normalized.tools,
            staging: normalized.staging,
            prompts: config.prompts,
            resources: config.resources,
            options: Object.keys(options).length > 0 ? options : config.options,
            oauth: encryptServerOAuth(decryptServerOAuth(config.oauth)),
            openapi: config.openapi,
            graphql: config.graphql,
            route: config.route,
            passthroughHeaders: config.passthroughHeaders,
            proxySkills: config.proxySkills,
            perSessionClient: config.perSessionClient,
            credentialTemplate: config.credentialTemplate,
            visibleValues: normalized.visibleValues,
          });
          logger.log(`  - Created server: ${name}`);
        } else {
          logger.log(`  - Server already exists: ${name}`);
        }
      }
    }

    // Migrate groups
    if (seedServersAndGroups && settings.groups && settings.groups.length > 0) {
      logger.log(`Migrating ${settings.groups.length} groups...`);
      for (const group of settings.groups) {
        const exists = await groupRepo.existsByName(group.name);
        if (!exists) {
          await groupRepo.create({
            name: group.name,
            description: group.description,
            instructions: group.instructions,
            skillsDelivery: group.skillsDelivery,
            pluginName: group.pluginName,
            servers: Array.isArray(group.servers) ? group.servers : [],
            owner: group.owner,
            visibility: group.visibility,
            sharedWithUserGroups: group.sharedWithUserGroups,
            sharedWithUsers: group.sharedWithUsers,
          });
          logger.log(`  - Created group: ${group.name}`);
        } else {
          logger.log(`  - Group already exists: ${group.name}`);
        }
      }
    }

    // Migrate system config
    if (settings.systemConfig) {
      logger.log('Migrating system configuration...');
      const network = { ...settings.systemConfig.network };
      // Like toolPolicies below, a synced allowlist is validated and written by
      // syncSettingsToDatabase; seeding it here would persist an invalid one.
      if (!seedServersAndGroups && isAllowedCidrsSyncEnabled()) delete network.allowedCidrs;
      const systemConfig = {
        dashboardName: settings.systemConfig.dashboardName,
        normalizeToolNames: settings.systemConfig.normalizeToolNames,
        // With settings sync, syncSettingsToDatabase validates and writes toolPolicies
        ...(seedServersAndGroups ? { toolPolicies: settings.systemConfig.toolPolicies } : {}),
        network,
        // the legacy bearerAuthKey is migrated to a hashed bearer key below
        routing: { ...settings.systemConfig.routing, bearerAuthKey: '' },
        install: settings.systemConfig.install || {},
        smartRouting: settings.systemConfig.smartRouting || {},
        toolResultCompression: settings.systemConfig.toolResultCompression || {},
        nameSeparator: settings.systemConfig.nameSeparator,
        oauth: settings.systemConfig.oauth || {},
        oauthServer: settings.systemConfig.oauthServer || {},
        auth: settings.systemConfig.auth || {},
        enableSessionRebuild: settings.systemConfig.enableSessionRebuild,
        discovery: settings.systemConfig.discovery || {},
        activityLog: settings.systemConfig.activityLog || {},
        fileStaging: settings.systemConfig.fileStaging,
        adminMcp: settings.systemConfig.adminMcp,
      };
      await systemConfigRepo.update(systemConfig);
      logger.log('  - System configuration updated');
    }

    // Migrate bearer auth keys
    logger.log('Migrating bearer authentication keys...');

    // An existing bearerKeys array (even empty) is authoritative, as in BearerKeyDaoImpl.loadKeysWithMigration()
    if (Array.isArray(settings.bearerKeys)) {
      for (const key of settings.bearerKeys) {
        await bearerKeyRepo.create({
          name: key.name,
          // Keys created by a hashing-aware version only carry tokenHash/tokenPrefix
          ...(key.tokenHash
            ? { tokenHash: key.tokenHash, tokenPrefix: key.tokenPrefix }
            : { token: key.token }),
          enabled: key.enabled === true,
          kind: key.kind ?? 'system',
          owner: key.owner,
          accessType: key.accessType,
          allowedGroups: key.allowedGroups ?? [],
          allowedServers: key.allowedServers ?? [],
          excludedGroups: key.excludedGroups ?? [],
          excludedServers: key.excludedServers ?? [],
          ...(key.expiresAt ? { expiresAt: new Date(key.expiresAt) } : {}),
        } as any);
        logger.log(`  - Migrated bearer key: ${key.name} (${key.id ?? 'no-id'})`);
      }
    } else if (settings.systemConfig?.routing) {
      // Fallback to legacy routing.enableBearerAuth / bearerAuthKey
      const routing = settings.systemConfig.routing as any;
      const enableBearerAuth: boolean = !!routing.enableBearerAuth;
      const rawKey: string = (routing.bearerAuthKey || '').trim();

      // Migration rules:
      // 1) enable=false, key empty   -> no keys
      // 2) enable=false, key present -> one disabled key (name=default)
      // 3) enable=true, key present  -> one enabled key (name=default)
      // 4) enable=true, key empty    -> no keys
      if (rawKey) {
        await bearerKeyRepo.create({
          name: 'default',
          token: rawKey,
          enabled: enableBearerAuth,
          kind: 'system',
          accessType: 'all',
          allowedGroups: [],
          allowedServers: [],
        } as any);
        logger.log(
          `  - Migrated legacy bearer auth config to key: default (enabled=${enableBearerAuth})`,
        );
      } else {
        logger.log('  - No legacy bearer auth key found, skipping bearer key migration');
      }
    } else {
      logger.log('  - No bearer auth configuration found, skipping bearer key migration');
    }

    // Migrate user configs
    if (settings.userConfigs) {
      const usernames = Object.keys(settings.userConfigs);
      logger.log(`Migrating ${usernames.length} user configurations...`);
      for (const [username, config] of Object.entries(settings.userConfigs)) {
        const userConfig = {
          routing: config.routing || {},
          additionalConfig: config,
        };
        await userConfigRepo.update(username, userConfig);
        logger.log(`  - Updated configuration for user: ${username}`);
      }
    }

    // Migrate OAuth clients
    if (settings.oauthClients && settings.oauthClients.length > 0) {
      logger.log(`Migrating ${settings.oauthClients.length} OAuth clients...`);
      for (const client of settings.oauthClients) {
        const exists = await oauthClientRepo.exists(client.clientId);
        if (!exists) {
          await oauthClientRepo.create({
            clientId: client.clientId,
            clientSecret: client.clientSecret,
            clientSecretHash: client.clientSecretHash,
            name: client.name,
            redirectUris: client.redirectUris,
            grants: client.grants,
            scopes: client.scopes,
            owner: client.owner,
            clientIdIssuedAt: client.clientIdIssuedAt,
            metadata: client.metadata,
          });
          logger.log(`  - Created OAuth client: ${client.clientId}`);
        } else {
          logger.log(`  - OAuth client already exists: ${client.clientId}`);
        }
      }
    }

    // Migrate OAuth tokens
    if (settings.oauthTokens && settings.oauthTokens.length > 0) {
      logger.log(`Migrating ${settings.oauthTokens.length} OAuth tokens...`);
      const existingTokens = await oauthTokenRepo.findAll();
      const existingHashes = new Set(
        existingTokens.map((t) => t.accessTokenHash).filter((h): h is string => Boolean(h)),
      );
      for (const token of settings.oauthTokens) {
        const exists = token.accessToken
          ? await oauthTokenRepo.exists(token.accessToken)
          : Boolean(token.accessTokenHash && existingHashes.has(token.accessTokenHash));
        if (!exists) {
          const created = await oauthTokenRepo.create({
            accessToken: token.accessToken,
            accessTokenHash: token.accessTokenHash,
            refreshToken: token.refreshToken,
            refreshTokenHash: token.refreshTokenHash,
            rotatedRefreshTokenHash: token.rotatedRefreshTokenHash,
            accessTokenExpiresAt: new Date(token.accessTokenExpiresAt),
            refreshTokenExpiresAt: token.refreshTokenExpiresAt
              ? new Date(token.refreshTokenExpiresAt)
              : undefined,
            scope: token.scope,
            resource: token.resource,
            clientId: token.clientId,
            username: token.username,
            sessionVersion: token.sessionVersion,
            approvalId: token.approvalId,
            familyId: token.familyId,
            rotatedAt: token.rotatedAt ? new Date(token.rotatedAt) : undefined,
          });
          if (created.accessTokenHash) existingHashes.add(created.accessTokenHash);
          logger.log(`  - Created OAuth token for client: ${token.clientId}`);
        } else {
          logger.log(`  - OAuth token already exists for client: ${token.clientId}`);
        }
      }
    }

    async function migratedPublicationGroups(ids?: string[] | null) {
      if (ids == null) return null;
      const mapped = [];
      for (const id of ids) {
        const source = settings.groups?.find((group) => group.id === id);
        const target = source && (await groupRepo.findByName(source.name));
        if (target) mapped.push(target.id);
      }
      return mapped;
    }

    // Migrate built-in prompts
    if (settings.prompts && settings.prompts.length > 0) {
      logger.log(`Migrating ${settings.prompts.length} built-in prompts...`);
      for (const prompt of settings.prompts) {
        const exists = await builtinPromptRepo.findByName(prompt.name);
        if (!exists) {
          await builtinPromptRepo.create({
            name: prompt.name,
            title: prompt.title,
            description: prompt.description,
            template: prompt.template,
            arguments: prompt.arguments,
            groupIds: await migratedPublicationGroups(prompt.groupIds),
            enabled: prompt.enabled !== false,
          } as any);
          logger.log(`  - Created built-in prompt: ${prompt.name}`);
        } else {
          logger.log(`  - Built-in prompt already exists: ${prompt.name}`);
        }
      }
    }

    // Migrate built-in resources
    if (settings.resources && settings.resources.length > 0) {
      logger.log(`Migrating ${settings.resources.length} built-in resources...`);
      for (const resource of settings.resources) {
        const exists = await builtinResourceRepo.findByUri(resource.uri);
        if (!exists) {
          await builtinResourceRepo.create({
            uri: resource.uri,
            name: resource.name,
            description: resource.description,
            mimeType: resource.mimeType,
            content: resource.content,
            groupIds: await migratedPublicationGroups(resource.groupIds),
            enabled: resource.enabled !== false,
          } as any);
          logger.log(`  - Created built-in resource: ${resource.uri}`);
        } else {
          logger.log(`  - Built-in resource already exists: ${resource.uri}`);
        }
      }
    }

    // Migrate passkeys of the users created above from the file-mode sidecar store;
    // an account that already existed in the database keeps only its own passkeys.
    // A damaged store must not block the migration: users can add passkeys again.
    if (createdUsernames.size > 0) {
      try {
        const sourcePasskeys = new PasskeyDaoImpl();
        const targetPasskeys = new PasskeyDaoDbImpl();
        for (const username of createdUsernames) {
          for (const passkey of await sourcePasskeys.findByUsername(username)) {
            if (!(await targetPasskeys.findByCredentialId(passkey.credentialId))) {
              await targetPasskeys.save(passkey);
              logger.log(`  - Migrated a passkey for user: ${username}`);
            }
          }
        }
      } catch (error) {
        logger.warn(
          'Skipped passkey migration; affected users must register their passkeys again',
          error,
        );
      }

      try {
        const sourceTotp = new TotpDaoImpl();
        const targetTotp = new TotpDaoDbImpl();
        for (const username of createdUsernames) {
          const totpRecord = await sourceTotp.findByUsername(username);
          if (totpRecord && !(await targetTotp.findByUsername(username))) {
            await targetTotp.save(totpRecord);
            logger.log(`  - Migrated TOTP 2FA configuration for user: ${username}`);
          }
        }
      } catch (error) {
        logger.warn(
          'Skipped TOTP 2FA migration; affected users must re-enroll two-factor authentication',
          error,
        );
      }
    }

    scrubSourceFileSecrets();

    logger.log('✅ Migration completed successfully');
    return true;
  } catch (error) {
    logger.error('❌ Migration failed:', error);
    return false;
  }
}

/**
 * Initialize database mode
 * This function should be called during application startup when USE_DB=true
 */
export async function initializeDatabaseMode(): Promise<boolean> {
  try {
    logger.log('Initializing database mode...');

    // Initialize database connection
    await initializeDatabase();
    logger.log('Database connection established');

    // Switch to database factory
    setDaoFactory(DatabaseDaoFactory.getInstance());
    logger.log('Switched to database-backed DAO implementations');

    // Check if migration is needed
    const userRepo = new UserRepository();
    const bearerKeyRepo = new BearerKeyRepository();
    const systemConfigRepo = new SystemConfigRepository();

    const userCount = await userRepo.count();

    if (isReplicaMode() && userCount === 0)
      throw new Error('Replica database is not seeded; run db:setup before starting replicas');

    if (userCount === 0) {
      logger.log('No users found in database, running migration...');
      const migrated = await migrateToDatabase(
        !['upsert', 'prune'].includes(process.env.MCPHUB_SETTINGS_SYNC ?? ''),
      );
      if (!migrated) {
        throw new Error('Migration failed');
      }
    } else {
      logger.log(`Database already contains ${userCount} users, skipping configuration migration`);
      await migrateCredentialBindings();

      // One-time migration for legacy bearer auth config stored inside DB routing settings.
      // If bearerKeys table already has data, do nothing.
      const bearerKeyCount = await bearerKeyRepo.count();
      if (bearerKeyCount > 0) {
        logger.log(
          `Bearer keys table already contains ${bearerKeyCount} keys, skipping legacy bearer auth migration`,
        );
      } else {
        const systemConfig = await systemConfigRepo.get();
        const routing = (systemConfig as any)?.routing || {};
        const enableBearerAuth: boolean = !!routing.enableBearerAuth;
        const rawKey: string = (routing.bearerAuthKey || '').trim();

        if (rawKey) {
          await bearerKeyRepo.create({
            name: 'default',
            token: rawKey,
            enabled: enableBearerAuth,
            kind: 'system',
            accessType: 'all',
            allowedGroups: [],
            allowedServers: [],
          } as any);
          await systemConfigRepo.updateSection('routing', { ...routing, bearerAuthKey: '' });
          logger.log(
            `  - Migrated legacy DB routing bearer auth config to key: default (enabled=${enableBearerAuth})`,
          );
        } else {
          logger.log('No legacy DB routing bearer auth key found, skipping bearer key migration');
        }
      }
    }

    await syncSettingsToDatabase();
    if (typeof isAuditTableAvailable === 'function') {
      await isAuditTableAvailable();
    }

    logger.log('✅ Database mode initialized successfully');
    return true;
  } catch (error) {
    logger.error('❌ Failed to initialize database mode:', error);
    return false;
  }
}

/**
 * CLI tool for migration
 */
export async function runMigrationCli(): Promise<void> {
  logger.log('MCPHub Configuration Migration Tool');
  logger.log('====================================\n');

  const success = await migrateToDatabase();

  if (success) {
    logger.log('\n✅ Migration completed successfully!');
    logger.log('You can now set USE_DB=true to use database-backed configuration');
    process.exit(0);
  } else {
    logger.log('\n❌ Migration failed!');
    process.exit(1);
  }
}
