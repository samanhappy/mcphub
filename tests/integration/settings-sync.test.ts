import { run as encryptSecrets } from '../../src/cli/commands/encrypt-secrets.js';
import { loadOriginalSettings } from '../../src/config/index.js';
import { ServerDaoImpl } from '../../src/dao/ServerDao.js';
import { ServerDaoDbImpl } from '../../src/dao/ServerDaoDbImpl.js';
import { UserGroupDaoImpl } from '../../src/dao/UserGroupDao.js';
import {
  clearOAuthData,
  persistClientCredentials,
  persistTokens,
} from '../../src/services/oauthSettingsStore.js';
import { logger } from '../../src/utils/logger.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMetadataArgsStorage } from 'typeorm';
import { Server } from '../../src/db/entities/Server.js';
import { SystemConfig } from '../../src/db/entities/SystemConfig.js';
import { CredentialBinding } from '../../src/db/entities/CredentialBinding.js';
import { Group } from '../../src/db/entities/Group.js';
import { initializeDatabaseMode } from '../../src/utils/migration.js';
import { syncSettingsToDatabase } from '../../src/utils/settingsSync.js';
import { legacyServerId } from '../../src/utils/serverIdentity.js';
import { IUser, McpSettings } from '../../src/types/index.js';

let settingsPath: string;
const servers = new Map<string, Record<string, unknown>>();
const groups = new Map<string, Record<string, unknown>>();
let failGroupSave = false;
let failDelete = false;
let failSystemConfigWrite = false;
let vectorTableExists = true;
const bindings = new Map<string, Record<string, unknown>>();
const systemConfigs = new Map<string, Record<string, unknown>>();
const embeddings = new Map<string, Record<string, unknown>>();
type UserGroupState = Required<
  Pick<McpSettings, 'users' | 'userGroups' | 'userGroupMemberships'>
>;
let userGroupState: UserGroupState;
let failProjection = false;
class MemoryUserGroupDao extends UserGroupDaoImpl {
  protected async loadSettings() {
    return userGroupState as unknown as McpSettings;
  }
  protected async saveSettings(settings: McpSettings) {
    userGroupState = settings as unknown as UserGroupState;
  }
}
const query = jest.fn(async (sql: string, parameters?: string[]) => {
  if (sql.startsWith('SELECT')) return [{ exists: vectorTableExists }];
  const serverName = parameters![0];
  for (const [key, row] of embeddings) {
    if (
      (row.content_type === 'server' && row.content_id === serverName) ||
      (row.content_type === 'tool' && String(row.content_id).startsWith(`${serverName}:`))
    ) {
      embeddings.delete(key);
    }
  }
  return [];
});
const saveDeclaration = jest.fn();
const transaction = jest.fn(async (run: (manager: unknown) => Promise<void>) => {
  const beforeServers = new Map(servers);
  const beforeSystemConfigs = new Map(systemConfigs);
  const beforeGroups = new Map(groups);
  const beforeBindings = new Map(bindings);
  const beforeEmbeddings = new Map(embeddings);
  const beforeUserGroupState = structuredClone(userGroupState);
  try {
    await run({
      query,
      queryRunner: { isTransactionActive: true },
      getRepository: (entity: unknown) => {
        const rows =
          entity === Server
            ? servers
            : entity === Group
              ? groups
              : entity === SystemConfig
                ? systemConfigs
                : bindings;
        return {
          metadata: {
            columns: getMetadataArgsStorage()
              .columns.filter((column) => column.target === entity)
              .map((column) => ({
                propertyName: column.propertyName,
                isNullable: column.options.nullable,
              })),
          },
          find: async () => [...rows.values()],
          delete: async (criteria: Record<string, unknown>) => {
            if (failDelete && entity === Server) throw new Error('DB delete failed');
            for (const [key, row] of rows) {
              if (Object.entries(criteria).every(([field, value]) => row[field] === value))
                rows.delete(key);
            }
          },
          update: async (criteria: Record<string, unknown>, patch: Record<string, unknown>) => {
            if (failSystemConfigWrite && entity === SystemConfig)
              throw new Error('DB system config write failed');
            // TypeORM rejects empty criteria; a fake that accepts it hides a
            // remap that never writes (the maintainer hit this on PostgreSQL).
            if (Object.keys(criteria).length === 0)
              throw new Error('Empty criteria(s) are not allowed for the update method.');
            for (const [key, row] of rows) {
              if (Object.entries(criteria).every(([field, value]) => row[field] === value))
                rows.set(key, { ...row, ...patch });
            }
          },
          findOneBy: async ({ name }: { name: string }) => rows.get(name) ?? null,
          findOne: async () => [...rows.values()][0] ?? null,
          create: (value: Record<string, unknown>) => value,
          save: async (value: Record<string, unknown>) => {
            saveDeclaration(entity);
            // Postgres rejects a second row with the same name, which is what
            // makes "save the rotated id" fail before the remap can run.
            if (entity === Server) {
              const clash = [...servers.values()].find(
                (row) => row.name === value.name && row.id !== value.id,
              );
              if (clash)
                throw new Error('duplicate key value violates unique constraint "servers_name"');
            }
            if (entity === Group && failGroupSave) throw new Error('DB write failed');
            if (entity === SystemConfig && failSystemConfigWrite)
              throw new Error('DB system config write failed');
            // The system_config singleton has no name; it is keyed by its id.
            rows.set((value.name ?? value.id) as string, {
              id: value.id ?? `id-${value.name}`,
              ...value,
            });
          },
        };
      },
    });
  } catch (error) {
    servers.clear();
    groups.clear();
    bindings.clear();
    embeddings.clear();
    userGroupState = beforeUserGroupState;
    beforeBindings.forEach((value, key) => bindings.set(key, value));
    beforeEmbeddings.forEach((value, key) => embeddings.set(key, value));
    beforeServers.forEach((value, key) => servers.set(key, value));
    systemConfigs.clear();
    beforeSystemConfigs.forEach((value, key) => systemConfigs.set(key, value));
    beforeGroups.forEach((value, key) => groups.set(key, value));
    throw error;
  }
});
const seedServer = jest.fn(async (value: Record<string, unknown>) => {
  servers.set(value.name as string, { id: `id-${value.name}`, ...value });
});
const seedGroup = jest.fn(async (value: Record<string, unknown>) => {
  groups.set(value.name as string, { id: `id-${value.name}`, ...value });
});
const seedUser = jest.fn(async (value: IUser) => {
  userGroupState.users.push(value);
});
const seedUserGroup = jest.fn(async (value: { name: string }) => ({ id: 'seeded', ...value }));
// The first-boot migration seeds systemConfig through the repository, outside the sync transaction.
const seedSystemConfig = jest.fn(async (value: Record<string, unknown>) => {
  systemConfigs.set('default', {
    ...(systemConfigs.get('default') ?? { id: 'default' }),
    ...value,
  });
});
jest.mock('../../src/db/connection.js', () => ({
  initializeDatabase: jest.fn(),
  getAppDataSource: () => ({ transaction }),
}));
jest.mock('../../src/dao/index.js', () => ({
  getServerDao: () => new ServerDaoDbImpl(),
  getUserDao: () => ({
    findByUsername: async () => ({ isAdmin: false }),
    findAll: async () => userGroupState.users,
    update: async (username: string, patch: Partial<IUser>) => {
      if (failProjection) throw new Error('DB user write failed');
      Object.assign(userGroupState.users.find((user) => user.username === username)!, patch);
    },
  }),
  getGroupDao: () => ({ findAll: async () => [...groups.values()] }),
  getUserGroupDao: () => new MemoryUserGroupDao(),
}));
jest.mock('../../src/dao/DaoFactory.js', () => ({ setDaoFactory: jest.fn() }));
jest.mock('../../src/dao/DatabaseDaoFactory.js', () => ({
  DatabaseDaoFactory: { getInstance: () => ({}) },
}));
jest.mock('../../src/dao/CredentialBindingDao.js', () => ({
  CredentialBindingDaoImpl: jest.fn(() => ({ readAll: () => [] })),
}));
jest.mock('../../src/db/repositories/UserRepository.js', () => ({
  UserRepository: jest.fn(() => ({
    count: async () => 0,
    exists: async () => false,
    create: seedUser,
  })),
}));
jest.mock('../../src/db/repositories/UserGroupRepository.js', () => ({
  UserGroupRepository: jest.fn(() => ({
    findByName: async () => null,
    create: seedUserGroup,
    setMembershipsForGroupBySource: jest.fn(),
  })),
}));
jest.mock('../../src/db/repositories/ServerRepository.js', () => ({
  ServerRepository: jest.fn(() => ({
    findAll: async () => [...servers.values()],
    exists: async (name: string) => servers.has(name),
    create: seedServer,
    findByName: async (name: string) => servers.get(name) ?? null,
    update: async (name: string, patch: Record<string, unknown>) => {
      const current = servers.get(name);
      if (!current) return null;
      const updated = { ...current, ...patch };
      servers.set(name, updated);
      return updated;
    },
  })),
}));
jest.mock('../../src/db/repositories/SystemConfigRepository.js', () => ({
  ...jest.requireActual('../../src/db/repositories/SystemConfigRepository.js'),
  SystemConfigRepository: jest.fn(() => ({
    get: async () => systemConfigs.get('default') ?? { id: 'default' },
    update: seedSystemConfig,
  })),
}));
jest.mock('../../src/db/repositories/GroupRepository.js', () => ({
  GroupRepository: jest.fn(() => ({
    existsByName: async (name: string) => groups.has(name),
    create: seedGroup,
  })),
}));
jest.mock('../../src/config/index.js', () => ({
  getSettingsGeneration: () => 0,
  clearSettingsCache: jest.fn(),
  getSettingsPath: () => settingsPath,
  loadOriginalSettings: jest.fn(() => JSON.parse(fs.readFileSync(settingsPath, 'utf8'))),
  replaceEnvVars: jest.requireActual('../../src/config/index.js').replaceEnvVars,
}));

