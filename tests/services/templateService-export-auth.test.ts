// Regression tests for template export authorization:
// - Group discovery follows ownership/visibility filtering (GHSA-p589-v5cm-35qg).
// - Server configuration export requires `server.config.read` (owner or admin),
//   matching serverConfigPresenter so shared consumers cannot extract connection
//   URLs, commands, args, headers, OAuth endpoints, or OpenAPI schemas.

const mockServerDao = { findAll: jest.fn(), findById: jest.fn() };
const mockGroupDao = { findAll: jest.fn(), findById: jest.fn() };

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: () => mockServerDao,
  getGroupDao: () => mockGroupDao,
}));

jest.mock('../../src/services/groupService.js', () => ({
  createGroup: jest.fn(),
}));

jest.mock('../../src/services/mcpService.js', () => ({
  addServer: jest.fn(),
}));

import {
  exportTemplate,
  exportGroupTemplate,
} from '../../src/services/templateService.js';

const alice = { username: 'alice', isAdmin: false, userGroups: ['team-a'] };
const admin = { username: 'admin', isAdmin: true };

const servers = [
  { name: 'alice-private', owner: 'alice', visibility: 'private', enabled: true, url: 'http://a' },
  { name: 'bob-private', owner: 'bob', visibility: 'private', enabled: true, url: 'http://b' },
  {
    name: 'bob-public',
    owner: 'bob',
    visibility: 'public',
    enabled: true,
    url: 'http://internal.bob.local/mcp',
    env: { BOB_API_KEY: 'super-secret-value' },
    headers: { 'X-Internal-Tenant': 'secret-tenant' },
  },
  {
    name: 'bob-shared-group',
    owner: 'bob',
    visibility: 'group',
    sharedWithUsers: ['alice'],
    sharedWithUserGroups: ['team-a'],
    enabled: true,
    command: 'node',
    args: ['/srv/internal-server.js', '--internal-flag'],
  },
  {
    name: 'legacy-admin-public',
    visibility: 'public',
    enabled: true,
    url: 'http://legacy.internal/mcp',
  },
];

const groups = [
  {
    id: 'g-alice',
    name: 'AliceG',
    description: '',
    owner: 'alice',
    visibility: 'private',
    servers: [{ name: 'alice-private', tools: 'all', prompts: 'all', resources: 'all' }],
  },
  {
    id: 'g-bob',
    name: 'BobG',
    description: '',
    owner: 'bob',
    visibility: 'private',
    servers: [{ name: 'bob-private', tools: 'all', prompts: 'all', resources: 'all' }],
  },
  {
    id: 'g-mixed',
    name: 'MixedG',
    description: '',
    owner: 'alice',
    visibility: 'private',
    servers: [
      { name: 'alice-private', tools: 'all', prompts: 'all', resources: 'all' },
      { name: 'bob-public', tools: 'all', prompts: 'all', resources: 'all' },
      { name: 'bob-shared-group', tools: 'all', prompts: 'all', resources: 'all' },
      { name: 'legacy-admin-public', tools: 'all', prompts: 'all', resources: 'all' },
      { name: 'bob-private', tools: 'all', prompts: 'all', resources: 'all' },
    ],
  },
  {
    id: 'g-shared-only',
    name: 'SharedOnlyG',
    description: '',
    owner: 'bob',
    visibility: 'public',
    servers: [
      { name: 'bob-public', tools: 'all', prompts: 'all', resources: 'all' },
      { name: 'bob-shared-group', tools: 'all', prompts: 'all', resources: 'all' },
    ],
  },
];

beforeEach(() => {
  jest.clearAllMocks();
  mockServerDao.findAll.mockResolvedValue(servers);
  mockGroupDao.findAll.mockResolvedValue(groups);
});

