import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataSource } from 'typeorm';
import { CredentialBinding } from '../../src/db/entities/CredentialBinding.js';
import { Group } from '../../src/db/entities/Group.js';
import { Server } from '../../src/db/entities/Server.js';
import { SystemConfig } from '../../src/db/entities/SystemConfig.js';
import { User } from '../../src/db/entities/User.js';
import { UserGroup } from '../../src/db/entities/UserGroup.js';
import { UserGroupMembership } from '../../src/db/entities/UserGroupMembership.js';
import { GroupDaoDbImpl } from '../../src/dao/GroupDaoDbImpl.js';
import { ServerDaoDbImpl } from '../../src/dao/ServerDaoDbImpl.js';
import { UserDaoDbImpl } from '../../src/dao/UserDaoDbImpl.js';
import { UserGroupDaoDbImpl } from '../../src/dao/UserGroupDaoDbImpl.js';
import { scopedDataSource } from '../../src/db/transactionContext.js';
import { setUserGroupManualMembers } from '../../src/services/userGroupService.js';
import { syncSettingsToDatabase } from '../../src/utils/settingsSync.js';

let mockSource: DataSource;
let mockSettingsPath: string;
jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () => scopedDataSource(mockSource),
}));
jest.mock('../../src/dao/index.js', () => ({
  getGroupDao: () => new GroupDaoDbImpl(),
  getServerDao: () => new ServerDaoDbImpl(),
  getUserDao: () => new UserDaoDbImpl(),
  getUserGroupDao: () => new UserGroupDaoDbImpl(),
}));
jest.mock('../../src/config/index.js', () => ({
  getSettingsPath: () => mockSettingsPath,
  replaceEnvVars: jest.requireActual('../../src/config/index.js').replaceEnvVars,
}));

// Only run against an explicitly supplied disposable local PostgreSQL database.
const dbSuite = process.env.MCPHUB_TEST_PG_PORT ? describe : describe.skip;
dbSuite('user group settings sync PostgreSQL persistence (#1823)', () => {
  const userDao = new UserDaoDbImpl();
  const userGroupDao = new UserGroupDaoDbImpl();
  const previousMode = process.env.MCPHUB_SETTINGS_SYNC;
  const write = (settings: unknown) =>
    fs.writeFileSync(mockSettingsPath, JSON.stringify(settings));
  const clear = () =>
    mockSource.query('TRUNCATE users, user_groups, user_group_memberships, servers, groups CASCADE');
  const members = async () =>
    (await userGroupDao.listMemberships()).map((m) => `${m.username}:${m.source}`);
  const groupsOf = async (username: string) =>
    (await userDao.findByUsername(username))?.userGroups ?? [];

  beforeAll(async () => {
    mockSettingsPath = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-user-group-sync-')),
      'settings.json',
    );
    process.env.MCPHUB_SETTINGS_SYNC = 'upsert';
    mockSource = new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port: Number(process.env.MCPHUB_TEST_PG_PORT),
      username: 'mcphub_test',
      password: 'mcphub_test',
      database: 'mcphub_test',
      entities: [SystemConfig, Server, Group, CredentialBinding, User, UserGroup, UserGroupMembership],
      synchronize: true,
    });
    await mockSource.initialize();
  });
  beforeEach(async () => {
    await clear();
    for (const username of ['alice', 'bob'])
      await userDao.create({ username, password: 'x', isAdmin: false });
  });
  afterAll(async () => {
    if (mockSource?.isInitialized) {
      await clear();
      await mockSource.destroy();
    }
    fs.rmSync(path.dirname(mockSettingsPath), { recursive: true, force: true });
    if (previousMode === undefined) delete process.env.MCPHUB_SETTINGS_SYNC;
    else process.env.MCPHUB_SETTINGS_SYNC = previousMode;
  });

  test('grants and revokes declared members without touching manual ones', async () => {
    write({ userGroups: [{ name: 'platform', members: ['alice', 'bob'] }] });
    await syncSettingsToDatabase();
    const group = (await userGroupDao.findByName('platform'))!;
    await setUserGroupManualMembers(group.id, ['bob']);
    expect(await members()).toEqual(['alice:settings_sync', 'bob:manual', 'bob:settings_sync']);

    write({ userGroups: [{ name: 'platform', members: [] }] });
    await syncSettingsToDatabase();
    expect((await userGroupDao.findByName('platform'))?.id).toBe(group.id);
    expect(await members()).toEqual(['bob:manual']);
    expect(await groupsOf('alice')).toEqual([]);
    expect(await groupsOf('bob')).toEqual(['platform']);
  });

  test('an unknown username rolls back servers, groups, members and projections', async () => {
    write({
      mcpServers: { demo: { type: 'streamable-http', url: 'https://example.com/mcp' } },
      userGroups: [
        { name: 'platform', members: ['alice'] },
        { name: 'data', members: ['ghost'] },
      ],
    });
    await expect(syncSettingsToDatabase()).rejects.toThrow('Unknown user(s): ghost');
    expect(await userGroupDao.findAll()).toEqual([]);
    expect(await members()).toEqual([]);
    expect(await groupsOf('alice')).toEqual([]);
    expect(await mockSource.getRepository(Server).count()).toBe(0);
  });
});