const write = (value: unknown) => fs.writeFileSync(settingsPath, JSON.stringify(value));
const remote = { type: 'streamable-http', url: 'https://example.com/mcp' };

beforeEach(() => {
  settingsPath = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'settings-sync-')),
    'settings.json',
  );
  servers.clear();
  groups.clear();
  failGroupSave = false;
  failDelete = false;
  failSystemConfigWrite = false;
  vectorTableExists = true;
  systemConfigs.clear();
  bindings.clear();
  embeddings.clear();
  userGroupState = { users: [], userGroups: [], userGroupMemberships: [] };
  failProjection = false;
  process.env.MCPHUB_SETTINGS_SYNC = 'upsert';
});
afterEach(() => {
  fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
  delete process.env.MCPHUB_SETTINGS_SYNC;
  delete process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS;
});

test('upserts by name, retains IDs and unrelated entries, clears removed fields on restart', async () => {
  servers.set('ui-only', { id: 'keep', name: 'ui-only' });
  servers.set('remote', {
    id: 'existing-server',
    name: 'remote',
    ...remote,
    headers: { stale: 'value' },
  });
  groups.set('team', { id: 'existing-group', name: 'team', owner: 'old-owner' });
  write({
    mcpServers: { remote, local: { command: 'node', startOnDemand: true, idleTimeoutMs: 1000 } },
    groups: [
      {
        name: 'team',
        servers: [
          {
            name: 'remote',
            alias: 'r',
            preserveToolNames: true,
            tools: ['search'],
            skills: ['skill://remote/guide/SKILL.md'],
          },
        ],
      },
    ],
    users: [{ username: 'ignored' }],
    bearerKeys: ['ignored'],
    systemConfig: { routing: {} },
  });
  const before = fs.readFileSync(settingsPath, 'utf8');
  fs.chmodSync(settingsPath, 0o444);
  const writeSpy = jest.spyOn(fs, 'writeFileSync');
  await syncSettingsToDatabase();
  expect(writeSpy).not.toHaveBeenCalled();
  writeSpy.mockRestore();
  expect(servers.get('remote')).toMatchObject({
    id: 'existing-server',
    headers: null,
    enabled: true,
    visibility: 'private',
  });
  expect(servers.get('local')).toMatchObject({
    options: { startOnDemand: true, idleTimeoutMs: 1000 },
  });
  expect(groups.get('team')).toMatchObject({
    id: 'existing-group',
    owner: null,
    servers: [
      {
        name: 'remote',
        alias: 'r',
        preserveToolNames: true,
        tools: ['search'],
        skills: ['skill://remote/guide/SKILL.md'],
      },
    ],
  });
  const snapshot = [...servers.entries()];
  await syncSettingsToDatabase();
  expect([...servers.entries()]).toEqual(snapshot);
  expect(servers.get('ui-only')).toEqual({ id: 'keep', name: 'ui-only' });
  expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
});

test('rotates an existing legacy id in place and remaps its references (#1056)', async () => {
  // The maintainer reproduced a unique-name violation here: saving the new id
  // inserted a second row before the references could be remapped.
  servers.set('remote', { id: legacyServerId('remote'), name: 'remote' });
  systemConfigs.set('default', {
    id: 'default',
    toolPolicies: [
      { id: 'p1', serverId: legacyServerId('remote'), tools: ['search'], action: 'deny' },
    ],
    network: { fakeIpExceptions: [{ serverId: legacyServerId('remote'), host: 'h' }] },
  });
  write({ mcpServers: { remote } });

  await syncSettingsToDatabase();

  expect(servers.size).toBe(1);
  const stored = servers.get('remote')!;
  expect(stored.id).not.toBe(legacyServerId('remote'));
  const config = systemConfigs.get('default')! as any;
  expect(config.toolPolicies[0].serverId).toBe(stored.id);
  expect(config.network.fakeIpExceptions[0].serverId).toBe(stored.id);
});

test('gives a newly synced server a UUID instead of a name-derived placeholder (#1056 R14)', async () => {
  write({ mcpServers: { remote } });

  await syncSettingsToDatabase();

  const stored = servers.get('remote')!;
  expect(stored.id).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(stored.id).not.toBe(legacyServerId('remote'));

  // The generated id is stable across later syncs (staging refs bind to it).
  await syncSettingsToDatabase();
  expect(servers.get('remote')!.id).toBe(stored.id);
});

test('preserves runtime OAuth on unchanged declarations and invalidates it when declarations change', async () => {
  write({ mcpServers: { remote: { ...remote, oauth: { scopes: ['read'] } } } });
  await syncSettingsToDatabase();
  const stored = servers.get('remote')!;
  stored.oauth = {
    scopes: ['read'],
    clientId: 'dynamic-client',
    clientSecret: 'secret',
    accessToken: 'token',
    refreshToken: 'refresh',
    pendingAuthorization: { state: 'state' },
  };
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual(stored.oauth);
  write({
    mcpServers: { remote: { ...remote, oauth: { scopes: ['write'], accessToken: 'file-token' } } },
  });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual({ scopes: ['write'] });
  write({ mcpServers: { remote } });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toBeNull();
});

