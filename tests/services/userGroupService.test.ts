import crypto from 'crypto';
import {
  clearUserGroupMembershipsBySource,
  createUserGroup,
  deleteUserGroup,
  ensureUserGroupsBackfilled,
  listAvailableUserGroupNames,
  listUserGroupMembers,
  listUserGroups,
  reconcileManualUserGroupsByNames,
  registerUserGroupDeleteGuard,
  replaceUserGroupMembershipsForSource,
  setUserGroupManualMembers,
  updateUserGroup,
  UserGroupConflictError,
  UserGroupValidationError,
} from '../../src/services/userGroupService.js';
import {
  readSkillSnapshotById,
  removeSkill,
  saveSkillSnapshot,
} from '../../src/services/hostedSkillCatalog.js';

const mockUpdateServerInfoVisibility = jest.fn();
const mockBroadcastToolListChanged = jest.fn();

jest.mock('../../src/services/mcpService.js', () => ({
  updateServerInfoVisibility: (...args: unknown[]) => mockUpdateServerInfoVisibility(...args),
  broadcastToolListChanged: (...args: unknown[]) => mockBroadcastToolListChanged(...args),
}));
import {
  DaoFactory,
  getDaoFactory,
  setDaoFactory,
  UserGroupDao,
} from '../../src/dao/index.js';
import {
  IGroup,
  IUser,
  IUserGroup,
  IUserGroupMembership,
  MANUAL_USER_GROUP_SOURCE,
  ServerConfigWithName,
} from '../../src/types/index.js';

const createMemoryDaoFactory = (seed: {
  users?: IUser[];
  servers?: ServerConfigWithName[];
  groups?: IGroup[];
  userGroups?: IUserGroup[];
  memberships?: IUserGroupMembership[];
}) => {
  const users: IUser[] = [...(seed.users ?? [])];
  const servers: ServerConfigWithName[] = [...(seed.servers ?? [])];
  const groups: IGroup[] = [...(seed.groups ?? [])];
  const userGroups: IUserGroup[] = [...(seed.userGroups ?? [])];
  let memberships: IUserGroupMembership[] = [...(seed.memberships ?? [])];

  const userGroupDao: UserGroupDao = {
    async findAll() {
      return [...userGroups].sort((a, b) => a.name.localeCompare(b.name));
    },
    async findById(id: string) {
      return userGroups.find((g) => g.id === id) ?? null;
    },
    async findByName(name: string) {
      return userGroups.find((g) => g.name === name) ?? null;
    },
    async create(data) {
      if (userGroups.some((g) => g.name === data.name)) {
        throw new Error(`User group "${data.name}" already exists`);
      }
      const created: IUserGroup = {
        id: data.id || crypto.randomUUID(),
        name: data.name,
        ...(data.description ? { description: data.description } : {}),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      userGroups.push(created);
      return created;
    },
    async update(id, data) {
      const idx = userGroups.findIndex((g) => g.id === id);
      if (idx === -1) return null;
      const updated: IUserGroup = {
        ...userGroups[idx],
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.description !== undefined ? { description: data.description || undefined } : {}),
        updatedAt: new Date().toISOString(),
      };
      userGroups[idx] = updated;
      return updated;
    },
    async delete(id) {
      const idx = userGroups.findIndex((g) => g.id === id);
      if (idx === -1) return false;
      userGroups.splice(idx, 1);
      memberships = memberships.filter((m) => m.groupId !== id);
      return true;
    },
    async listMemberships(filter) {
      return memberships.filter((m) => {
        if (filter?.groupId && m.groupId !== filter.groupId) return false;
        if (filter?.username && m.username !== filter.username) return false;
        if (filter?.source && m.source !== filter.source) return false;
        return true;
      });
    },
    async setMembershipsForGroupBySource(groupId, source, usernames, grantedBy) {
      memberships = memberships.filter((m) => !(m.groupId === groupId && m.source === source));
      for (const username of new Set(usernames)) {
        memberships.push({ username, groupId, source, grantedBy });
      }
    },
    async setMembershipsForUserBySource(username, source, groupIds, grantedBy) {
      memberships = memberships.filter((m) => !(m.username === username && m.source === source));
      for (const groupId of new Set(groupIds)) {
        memberships.push({ username, groupId, source, grantedBy });
      }
    },
    async deleteMembershipsByUsername(username) {
      memberships = memberships.filter((m) => m.username !== username);
    },
    async deleteMembershipsBySource(source) {
      const affected = new Set<string>();
      memberships = memberships.filter((m) => {
        if (m.source === source) {
          affected.add(m.username);
          return false;
        }
        return true;
      });
      return [...affected];
    },
  };

  const userDao = {
    async findAll() {
      return users;
    },
    async findByUsername(username: string) {
      return users.find((u) => u.username === username) ?? null;
    },
    async update(username: string, data: Partial<IUser>) {
      const idx = users.findIndex((u) => u.username === username);
      if (idx === -1) return null;
      users[idx] = { ...users[idx], ...data };
      return users[idx];
    },
  };

  const serverDao = {
    async findAll() {
      return servers;
    },
    async update(name: string, data: Partial<ServerConfigWithName>) {
      const idx = servers.findIndex((s) => s.name === name);
      if (idx === -1) return null;
      servers[idx] = { ...servers[idx], ...data };
      return servers[idx];
    },
  };

  const groupDao = {
    async findAll() {
      return groups;
    },
    async update(id: string, data: Partial<IGroup>) {
      const idx = groups.findIndex((g) => g.id === id);
      if (idx === -1) return null;
      groups[idx] = { ...groups[idx], ...data };
      return groups[idx];
    },
  };

  const factory = {
    getUserDao: () => userDao,
    getUserGroupDao: () => userGroupDao,
    getServerDao: () => serverDao,
    getGroupDao: () => groupDao,
  } as unknown as DaoFactory;

  return { factory, users, servers, groups, userGroups };
};