describe('template export authorization (GHSA-p589 & server.config.read isolation)', () => {
  it('non-admin full export excludes other users’ private and shared servers', async () => {
    const tpl = await exportTemplate({ name: 't', requestingUser: alice });
    expect(tpl.groups.map((g) => g.name).sort()).toEqual(['AliceG', 'MixedG', 'SharedOnlyG']);
    expect(Object.keys(tpl.servers).sort()).toEqual(['alice-private']);
    expect(tpl.requiredEnvVars).toEqual([]);
    const mixedGroup = tpl.groups.find((g) => g.name === 'MixedG');
    expect(mixedGroup?.servers.map((s) => s.name)).toEqual(['alice-private']);
    const sharedOnlyGroup = tpl.groups.find((g) => g.name === 'SharedOnlyG');
    expect(sharedOnlyGroup?.servers).toEqual([]);
  });

  it('admin full export still sees everything', async () => {
    const tpl = await exportTemplate({ name: 't', requestingUser: admin });
    expect(tpl.groups.map((g) => g.name).sort()).toEqual([
      'AliceG',
      'BobG',
      'MixedG',
      'SharedOnlyG',
    ]);
    expect(Object.keys(tpl.servers).sort()).toEqual([
      'alice-private',
      'bob-private',
      'bob-public',
      'bob-shared-group',
      'legacy-admin-public',
    ]);
    expect(tpl.requiredEnvVars).toContain('MCPHUB_BOB_PUBLIC_ENV_BOB_API_KEY');
  });

  it('no requestingUser keeps the legacy unfiltered behavior (system callers)', async () => {
    const tpl = await exportTemplate({ name: 't' });
    expect(Object.keys(tpl.servers)).toHaveLength(5);
  });

  it('fails closed uniformly when requestingUser is null or has an empty username', async () => {
    for (const invalidUser of [
      null as any,
      { username: '', isAdmin: false },
      { username: '', isAdmin: true },
    ]) {
      const tpl = await exportTemplate({
        name: 't',
        requestingUser: invalidUser,
      });
      expect(Object.keys(tpl.servers)).toEqual([]);
      expect(tpl.groups).toEqual([]);

      mockGroupDao.findById.mockResolvedValue(groups[0]);
      await expect(exportGroupTemplate('g-alice', undefined, invalidUser)).resolves.toBeNull();
    }
  });

  it('non-admin cannot export another user’s private group by ID', async () => {
    mockGroupDao.findById.mockResolvedValue(groups[1]);
    await expect(exportGroupTemplate('g-bob', undefined, alice)).resolves.toBeNull();
  });

  it('non-admin exporting own group drops both invisible and non-owned shared servers', async () => {
    mockGroupDao.findById.mockResolvedValue(groups[2]);
    const tpl = await exportGroupTemplate('g-mixed', undefined, alice);
    expect(tpl).not.toBeNull();
    expect(Object.keys(tpl!.servers)).toEqual(['alice-private']);
    expect(tpl!.groups[0].servers.map((s) => s.name)).toEqual(['alice-private']);
  });

  it('non-admin exporting a shared public group strips non-owned server configs', async () => {
    mockGroupDao.findById.mockResolvedValue(groups[3]);
    const tpl = await exportGroupTemplate('g-shared-only', undefined, alice);
    expect(tpl).not.toBeNull();
    expect(Object.keys(tpl!.servers)).toEqual([]);
    expect(tpl!.groups[0].servers).toEqual([]);
  });

  it('non-admin exporting own group keeps its own servers', async () => {
    mockGroupDao.findById.mockResolvedValue(groups[0]);
    const tpl = await exportGroupTemplate('g-alice', undefined, alice);
    expect(tpl).not.toBeNull();
    expect(tpl!.groups[0].name).toBe('AliceG');
    expect(Object.keys(tpl!.servers)).toEqual(['alice-private']);
  });

  it('admin can export any group by ID', async () => {
    mockGroupDao.findById.mockResolvedValue(groups[1]);
    const tpl = await exportGroupTemplate('g-bob', undefined, admin);
    expect(tpl).not.toBeNull();
    expect(tpl!.groups[0].name).toBe('BobG');
    expect(Object.keys(tpl!.servers)).toEqual(['bob-private']);
  });
});