test('invalidates OAuth when the upstream URL or an expanded secret changes', async () => {
  process.env.SYNC_TEST_SECRET = 'first';
  const config = { ...remote, oauth: { clientSecret: '${SYNC_TEST_SECRET}' } };
  write({ mcpServers: { remote: config } });
  await syncSettingsToDatabase();
  servers.get('remote')!.oauth = { ...config.oauth, accessToken: 'old' };
  process.env.SYNC_TEST_SECRET = 'second';
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual(config.oauth);
  servers.get('remote')!.oauth = { ...config.oauth, accessToken: 'old' };
  write({ mcpServers: { remote: { ...config, url: 'https://other.example/mcp' } } });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual(config.oauth);
  delete process.env.SYNC_TEST_SECRET;
});

test.each(['upsert', 'prune'])(
  'validates declarations and rolls back failed writes in %s mode',
  async (mode) => {
    process.env.MCPHUB_SETTINGS_SYNC = mode;
    write({ mcpServers: { remote }, groups: [{ name: 'duplicate' }, { name: 'duplicate' }] });
    await expect(syncSettingsToDatabase()).rejects.toThrow('Duplicate');
    expect(transaction).not.toHaveBeenCalled();
    write({ mcpServers: { remote, invalid: { type: 'stdio' } } });
    await expect(syncSettingsToDatabase()).rejects.toThrow('connection configuration');
    expect(transaction).not.toHaveBeenCalled();
    write({ mcpServers: { remote }, groups: [{ name: 'team' }] });
    failGroupSave = true;
    await expect(syncSettingsToDatabase()).rejects.toThrow('DB write failed');
    expect(servers.size).toBe(0);
  },
);

test('syncs an explicitly typed graphql declaration and persists its block', async () => {
  const graphql = {
    schema: 'type Query { ok: Boolean }',
    operations: [{ document: 'query Ok { ok }' }],
  };
  write({ mcpServers: { gql: { type: 'graphql', url: 'https://api.example.com/graphql', graphql } } });

  await syncSettingsToDatabase();

  expect(servers.get('gql')).toMatchObject({
    type: 'graphql',
    url: 'https://api.example.com/graphql',
    graphql,
  });
});

test('rejects a graphql declaration without an endpoint url', async () => {
  write({
    mcpServers: { gql: { type: 'graphql', graphql: { schema: 'type Query { ok: Boolean }' } } },
  });

  await expect(syncSettingsToDatabase()).rejects.toThrow('connection configuration');
  expect(transaction).not.toHaveBeenCalled();
});

test.each(['upsert', 'prune'])(
  'disabled mode does not read files; invalid mode or missing file fails explicitly (%s)',  async (mode) => {
    delete process.env.MCPHUB_SETTINGS_SYNC;
    await syncSettingsToDatabase();
    expect(transaction).not.toHaveBeenCalled();
    process.env.MCPHUB_SETTINGS_SYNC = 'unknown';
    await expect(syncSettingsToDatabase()).rejects.toThrow('Unsupported');
    process.env.MCPHUB_SETTINGS_SYNC = mode;
    await expect(syncSettingsToDatabase()).rejects.toThrow();
  },
);

test('adopts matching UI-created OAuth state and ignores formatting-only changes', async () => {
  const state = {
    clientId: 'client',
    scopes: ['read'],
    accessToken: 'live',
    refreshToken: 'refresh',
  };
  servers.set('remote', { id: 'ui', name: 'remote', ...remote, oauth: state });
  write({ mcpServers: { remote: { ...remote, oauth: { scopes: ['read'], clientId: 'client' } } } });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual(state);
  write({ mcpServers: { remote: { ...remote, oauth: { clientId: 'client', scopes: ['read'] } } } });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual(state);
});

test('resolves server env when deciding whether authorization can be reused', async () => {
  const config = {
    ...remote,
    env: { SYNC_SERVER_SECRET: 'first' },
    oauth: { clientSecret: '${SYNC_SERVER_SECRET}' },
  };
  write({ mcpServers: { remote: config } });
  await syncSettingsToDatabase();
  servers.get('remote')!.oauth = { ...config.oauth, accessToken: 'live' };
  write({ mcpServers: { remote: { ...config, env: { SYNC_SERVER_SECRET: 'second' } } } });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual(config.oauth);
});

test('discards tokens obtained after a dashboard edit to declared OAuth credentials', async () => {
  const config = { ...remote, oauth: { clientId: 'git-client' } };
  write({ mcpServers: { remote: config } });
  await syncSettingsToDatabase();
  await new ServerDaoDbImpl().update('remote', {
    oauth: { clientId: 'dashboard-client', accessToken: 'dashboard-token' },
  });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual(config.oauth);
});

test('salts persisted fingerprints independently while retaining authorization after restart', async () => {
  const config = { ...remote, oauth: { clientSecret: 'a'.repeat(100) } };
  write({ mcpServers: { alpha: config, beta: config } });
  await syncSettingsToDatabase();
  expect(servers.get('alpha')?.settingsSyncHash).not.toEqual(servers.get('beta')?.settingsSyncHash);
  servers.get('alpha')!.oauth = { ...config.oauth, accessToken: 'live' };
  await syncSettingsToDatabase();
  expect(servers.get('alpha')?.oauth).toEqual({ ...config.oauth, accessToken: 'live' });
  write({ mcpServers: { alpha: { ...config, oauth: { clientSecret: 'a'.repeat(99) + 'b' } } } });
  await syncSettingsToDatabase();
  expect(servers.get('alpha')?.oauth).toEqual({ clientSecret: 'a'.repeat(99) + 'b' });
});

test('first boot seeds users but imports server OAuth only through sync', async () => {
  write({
    users: [{ username: 'admin', password: 'hashed', isAdmin: true }],
    mcpServers: {
      remote: {
        ...remote,
        oauth: {
          clientId: 'declared',
          accessToken: 'file-token',
          refreshToken: 'file-refresh',
          pendingAuthorization: { state: 'file-state' },
        },
      },
    },
    groups: [{ name: 'team', servers: ['remote'] }],
  });
  await expect(initializeDatabaseMode()).resolves.toBe(true);
  expect(seedUser).toHaveBeenCalled();
  expect(seedServer).not.toHaveBeenCalled();
  expect(seedGroup).not.toHaveBeenCalled();
  expect(servers.get('remote')?.oauth).toEqual({ clientId: 'declared' });
  expect(groups.get('team')?.servers).toEqual(['remote']);
});

test('first boot rejects duplicate groups without persisting servers or groups', async () => {
  write({ mcpServers: { remote }, groups: [{ name: 'team' }, { name: 'team' }] });
  await expect(initializeDatabaseMode()).resolves.toBe(false);
  expect(servers.size).toBe(0);
  expect(groups.size).toBe(0);
  expect(transaction).not.toHaveBeenCalled();
});

test('first boot rolls back all server and group writes on sync failure', async () => {
  write({ mcpServers: { remote }, groups: [{ name: 'team' }] });
  failGroupSave = true;
  await expect(initializeDatabaseMode()).resolves.toBe(false);
  expect(servers.size).toBe(0);
  expect(groups.size).toBe(0);
});

test('first boot without sync retains the original server and group seed', async () => {
  delete process.env.MCPHUB_SETTINGS_SYNC;
  write({
    mcpServers: { remote: { ...remote, oauth: { accessToken: 'seed-token' } } },
    groups: [{ name: 'team', servers: ['remote'] }],
    systemConfig: { toolPolicies: [{ id: 'seeded', effect: 'deny' }] },
  });
  await expect(initializeDatabaseMode()).resolves.toBe(true);
  expect(seedServer).toHaveBeenCalledTimes(1);
  expect(seedGroup).toHaveBeenCalledTimes(1);
  expect(servers.get('remote')?.oauth).toEqual({ accessToken: 'seed-token' });
  expect(systemConfigs.get('default')?.toolPolicies).toEqual([{ id: 'seeded', effect: 'deny' }]);
  expect(transaction).not.toHaveBeenCalled();
});