describe('userGroupService', () => {
  let originalFactory: DaoFactory;

  beforeEach(() => {
    originalFactory = getDaoFactory();
    mockUpdateServerInfoVisibility.mockReset();
    mockBroadcastToolListChanged.mockReset();
  });

  afterEach(() => {
    setDaoFactory(originalFactory);
  });

  it('idempotently backfills first-class user groups and manual memberships from legacy data', async () => {
    const store = createMemoryDaoFactory({
      users: [
        { username: 'alice', password: 'x', userGroups: ['engineering', 'data'] },
        { username: 'bob', password: 'x' },
      ],
      servers: [
        { name: 'github', visibility: 'group', sharedWithUserGroups: ['engineering', 'ops'] },
      ],
      groups: [
        { id: 'sg-1', name: 'ServerGroup1', servers: [], sharedWithUserGroups: ['qa'] },
      ],
    });
    setDaoFactory(store.factory);

    await ensureUserGroupsBackfilled();
    await ensureUserGroupsBackfilled();

    const listed = await listUserGroups();
    expect(listed.map((g) => g.name)).toEqual(['data', 'engineering', 'ops', 'qa']);
    const eng = listed.find((g) => g.name === 'engineering')!;
    expect(eng.memberCount).toBe(1);

    const members = await listUserGroupMembers(eng.id);
    expect(members).toEqual([
      { username: 'alice', email: null, disabled: false, sources: [MANUAL_USER_GROUP_SOURCE] },
    ]);
  });

  it('cascades renames and deletions to shared resources and materialized user projections', async () => {
    const store = createMemoryDaoFactory({
      users: [{ username: 'alice', password: 'x' }],
      servers: [{ name: 'srv-1', visibility: 'group', sharedWithUserGroups: ['team-a'] }],
      groups: [{ id: 'g-1', name: 'SG1', servers: [], sharedWithUserGroups: ['team-a'] }],
    });
    setDaoFactory(store.factory);

    const created = await createUserGroup({ name: 'team-a', description: 'Team A' });
    await setUserGroupManualMembers(created.id, ['alice'], 'admin');
    expect(store.users[0].userGroups).toEqual(['team-a']);

    await expect(createUserGroup({ name: 'team-a' })).rejects.toThrow(UserGroupConflictError);

    const renamed = await updateUserGroup(created.id, { name: 'team-alpha' });
    expect(renamed.name).toBe('team-alpha');
    expect(store.servers[0].sharedWithUserGroups).toEqual(['team-alpha']);
    expect(store.groups[0].sharedWithUserGroups).toEqual(['team-alpha']);
    expect(store.users[0].userGroups).toEqual(['team-alpha']);
    expect(mockUpdateServerInfoVisibility).toHaveBeenCalledWith(
      'srv-1',
      'group',
      undefined,
      ['team-alpha'],
    );

    await deleteUserGroup(created.id);
    expect(store.servers[0].sharedWithUserGroups).toEqual([]);
    expect(store.groups[0].sharedWithUserGroups).toEqual([]);
    expect(store.users[0].userGroups).toEqual([]);
    expect(mockUpdateServerInfoVisibility).toHaveBeenLastCalledWith(
      'srv-1',
      'group',
      undefined,
      [],
    );
  });

  it('keeps manual and external memberships isolated and computes deterministic union', async () => {
    const store = createMemoryDaoFactory({
      users: [{ username: 'alice', password: 'x' }],
    });
    setDaoFactory(store.factory);

    const gManual = await createUserGroup({ name: 'manual-only' });
    const gIdp = await createUserGroup({ name: 'idp-only' });
    const gOverlap = await createUserGroup({ name: 'shared-overlap' });

    await setUserGroupManualMembers(gManual.id, ['alice'], 'admin');
    await setUserGroupManualMembers(gOverlap.id, ['alice'], 'admin');

    const sync1 = await replaceUserGroupMembershipsForSource(
      'alice',
      'oidc:entra',
      [gIdp.id, gOverlap.id],
      'oidc-sync',
    );
    expect(sync1.addedGroupIds.sort()).toEqual([gIdp.id, gOverlap.id].sort());
    expect(sync1.effectiveGroupNames).toEqual(['idp-only', 'manual-only', 'shared-overlap']);
    expect(store.users[0].userGroups).toEqual(['idp-only', 'manual-only', 'shared-overlap']);

    // Legacy EditUserForm echoes the effective union back on unrelated profile saves;
    // it must NOT wipe out oidc:entra memberships or promote external-only groups into manual grants.
    const afterManualEcho = await reconcileManualUserGroupsByNames(
      'alice',
      ['idp-only', 'manual-only'],
      'admin',
    );
    expect(afterManualEcho).toEqual(['idp-only', 'manual-only', 'shared-overlap']);

    // External IdP removes shared-overlap and idp-only -> manual-only remains untouched
    // and idp-only is fully revoked (not leaked as a manual grant)
    const sync2 = await replaceUserGroupMembershipsForSource('alice', 'oidc:entra', [], 'oidc-sync');
    expect(sync2.removedGroupIds.sort()).toEqual([gIdp.id, gOverlap.id].sort());
    expect(store.users[0].userGroups).toEqual(['manual-only']);

    // Re-add via IdP and test source-wide clear
    await replaceUserGroupMembershipsForSource('alice', 'oidc:entra', [gIdp.id], 'oidc-sync');
    expect(store.users[0].userGroups).toEqual(['idp-only', 'manual-only']);
    const affected = await clearUserGroupMembershipsBySource('oidc:entra');
    expect(affected).toEqual(['alice']);
    expect(store.users[0].userGroups).toEqual(['manual-only']);
  });

  it('enforces delete guard SPI (unique ID, block, fail-closed, idempotent unregister)', async () => {
    const store = createMemoryDaoFactory({ users: [] });
    setDaoFactory(store.factory);

    const group = await createUserGroup({ name: 'guarded' });

    const unregister = registerUserGroupDeleteGuard('test-guard', (target) => ({
      allow: target.id !== group.id,
      reason: 'Referenced by OIDC mapping',
    }));

    expect(() => registerUserGroupDeleteGuard('test-guard', () => ({ allow: true }))).toThrow(
      /already registered/,
    );

    await expect(deleteUserGroup(group.id)).rejects.toThrow('Referenced by OIDC mapping');

    unregister();
    unregister(); // idempotent

    // Fail-closed when a guard throws
    const unregisterThrowing = registerUserGroupDeleteGuard('throwing-guard', () => {
      throw new Error('db offline');
    });
    await expect(deleteUserGroup(group.id)).rejects.toThrow(UserGroupConflictError);
    unregisterThrowing();

    await deleteUserGroup(group.id);
    expect(await listUserGroups()).toEqual([]);
  });

  it('validates external source parameters and exposes empty groups in share candidates', async () => {
    const store = createMemoryDaoFactory({ users: [{ username: 'alice', password: 'x' }] });
    setDaoFactory(store.factory);

    await createUserGroup({ name: 'empty-team' });
    expect(await listAvailableUserGroupNames()).toEqual(['empty-team']);

    await expect(
      replaceUserGroupMembershipsForSource('alice', MANUAL_USER_GROUP_SOURCE, []),
    ).rejects.toThrow(UserGroupValidationError);
    await expect(
      replaceUserGroupMembershipsForSource('alice', 'oidc:entra', ['non-existent-id']),
    ).rejects.toThrow(UserGroupValidationError);
  });

  it('cascades user group renames and deletions to hosted skills', async () => {
    const skillId = crypto.randomUUID();
    const skillName = `demo-skill-${skillId.slice(0, 8)}`;
    try {
      const store = createMemoryDaoFactory({
        users: [{ username: 'alice', password: 'x' }],
      });
      setDaoFactory(store.factory);

      const now = new Date().toISOString();
      const skillBytes = Buffer.from(`---\nname: ${skillName}\ndescription: demo\n---\n# Demo\n`);
      saveSkillSnapshot({
        skill: {
          id: skillId,
          name: skillName,
          description: 'demo',
          enabled: true,
          global: false,
          groupIds: [],
          owner: 'admin',
          visibility: 'group',
          sharedWithUserGroups: ['team-skill'],
          source: { kind: 'upload' },
          files: [
            {
              path: 'SKILL.md',
              uri: `skill://mcphub/${skillName}/SKILL.md`,
              mimeType: 'text/markdown',
              size: skillBytes.length,
              sha256: crypto.createHash('sha256').update(skillBytes).digest('hex'),
            },
          ],
          createdAt: now,
          updatedAt: now,
        },
        entries: [
          {
            name: skillName,
            description: 'demo',
            uri: `skill://mcphub/${skillName}/SKILL.md`,
            path: 'SKILL.md',
          },
        ],
        contents: [skillBytes],
      });

      await ensureUserGroupsBackfilled();
      const groups = await listUserGroups();
      const skillGroup = groups.find((g) => g.name === 'team-skill');
      expect(skillGroup).toBeDefined();

      await updateUserGroup(skillGroup!.id, { name: 'team-skill-renamed' });
      expect(readSkillSnapshotById(skillId)?.skill.sharedWithUserGroups).toEqual([
        'team-skill-renamed',
      ]);
      expect(mockBroadcastToolListChanged).toHaveBeenCalledTimes(1);

      await deleteUserGroup(skillGroup!.id);
      expect(readSkillSnapshotById(skillId)?.skill.sharedWithUserGroups).toBeUndefined();
      expect(mockBroadcastToolListChanged).toHaveBeenCalledTimes(2);
    } finally {
      removeSkill(skillId);
    }
  });
});