test('retains runtime registration scopes and discovered endpoints on unchanged declarations', async () => {
  const config = {
    ...remote,
    oauth: { scopes: ['read', 'write'], dynamicRegistration: { enabled: true } },
  };
  write({ mcpServers: { remote: config } });
  await syncSettingsToDatabase();
  const hash = servers.get('remote')?.settingsSyncHash;
  await persistClientCredentials('remote', {
    clientId: 'registered',
    clientSecret: 'secret',
    scopes: ['read'],
    authorizationEndpoint: 'https://example.com/auth',
    tokenEndpoint: 'https://example.com/token',
  });
  await persistTokens('remote', { accessToken: 'live', refreshToken: 'refresh' });
  const oauth = servers.get('remote')?.oauth;
  expect(servers.get('remote')?.settingsSyncHash).toBe(hash);
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual(oauth);
  expect(await new ServerDaoDbImpl().findById('remote')).not.toHaveProperty('settingsSyncHash');
  await new ServerDaoDbImpl().update('remote', {
    oauth: { ...config.oauth, scopes: ['admin'], accessToken: 'dashboard' },
  });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual(config.oauth);
});

test('an edit to undeclared OAuth fields invalidates authorization instead of triggering adoption', async () => {
  write({
    mcpServers: { remote: { ...remote, oauth: { dynamicRegistration: { enabled: true } } } },
  });
  await syncSettingsToDatabase();
  await persistClientCredentials('remote', { clientId: 'discovered' });
  await persistTokens('remote', { accessToken: 'live' });
  await new ServerDaoDbImpl().update('remote', {
    oauth: { clientId: 'dashboard', accessToken: 'dashboard-token' },
  });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual({ dynamicRegistration: { enabled: true } });
});

test('omitted ownership is cleared on adoption; explicitly declared ownership is retained', async () => {
  servers.set('remote', {
    id: 'owned',
    name: 'remote',
    ...remote,
    owner: 'alice',
    sharedWithUsers: [],
  });
  groups.set('team', { id: 'owned-group', name: 'team', owner: 'alice', sharedWithUsers: [] });
  write({ mcpServers: { remote }, groups: [{ name: 'team' }] });
  await syncSettingsToDatabase();
  expect(servers.get('remote')).toMatchObject({ id: 'owned', owner: null, sharedWithUsers: null });
  expect(groups.get('team')).toMatchObject({
    id: 'owned-group',
    owner: null,
    sharedWithUsers: null,
  });
  write({
    mcpServers: { remote: { ...remote, owner: 'alice' } },
    groups: [{ name: 'team', owner: 'alice' }],
  });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.owner).toBe('alice');
  expect(groups.get('team')?.owner).toBe('alice');
});

test('syncs group instructions and clears them when the key is removed', async () => {
  write({
    mcpServers: { remote },
    groups: [{ name: 'team', instructions: 'Use fetch first.', skillsDelivery: 'both' }],
  });
  await syncSettingsToDatabase();
  expect(groups.get('team')?.instructions).toBe('Use fetch first.');
  expect(groups.get('team')?.skillsDelivery).toBe('both');
  write({ mcpServers: { remote }, groups: [{ name: 'team' }] });
  await syncSettingsToDatabase();
  expect(groups.get('team')?.instructions).toBeNull();
  expect(groups.get('team')?.skillsDelivery).toBeNull();
});

test('rejects non-string group instructions', async () => {
  write({ mcpServers: { remote }, groups: [{ name: 'team', instructions: 42 }] });
  await expect(syncSettingsToDatabase()).rejects.toThrow();
  expect(groups.size).toBe(0);
});

test('keeps hiddenParams in per-tool server config', async () => {
  const tools = { scrape: { enabled: true, hiddenParams: ['profile'] } };
  write({ mcpServers: { remote: { ...remote, tools } } });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.tools).toEqual(tools);
});

test('normalizes declared tags and keeps the declaration fingerprint when only tags change (#1506)', async () => {
  write({ mcpServers: { remote: { ...remote, tags: [' db ', 'DB', 'prod'] } } });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.tags).toEqual(['db', 'prod']);
  const hash = servers.get('remote')?.settingsSyncHash;

  write({ mcpServers: { remote: { ...remote, tags: ['db'] } } });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.tags).toEqual(['db']);
  expect(servers.get('remote')?.settingsSyncHash).toBe(hash);

  write({ mcpServers: { remote } });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.tags).toBeNull();
});

test('reports created, updated and unchanged entries and skips unchanged saves', async () => {
  const log = jest.spyOn(logger, 'log');
  write({ mcpServers: { remote }, groups: [{ name: 'team', servers: ['remote'] }] });
  await syncSettingsToDatabase();
  expect(log).toHaveBeenLastCalledWith(
    'Settings sync completed: servers (1 created, 0 updated, 0 unchanged, 0 deleted); groups (1 created, 0 updated, 0 unchanged, 0 deleted)',
  );
  saveDeclaration.mockClear();
  await syncSettingsToDatabase();
  expect(saveDeclaration).not.toHaveBeenCalled();
  expect(log).toHaveBeenLastCalledWith(
    'Settings sync completed: servers (0 created, 0 updated, 1 unchanged, 0 deleted); groups (0 created, 0 updated, 1 unchanged, 0 deleted)',
  );
  write({
    mcpServers: { remote: { ...remote, description: 'new' } },
    groups: [{ name: 'team', servers: [] }],
  });
  await syncSettingsToDatabase();
  expect(log).toHaveBeenLastCalledWith(
    'Settings sync completed: servers (0 created, 1 updated, 0 unchanged, 0 deleted); groups (0 created, 1 updated, 0 unchanged, 0 deleted)',
  );
  log.mockRestore();
});

test('configuration edits invalidate provenance while unrelated and identical edits retain it', async () => {
  write({ mcpServers: { remote } });
  await syncSettingsToDatabase();
  await persistClientCredentials('remote', { clientId: 'dynamic' });
  await persistTokens('remote', { accessToken: 'live' });
  const dao = new ServerDaoDbImpl();
  const hash = servers.get('remote')?.settingsSyncHash;
  await dao.update('remote', { description: 'dashboard description' });
  await dao.update('remote', { oauth: (await dao.findById('remote'))!.oauth });
  expect(servers.get('remote')?.settingsSyncHash).toBe(hash);
  await syncSettingsToDatabase();
  expect((servers.get('remote')?.oauth as Record<string, unknown>).accessToken).toBe('live');
  await dao.update('remote', { env: { AUTH_TARGET: 'changed' } });
  await persistTokens('remote', { accessToken: 'dashboard-target-token' });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toBeNull();
});

test('restores declared client credentials after runtime clearing without restoring old tokens', async () => {
  const config = {
    ...remote,
    oauth: { clientId: 'static', clientSecret: 'secret', scopes: ['read'] },
  };
  write({ mcpServers: { remote: config } });
  await syncSettingsToDatabase();
  await persistTokens('remote', { accessToken: 'old', refreshToken: 'old-refresh' });
  await clearOAuthData('remote', 'all');
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.oauth).toEqual(config.oauth);
});

test.each(['server', 'group'])(
  'rejects a reserved %s declaration before opening the sync transaction',
  async (kind) => {
    const previous = process.env.SMART_ROUTING_PATH;
    process.env.SMART_ROUTING_PATH = 'my_smart';
    try {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify(
          kind === 'server'
            ? {
                mcpServers: {
                  my_smart: { type: 'streamable-http', url: 'http://example.test/mcp' },
                },
              }
            : { groups: [{ name: 'my_smart', servers: [] }] },
        ),
      );
      await expect(syncSettingsToDatabase()).rejects.toThrow('SMART_ROUTING_PATH');
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.SMART_ROUTING_PATH;
      else process.env.SMART_ROUTING_PATH = previous;
    }
  },
);

test('prunes only managed entries, including legacy fingerprinted servers, and cleans references and runtime data', async () => {
  write({ mcpServers: { remote }, groups: [{ name: 'managed', servers: ['remote'] }] });
  await syncSettingsToDatabase();
  servers.set('legacy', { id: 'legacy', name: 'legacy', settingsSyncHash: 'invalidated' });
  servers.set('ui', { id: 'ui', name: 'ui' });
  groups.set('ui', {
    id: 'ui',
    name: 'ui',
    servers: ['remote', { name: 'legacy', alias: 'old' }, 'ui'],
  });
  bindings.set('remote', { serverName: 'remote', username: 'alice' });
  bindings.set('ui', { serverName: 'ui', username: 'alice' });
  embeddings.set('remote', { content_type: 'server', content_id: 'remote' });
  embeddings.set('tool', { content_type: 'tool', content_id: 'remote:search' });
  embeddings.set('other', { content_type: 'tool', content_id: 'remote-other:search' });
  process.env.MCPHUB_SETTINGS_SYNC = 'prune';
  write({ mcpServers: {}, groups: [] });
  await syncSettingsToDatabase();
  expect([...servers.keys()]).toEqual(['ui']);
  expect([...groups.keys()]).toEqual(['ui']);
  expect(groups.get('ui')?.servers).toEqual(['ui']);
  expect([...bindings.keys()]).toEqual(['ui']);
  expect([...embeddings.keys()]).toEqual(['other']);
  await syncSettingsToDatabase();
  expect([...servers.keys()]).toEqual(['ui']);
});

test('omitted sections retain managed entries; empty sections prune only their own type', async () => {
  write({ mcpServers: { remote }, groups: [{ name: 'managed' }] });
  await syncSettingsToDatabase();
  process.env.MCPHUB_SETTINGS_SYNC = 'prune';
  write({});
  await syncSettingsToDatabase();
  expect(servers.has('remote')).toBe(true);
  expect(groups.has('managed')).toBe(true);
  write({ groups: [] });
  await syncSettingsToDatabase();
  expect(groups.size).toBe(0);
  expect(servers.has('remote')).toBe(true);
  vectorTableExists = false;
  write({ mcpServers: {} });
  await syncSettingsToDatabase();
  expect(servers.size).toBe(0);
  expect(query).not.toHaveBeenCalledWith(expect.stringContaining('DELETE'), expect.anything());
});

test('upsert retains removed managed entries and dashboard edits retain ownership', async () => {
  write({ mcpServers: { remote }, groups: [{ name: 'managed' }] });
  await syncSettingsToDatabase();
  await new ServerDaoDbImpl().update('remote', { description: 'UI edit' });
  write({ mcpServers: {}, groups: [] });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.settingsSyncManaged).toBe(true);
  expect(groups.get('managed')?.settingsSyncManaged).toBe(true);
  expect(await new ServerDaoDbImpl().findById('remote')).not.toHaveProperty('settingsSyncManaged');
});

test('prune rolls back upserts, deletions, references and credentials on failure', async () => {
  write({ mcpServers: { remote }, groups: [{ name: 'managed' }] });
  await syncSettingsToDatabase();
  groups.set('ui', { id: 'ui', name: 'ui', servers: ['remote'] });
  bindings.set('remote', { serverName: 'remote' });
  embeddings.set('remote', { content_type: 'server', content_id: 'remote' });
  process.env.MCPHUB_SETTINGS_SYNC = 'prune';
  write({ mcpServers: { added: remote }, groups: [] });
  failDelete = true;
  await expect(syncSettingsToDatabase()).rejects.toThrow('DB delete failed');
  expect([...servers.keys()]).toEqual(['remote']);
  expect(groups.has('managed')).toBe(true);
  expect(groups.get('ui')?.servers).toEqual(['remote']);
  expect(bindings.has('remote')).toBe(true);
  expect(embeddings.has('remote')).toBe(true);
});

test('rejects declared groups referencing a pruned server without applying changes', async () => {
  write({ mcpServers: { remote } });
  await syncSettingsToDatabase();
  process.env.MCPHUB_SETTINGS_SYNC = 'prune';
  write({ mcpServers: {}, groups: [{ name: 'team', servers: [{ name: 'remote' }] }] });
  await expect(syncSettingsToDatabase()).rejects.toThrow('references a server being pruned');
  expect(servers.has('remote')).toBe(true);
  expect(groups.size).toBe(0);
});

test('prune first boot skips legacy seeds and never writes to the settings file', async () => {
  process.env.MCPHUB_SETTINGS_SYNC = 'prune';
  write({ mcpServers: { remote }, groups: [{ name: 'team' }] });
  fs.chmodSync(settingsPath, 0o444);
  const writeSpy = jest.spyOn(fs, 'writeFileSync');
  try {
    await expect(initializeDatabaseMode()).resolves.toBe(true);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(loadOriginalSettings).toHaveBeenLastCalledWith(false);
    expect(seedServer).not.toHaveBeenCalled();
    expect(seedGroup).not.toHaveBeenCalled();
    expect(servers.get('remote')?.settingsSyncManaged).toBe(true);
    expect(groups.get('team')?.settingsSyncManaged).toBe(true);
  } finally {
    writeSpy.mockRestore();
  }
});

it('round-trips the upstream protocol override and clears it back to automatic negotiation', async () => {
  write({ mcpServers: { remote: { ...remote, protocolNegotiation: 'legacy' } } });
  await syncSettingsToDatabase('upsert');
  const dao = new ServerDaoDbImpl();
  expect((await dao.findById('remote'))?.protocolNegotiation).toBe('legacy');
  write({ mcpServers: { remote: { ...remote, protocolNegotiation: 'auto' } } });
  await syncSettingsToDatabase('upsert');
  expect((await dao.findById('remote'))?.protocolNegotiation).toBe('auto');
  write({ mcpServers: { remote } });
  await syncSettingsToDatabase('upsert');
  expect((await dao.findById('remote'))?.protocolNegotiation).toBeUndefined();
});

test('warns when a declaration ID conflicts with the retained database identity', async () => {
  const warn = jest.spyOn(logger, 'warn');
  servers.set('remote', { id: '11111111-1111-4111-8111-111111111111', name: 'remote', ...remote });
  write({ mcpServers: { remote: { ...remote, id: '22222222-2222-4222-8222-222222222222' } } });
  await syncSettingsToDatabase();
  expect(servers.get('remote')?.id).toBe('11111111-1111-4111-8111-111111111111');
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('ignoring declared ID'),
    expect.objectContaining({
      serverName: 'remote',
      declaredId: '22222222-2222-4222-8222-222222222222',
      retainedId: '11111111-1111-4111-8111-111111111111',
    }),
  );
  warn.mockRestore();
});

describe('systemConfig.toolPolicies reconciliation (#1838)', () => {
  const serverId = '33333333-3333-4333-8333-333333333333';
  const allowSearch = { id: 'allow-search', effect: 'allow', serverId, tool: 'search' };
  const denyAll = { id: 'deny-all', effect: 'deny' };
  const storedConfig = (toolPolicies: unknown[]) =>
    systemConfigs.set('default', {
      id: 'default',
      routing: { skipAuth: true },
      toolPolicies,
    });

  test.each(['upsert', 'prune'])(
    'replaces the stored array as a whole in %s mode',
    async (mode) => {
      process.env.MCPHUB_SETTINGS_SYNC = mode;
      storedConfig([denyAll, { id: 'ui-rule', effect: 'allow', tool: 'other' }]);
      write({
        mcpServers: { remote: { ...remote, id: serverId } },
        systemConfig: { toolPolicies: [allowSearch] },
      });
      await syncSettingsToDatabase();
      expect(systemConfigs.get('default')).toEqual({
        id: 'default',
        routing: { skipAuth: true },
        toolPolicies: [allowSearch],
      });
    },
  );

  test.each(['upsert', 'prune'])(
    'leaves stored policies untouched when the key is absent in %s mode',
    async (mode) => {
      process.env.MCPHUB_SETTINGS_SYNC = mode;
      storedConfig([denyAll]);
      write({ mcpServers: { remote }, systemConfig: { routing: { skipAuth: false } } });
      await syncSettingsToDatabase();
      expect(systemConfigs.get('default')).toEqual({
        id: 'default',
        routing: { skipAuth: true },
        toolPolicies: [denyAll],
      });
    },
  );

  test('clears all stored policies with an empty array', async () => {
    storedConfig([denyAll]);
    write({ mcpServers: { remote }, systemConfig: { toolPolicies: [] } });
    await syncSettingsToDatabase();
    expect(systemConfigs.get('default')?.toolPolicies).toEqual([]);
  });

  test.each([
    ['null', null, 'must be an array'],
    ['an object', { id: 'x', effect: 'allow' }, 'invalid systemConfig.toolPolicies'],
    ['an unknown effect', [{ id: 'x', effect: 'permit' }], 'invalid systemConfig.toolPolicies'],
    ['a rule without id', [{ effect: 'deny' }], 'invalid systemConfig.toolPolicies'],
    ['duplicate rule ids', [denyAll, denyAll], 'invalid systemConfig.toolPolicies'],
  ])('rejects %s before opening the transaction', async (_label, toolPolicies, message) => {
    storedConfig([denyAll]);
    servers.set('kept', { id: 'kept', name: 'kept' });
    process.env.MCPHUB_SETTINGS_SYNC = 'prune';
    write({ mcpServers: { remote }, systemConfig: { toolPolicies } });
    await expect(syncSettingsToDatabase()).rejects.toThrow(message);
    expect(transaction).not.toHaveBeenCalled();
    expect([...servers.keys()]).toEqual(['kept']);
    expect(systemConfigs.get('default')?.toolPolicies).toEqual([denyAll]);
  });

  test('creates a missing system_config row with defaults inside the transaction', async () => {
    write({ mcpServers: { remote }, systemConfig: { toolPolicies: [denyAll] } });
    await syncSettingsToDatabase();
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(systemConfigs.get('default')).toMatchObject({
      id: 'default',
      nameSeparator: '-',
      routing: {},
      toolPolicies: [denyAll],
    });
  });

  test('does not write when the declared policies already match', async () => {
    storedConfig([denyAll]);
    write({ mcpServers: { remote }, systemConfig: { toolPolicies: [denyAll] } });
    const log = jest.spyOn(logger, 'log');
    failSystemConfigWrite = true;
    await syncSettingsToDatabase();
    expect(log).toHaveBeenCalledWith(
      'Settings sync: systemConfig.toolPolicies unchanged (1 rules)',
    );
    log.mockRestore();
  });

  test.each(['upsert', 'prune'])(
    'rolls back server and group changes when the policy write fails in %s mode',
    async (mode) => {
      process.env.MCPHUB_SETTINGS_SYNC = mode;
      servers.set('old', { id: 'old', name: 'old', settingsSyncManaged: true });
      storedConfig([denyAll]);
      write({
        mcpServers: { remote },
        groups: [{ name: 'team' }],
        systemConfig: { toolPolicies: [allowSearch] },
      });
      failSystemConfigWrite = true;
      await expect(syncSettingsToDatabase()).rejects.toThrow('DB system config write failed');
      expect([...servers.keys()]).toEqual(['old']);
      expect(groups.size).toBe(0);
      expect(systemConfigs.get('default')?.toolPolicies).toEqual([denyAll]);
    },
  );

  test('rolls back when creating the missing row fails', async () => {
    write({ mcpServers: { remote }, systemConfig: { toolPolicies: [denyAll] } });
    failSystemConfigWrite = true;
    await expect(syncSettingsToDatabase()).rejects.toThrow('DB system config write failed');
    expect(servers.size).toBe(0);
    expect(systemConfigs.size).toBe(0);
  });

  test('declared policies win over references remapped by a legacy id rotation', async () => {
    servers.set('remote', { id: legacyServerId('remote'), name: 'remote' });
    storedConfig([{ id: 'stale', effect: 'deny', serverId: legacyServerId('remote') }]);
    write({
      mcpServers: { remote: { ...remote, id: serverId } },
      systemConfig: { toolPolicies: [allowSearch] },
    });
    await syncSettingsToDatabase();
    expect(servers.get('remote')?.id).toBe(serverId);
    expect(systemConfigs.get('default')?.toolPolicies).toEqual([allowSearch]);
  });

  test('logs the policy result only when the key is declared', async () => {
    const log = jest.spyOn(logger, 'log');
    write({ mcpServers: { remote } });
    await syncSettingsToDatabase();
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('toolPolicies'));
    write({ mcpServers: { remote }, systemConfig: { toolPolicies: [denyAll] } });
    await syncSettingsToDatabase();
    expect(log).toHaveBeenCalledWith('Settings sync: systemConfig.toolPolicies replaced (1 rules)');
    log.mockRestore();
  });

  test('first boot replaces the seeded policies with the declared ones', async () => {
    write({
      mcpServers: { remote: { ...remote, id: serverId } },
      systemConfig: { toolPolicies: [allowSearch] },
    });
    await expect(initializeDatabaseMode()).resolves.toBe(true);
    expect(systemConfigs.get('default')?.toolPolicies).toEqual([allowSearch]);
  });

  test.each([
    ['null', null],
    ['an invalid rule array', [{ id: 'bad', effect: 'typo' }]],
  ])(
    'first boot fails closed on %s policies without persisting them or servers',
    async (_, toolPolicies) => {
      write({ mcpServers: { remote }, systemConfig: { toolPolicies } });
      await expect(initializeDatabaseMode()).resolves.toBe(false);
      expect(servers.size).toBe(0);
      expect(transaction).not.toHaveBeenCalled();
      expect(systemConfigs.get('default')).not.toHaveProperty('toolPolicies');
    },
  );
});

describe('userGroups reconciliation (#1823)', () => {
  const seed = (memberships: Array<[string, string]> = []) => {
    userGroupState = {
      users: ['alice', 'bob', 'carol'].map((username) => ({
        username,
        password: 'x',
        userGroups: memberships.some(([member]) => member === username) ? ['platform'] : [],
      })),
      userGroups: [{ id: 'platform-id', name: 'platform' }],
      userGroupMemberships: memberships.map(([username, source]) => ({
        username,
        groupId: 'platform-id',
        source,
      })),
    };
  };
  const members = () =>
    userGroupState.userGroupMemberships.map(({ username, source }) => `${username}:${source}`);
  const groupsOf = (username: string) =>
    userGroupState.users.find((user) => user.username === username)?.userGroups;

  test('creates declared groups and their members, and is stable on restart', async () => {
    seed();
    userGroupState.userGroups = [];
    write({
      userGroups: [{ name: 'platform', description: 'Platform team', members: ['alice', 'bob'] }],
    });
    await syncSettingsToDatabase();
    expect(userGroupState.userGroups).toMatchObject([
      { name: 'platform', description: 'Platform team' },
    ]);
    expect(members()).toEqual(['alice:settings_sync', 'bob:settings_sync']);
    expect(groupsOf('alice')).toEqual(['platform']);
    expect(groupsOf('carol')).toEqual([]);
    const snapshot = structuredClone(userGroupState);
    const log = jest.spyOn(logger, 'log');
    await syncSettingsToDatabase();
    expect(userGroupState).toEqual(snapshot);
    expect(log).toHaveBeenCalledWith(
      'Settings sync: user groups (0 created, 0 updated, 1 unchanged)',
    );
    log.mockRestore();
  });

  test('revokes only settings_sync members that are no longer declared', async () => {
    seed([
      ['alice', 'settings_sync'],
      ['bob', 'settings_sync'],
      ['bob', 'manual'],
      ['carol', 'oidc'],
    ]);
    write({ userGroups: [{ name: 'platform', members: [] }] });
    await syncSettingsToDatabase();
    expect(members()).toEqual(['bob:manual', 'carol:oidc']);
    expect(groupsOf('alice')).toEqual([]);
    expect(groupsOf('bob')).toEqual(['platform']);
    expect(groupsOf('carol')).toEqual(['platform']);
  });

  test.each(['upsert', 'prune'])(
    'keeps undeclared groups and memberships in %s mode',
    async (mode) => {
      process.env.MCPHUB_SETTINGS_SYNC = mode;
      seed([
        ['alice', 'manual'],
        ['bob', 'settings_sync'],
      ]);
      const before = structuredClone(userGroupState);
      write({ mcpServers: { remote } });
      await syncSettingsToDatabase();
      expect(userGroupState).toEqual(before);
      write({ userGroups: [] });
      await syncSettingsToDatabase();
      expect(userGroupState).toEqual(before);
    },
  );

  test('omitted members update the group without touching its memberships', async () => {
    seed([
      ['alice', 'manual'],
      ['bob', 'settings_sync'],
    ]);
    write({ userGroups: [{ name: 'platform', description: 'New' }] });
    await syncSettingsToDatabase();
    expect(userGroupState.userGroups).toMatchObject([{ id: 'platform-id', description: 'New' }]);
    expect(members()).toEqual(['alice:manual', 'bob:settings_sync']);
  });

  test('keeps legacy groups that have no membership row yet', async () => {
    seed();
    userGroupState.users[0].userGroups = ['legacy'];
    write({ userGroups: [{ name: 'platform', members: ['alice'] }] });
    await syncSettingsToDatabase();
    expect(groupsOf('alice')).toEqual(['legacy', 'platform']);
  });

  test.each([
    ['null', null],
    ['duplicate names', [{ name: 'platform' }, { name: 'platform' }]],
    ['an empty name', [{ name: '' }]],
    ['an untrimmed name', [{ name: ' platform' }]],
    ['a name over 120 characters', [{ name: 'x'.repeat(121) }]],
    ['null members', [{ name: 'platform', members: null }]],
    ['a non-string member', [{ name: 'platform', members: [1] }]],
  ])('rejects %s before opening the transaction', async (_label, userGroups) => {
    write({ mcpServers: { remote }, userGroups });
    await expect(syncSettingsToDatabase()).rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled();
  });

  test('rolls back the whole sync on an unknown username', async () => {
    seed([['bob', 'settings_sync']]);
    const before = structuredClone(userGroupState);
    write({
      mcpServers: { remote },
      userGroups: [
        { name: 'new-group', members: ['alice'] },
        { name: 'platform', members: ['alice', 'ghost'] },
      ],
    });
    await expect(syncSettingsToDatabase()).rejects.toThrow(
      'could not set members of user group platform: Unknown user(s): ghost',
    );
    expect(userGroupState).toEqual(before);
    expect(servers.size).toBe(0);
  });

  test('rolls back memberships when the projection write fails', async () => {
    seed([['bob', 'settings_sync']]);
    const before = structuredClone(userGroupState);
    write({ mcpServers: { remote }, userGroups: [{ name: 'platform', members: ['alice'] }] });
    failProjection = true;
    await expect(syncSettingsToDatabase()).rejects.toThrow('DB user write failed');
    expect(userGroupState).toEqual(before);
    expect(servers.size).toBe(0);
  });

  test('first boot can use seeded users and leaves no group behind on failure', async () => {
    const users = [{ username: 'alice', password: 'hash' }];
    write({ users, userGroups: [{ name: 'platform', members: ['ghost'] }] });
    await expect(initializeDatabaseMode()).resolves.toBe(false);
    expect(seedUserGroup).not.toHaveBeenCalled();
    expect(userGroupState.userGroups).toEqual([]);

    userGroupState.users = [];
    write({ users, userGroups: [{ name: 'platform', members: ['alice'] }] });
    await expect(initializeDatabaseMode()).resolves.toBe(true);
    expect(groupsOf('alice')).toEqual(['platform']);
  });

  test('first boot still seeds groups that exported memberships reference by ID', async () => {
    write({
      users: [{ username: 'alice', password: 'hash' }],
      userGroups: [{ id: 'exported', name: 'platform' }],
      userGroupMemberships: [{ username: 'alice', groupId: 'exported', source: 'manual' }],
    });
    await expect(initializeDatabaseMode()).resolves.toBe(true);
    expect(seedUserGroup).toHaveBeenCalledWith(expect.objectContaining({ id: 'exported' }));
  });
});

test('encrypts shared OAuth on sync and rotation without losing the grant on restart', async () => {
  const previous = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  try {
    const oauth = { clientId: 'app', clientSecret: '${SYNC_CLIENT_SECRET}' };
    const env = { SYNC_CLIENT_SECRET: 'secret' };
    write({ mcpServers: { remote: { ...remote, env, oauth } } });
    await syncSettingsToDatabase();
    expect((servers.get('remote')!.oauth as Server['oauth'])?.clientSecret).toMatch(/^enc:v1:/);
    await persistTokens('remote', { accessToken: 'first', refreshToken: 'refresh' });
    await persistTokens('remote', { accessToken: 'second' });
    const stored = servers.get('remote')!.oauth as NonNullable<Server['oauth']>;
    expect(stored.accessToken).toMatch(/^enc:v1:/);
    expect(stored.refreshToken).toMatch(/^enc:v1:/);
    await encryptSecrets(['--file', settingsPath], {});
    await syncSettingsToDatabase();
    expect(servers.get('remote')!.oauth).toEqual(stored);
    expect((await new ServerDaoDbImpl().findById('remote'))?.oauth).toEqual({
      ...oauth,
      accessToken: 'second',
      refreshToken: 'refresh',
    });
  } finally {
    if (previous === undefined) delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    else process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = previous;
  }
});

test('round-trips encrypted JSON OAuth secrets and rejects misplaced or unreadable ciphertext', async () => {
  const previous = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');
  try {
    const oauth = {
      clientSecret: 'secret',
      accessToken: 'access',
      refreshToken: 'refresh',
      pendingAuthorization: { state: 'state', codeVerifier: 'verifier' },
      dynamicRegistration: { enabled: true, initialAccessToken: 'initial' },
    };
    write({ mcpServers: { remote: { ...remote, id: 'remote-id', oauth } } });
    const dao = new ServerDaoImpl();
    await dao.update('remote', { enabled: true });
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const stored = saved.mcpServers.remote.oauth;
    for (const value of [
      stored.clientSecret,
      stored.accessToken,
      stored.refreshToken,
      stored.pendingAuthorization.codeVerifier,
      stored.dynamicRegistration.initialAccessToken,
    ]) {
      expect(value).toMatch(/^enc:v1:/);
    }
    expect((await new ServerDaoImpl().findById('remote'))?.oauth).toEqual(oauth);
    stored.accessToken = stored.refreshToken;
    write(saved);
    await expect(new ServerDaoImpl().findById('remote')).rejects.toThrow(/authentication failed/);
    delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    await expect(new ServerDaoImpl().findById('remote')).rejects.toThrow(/not configured/);
  } finally {
    if (previous === undefined) delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    else process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = previous;
  }
});

test('syncs declared CIDRs only when explicitly enabled and preserves other network settings', async () => {
  systemConfigs.set('default', {
    id: 'default',
    network: { allowedCidrs: ['10.0.0.1/32'], fakeIpExceptions: [{ hostname: 'keep' }] },
  });
  write({ systemConfig: { network: { allowedCidrs: ['10.0.0.2/32'] } } });
  await syncSettingsToDatabase();
  expect(systemConfigs.get('default')?.network).toEqual({
    allowedCidrs: ['10.0.0.1/32'],
    fakeIpExceptions: [{ hostname: 'keep' }],
  });
  process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS = 'true';
  await syncSettingsToDatabase();
  expect(systemConfigs.get('default')?.network).toEqual({
    allowedCidrs: ['10.0.0.2/32'],
    fakeIpExceptions: [{ hostname: 'keep' }],
  });
});

test('rejects invalid declared CIDRs before applying server changes', async () => {
  process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS = 'true';
  write({ mcpServers: { remote }, systemConfig: { network: { allowedCidrs: ['10.0.0.1'] } } });
  await expect(syncSettingsToDatabase()).rejects.toThrow();
  expect(servers.size).toBe(0);
});

test('an omitted CIDR field preserves the existing list while an empty array clears it', async () => {
  process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS = 'true';
  systemConfigs.set('default', { id: 'default', network: { allowedCidrs: ['10.0.0.1/32'] } });
  write({ systemConfig: { network: {} } });
  await syncSettingsToDatabase();
  expect(systemConfigs.get('default')?.network).toEqual({ allowedCidrs: ['10.0.0.1/32'] });
  write({ systemConfig: { network: { allowedCidrs: [] } } });
  await syncSettingsToDatabase();
  expect(systemConfigs.get('default')?.network).toEqual({ allowedCidrs: [] });
});

test('rolls back CIDR changes when another declaration cannot be saved', async () => {
  process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS = 'true';
  systemConfigs.set('default', { id: 'default', network: { allowedCidrs: ['10.0.0.1/32'] } });
  failGroupSave = true;
  write({
    systemConfig: { network: { allowedCidrs: ['10.0.0.2/32'] } },
    groups: [{ name: 'team' }],
  });
  await expect(syncSettingsToDatabase()).rejects.toThrow('DB write failed');
  expect(systemConfigs.get('default')?.network).toEqual({ allowedCidrs: ['10.0.0.1/32'] });
});

test('creates the singleton when CIDRs are declared on an empty database', async () => {
  process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS = 'true';
  write({ systemConfig: { network: { allowedCidrs: ['10.0.0.2/32', '10.0.0.2/32'] } } });
  await syncSettingsToDatabase();
  expect(systemConfigs.get('default')?.network).toEqual({ allowedCidrs: ['10.0.0.2/32'] });
});

test.each([
  ['a bare address', ['10.0.0.1']],
  ['null', null],
])('first boot fails closed on %s without persisting the allowlist', async (_, allowedCidrs) => {
  process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS = 'true';
  const fakeIpExceptions = [{ serverId: 's', hostname: 'keep.example.com' }];
  write({
    mcpServers: { remote },
    systemConfig: { network: { allowedCidrs, fakeIpExceptions } },
  });
  await expect(initializeDatabaseMode()).resolves.toBe(false);
  expect(servers.size).toBe(0);
  expect(transaction).not.toHaveBeenCalled();
  expect(systemConfigs.get('default')?.network).toEqual({ fakeIpExceptions });
});

test('first boot writes the declared CIDRs through sync, or through the seed when not opted in', async () => {
  write({ systemConfig: { network: { allowedCidrs: ['10.0.0.2/32'] } } });
  await expect(initializeDatabaseMode()).resolves.toBe(true);
  expect(seedSystemConfig.mock.lastCall?.[0].network).toEqual({ allowedCidrs: ['10.0.0.2/32'] });

  systemConfigs.clear();
  process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS = 'true';
  await expect(initializeDatabaseMode()).resolves.toBe(true);
  expect(seedSystemConfig.mock.lastCall?.[0].network).toEqual({});
  expect(systemConfigs.get('default')?.network).toEqual({ allowedCidrs: ['10.0.0.2/32'] });
});

test('creates a missing system_config row with defaults when only CIDRs are declared', async () => {
  process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS = 'true';
  write({ systemConfig: { network: { allowedCidrs: ['10.0.0.2/32'] } } });
  await syncSettingsToDatabase();
  expect(systemConfigs.get('default')).toMatchObject({
    id: 'default',
    nameSeparator: '-',
    routing: {},
    network: { allowedCidrs: ['10.0.0.2/32'] },
  });
});

test('logs the CIDR result and does not write an unchanged list', async () => {
  process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS = 'true';
  systemConfigs.set('default', { id: 'default', network: { allowedCidrs: ['10.0.0.1/32'] } });
  const log = jest.spyOn(logger, 'log');
  write({ systemConfig: { network: { allowedCidrs: ['10.0.0.2/32'] } } });
  await syncSettingsToDatabase();
  expect(log).toHaveBeenCalledWith(
    'Settings sync: systemConfig.network.allowedCidrs replaced (1 ranges)',
  );
  failSystemConfigWrite = true;
  await syncSettingsToDatabase();
  expect(log).toHaveBeenCalledWith(
    'Settings sync: systemConfig.network.allowedCidrs unchanged (1 ranges)',
  );
  log.mockRestore();
});

test('applies CIDRs and tool policies together after a legacy id rotation', async () => {
  process.env.MCPHUB_SETTINGS_SYNC_ALLOWED_CIDRS = 'true';
  const serverId = '33333333-3333-4333-8333-333333333333';
  const policy = { id: 'allow-search', effect: 'allow', serverId, tool: 'search' };
  servers.set('remote', { id: legacyServerId('remote'), name: 'remote' });
  systemConfigs.set('default', {
    id: 'default',
    routing: { skipAuth: false },
    network: {
      allowedCidrs: ['10.0.0.1/32'],
      fakeIpExceptions: [{ serverId: legacyServerId('remote'), hostname: 'h.example.com' }],
    },
  });
  write({
    mcpServers: { remote: { ...remote, id: serverId } },
    systemConfig: { network: { allowedCidrs: ['10.0.0.2/32'] }, toolPolicies: [policy] },
  });
  await syncSettingsToDatabase();
  expect(systemConfigs.get('default')).toEqual({
    id: 'default',
    routing: { skipAuth: false },
    toolPolicies: [policy],
    network: {
      allowedCidrs: ['10.0.0.2/32'],
      fakeIpExceptions: [{ serverId, hostname: 'h.example.com' }],
    },
  });
});
