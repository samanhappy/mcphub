import { exportGitMarketplace } from '../../src/controllers/gitMarketplaceController.js';
import { requireAdminMiddleware } from '../../src/utils/requireAdmin.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import AdmZip from 'adm-zip';
import { claudeMarketplace } from '../../src/controllers/claudeMarketplaceController.js';
import {
  marketplaceRoutes,
  marketplaceBase,
} from '../../src/services/plugins/distributions/claudeHttp.js';
import {
  buildSkillSnapshot,
  saveSkillSnapshot,
  updateSkillPublication,
} from '../../src/services/hostedSkillCatalog.js';
import {
  getBearerKeyDao,
  getGroupDao,
  getSystemConfigDao,
  getUserDao,
} from '../../src/dao/DaoFactory.js';
import { mcpConnectionRateLimiter, templateRateLimiter } from '../../src/utils/rateLimit.js';
import { toStoredToken } from '../../src/utils/bearerKeyToken.js';
import type { BearerKey, IGroup } from '../../src/types/index.js';

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getGroupDao: jest.fn(),
  getBearerKeyDao: jest.fn(),
  getSystemConfigDao: jest.fn(),
  getUserDao: jest.fn(),
}));
jest.mock('../../src/utils/bearerKeyUsage.js', () => ({ scheduleBearerKeyUsage: jest.fn() }));
const mockAllowedEmailDomains = { value: [] as string[] };
const mockIdentityEmail = { value: 'outsider@gmail.com' };
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: async () => ({ allowedEmailDomains: mockAllowedEmailDomains.value }),
}));
jest.mock('../../src/services/betterAuthSession.js', () => ({
  findBetterAuthIdentity: async () => ({ email: mockIdentityEmail.value, emailVerified: true }),
}));

const app = express();
app.get(marketplaceRoutes('/hub'), mcpConnectionRateLimiter, claudeMarketplace);
const index = '/hub/plugins/claude/marketplace.json';
const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const token = 'secret-fixture-key';
const group: IGroup = {
  id,
  name: 'Team A',
  visibility: 'private',
  owner: 'alice',
  servers: ['upstream-secret'],
};
const config = {
  oauthServer: { enabled: false },
  install: { baseUrl: 'https://hub.example/hub/' },
  routing: { enableBearerAuth: true },
};
let key: BearerKey;
const get = (url = index) =>
  request(app)
    .get(url)
    .set('Authorization', 'Bearer ' + token)
    .set('Host', 'ignored.example');
const original = process.env.MCPHUB_DATA_DIR;
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-market-'));
  process.env.MCPHUB_DATA_DIR = dir;
  key = {
    id: 'key',
    name: 'key',
    enabled: true,
    kind: 'user',
    owner: 'alice',
    accessType: 'groups',
    allowedGroups: [id],
    ...toStoredToken(token),
  };
  (getBearerKeyDao as jest.Mock).mockReturnValue({ findEnabled: async () => [key] });
  (getGroupDao as jest.Mock).mockReturnValue({
    findById: async (value: string) => (value === id ? group : undefined),
    findAll: async () => [group, { ...group, id: other, name: 'Other', visibility: 'public' }],
  });
  (getSystemConfigDao as jest.Mock).mockReturnValue({ get: async () => config });
  (getUserDao as jest.Mock).mockReturnValue({
    findByUsername: async (username: string) => ({
      username,
      disabled: username === 'disabled',
      ...(username === 'outsider' ? { ssoUserId: 'ba-outsider' } : {}),
    }),
  });
});
afterEach(() => {
  if (original === undefined) delete process.env.MCPHUB_DATA_DIR;
  else process.env.MCPHUB_DATA_DIR = original;
  fs.rmSync(dir, { recursive: true, force: true });
});
function publish(name: string, groupId: string, extra: string[] = []) {
  const snapshot = buildSkillSnapshot(name, { type: 'directory', name }, [
    {
      path: 'SKILL.md',
      bytes: Buffer.from('---\nname: ' + name + '\ndescription: Test\n---\nHello'),
    },
    ...extra.map((file) => ({ path: file, bytes: Buffer.from([0, 255]) })),
  ]);
  const { skill } = saveSkillSnapshot(snapshot);
  updateSkillPublication(skill.id, { enabled: true, global: false, groupIds: [groupId] });
  return skill.id;
}
it('checks the grant and active user on every request, including direct archive access', async () => {
  await request(app).get(index).expect(401);
  const { body } = await get().expect(200);
  expect(body.plugins).toHaveLength(1);
  const url = new URL(body.plugins[0].source.url).pathname;
  key.allowedGroups = [other];
  await get(url).expect(404);
  key.allowedGroups = [id];
  key.owner = 'bob';
  expect((await get()).body.plugins).toEqual([]);
  await get(url).expect(404);
  key.owner = 'disabled';
  await get(url).expect(401);
  key.kind = 'system';
  await get(url).expect(404);
  key.accessType = 'servers';
  key.allowedServers = ['upstream-secret'];
  await get().expect(403);
  key.expiresAt = '2000-01-01T00:00:00Z';
  await get().expect(401);
});
it('refuses a personal key whose SSO owner is outside the allowed email domains', async () => {
  mockAllowedEmailDomains.value = ['example.com'];
  key.owner = 'outsider';
  try {
    mockIdentityEmail.value = 'outsider@gmail.com';
    await get().expect(401);
    mockIdentityEmail.value = 'outsider@example.com';
    await get().expect(200);
  } finally {
    mockAllowedEmailDomains.value = [];
  }
});

it('pins repeatable archives and stops serving the previous snapshot after unpublication', async () => {
  const skill = publish('greet', id, ['assets/data.bin']);
  publish('hidden', other);
  const { body, headers } = await get().expect(200);
  expect(headers['cache-control']).toContain('no-store');
  expect((await get()).body).toEqual(body);
  const [{ source, version, name }] = body.plugins;
  expect(source.url).toBe(
    'https://hub.example/hub/plugins/claude/' + id + '/' + source.sha256 + '.zip',
  );
  const url = new URL(source.url).pathname;
  const zip = (await get(url).responseType('blob').expect(200)).body;
  expect(createHash('sha256').update(zip).digest('hex')).toBe(source.sha256);
  const archive = new AdmZip(zip);
  expect(
    archive
      .getEntries()
      .map((e) => e.entryName)
      .sort(),
  ).toEqual([
    '.claude-plugin/plugin.json',
    '.mcp.json',
    'skills/greet/SKILL.md',
    'skills/greet/assets/data.bin',
  ]);
  expect(archive.readFile('skills/greet/assets/data.bin')).toEqual(Buffer.from([0, 255]));
  expect(JSON.parse(archive.readAsText('.claude-plugin/plugin.json'))).toMatchObject({
    version,
    name,
  });
  expect(JSON.parse(archive.readAsText('.mcp.json'))).toEqual({
    mcpServers: {
      [name]: {
        type: 'http',
        url: 'https://hub.example/hub/mcp/' + id,
        headers: { Authorization: 'Bearer ${MCPHUB_TOKEN}' },
      },
    },
  });
  updateSkillPublication(skill, { enabled: true, global: false, groupIds: [] });
  await get(url).expect(404);
  expect((await get()).body.plugins[0].version).not.toBe(version);
});
it('keeps highly compressible Skills within the Claude archive ratio limit', async () => {
  const bytes = Buffer.alloc(1024 * 1024);
  const { skill } = saveSkillSnapshot(
    buildSkillSnapshot('fixture', { type: 'directory', name: 'fixture' }, [
      { path: 'SKILL.md', bytes: Buffer.from('---\nname: fixture\ndescription: Test\n---\nHello') },
      { path: 'data.bin', bytes },
    ]),
  );
  updateSkillPublication(skill.id, { enabled: true, global: false, groupIds: [id] });
  const { body } = await get().expect(200);
  const { source } = body.plugins[0];
  const zip = (await get(new URL(source.url).pathname).responseType('blob').expect(200)).body;
  const archive = new AdmZip(zip);
  const total = archive.getEntries().reduce((sum, entry) => sum + entry.header.size, 0);
  expect(total).toBeLessThanOrEqual(zip.length * 50);
  expect(archive.readFile('skills/fixture/data.bin')?.equals(bytes)).toBe(true);
  expect(createHash('sha256').update(zip).digest('hex')).toBe(source.sha256);
});

it('respects off delivery', async () => {
  publish('demo', id);
  (getGroupDao as jest.Mock).mockReturnValue({
    findAll: async () => [{ ...group, skillsDelivery: 'off' }],
  });
  const url = new URL((await get().expect(200)).body.plugins[0].source.url);
  const zip = new AdmZip((await get(url.pathname).responseType('blob').expect(200)).body);
  expect(zip.getEntries()).toHaveLength(2);
});
it.each([
  'http://hub.example',
  'https://user:pass@hub.example',
  'https://localhost',
  'https://127.0.0.1',
  'https://host/?token=x',
])('rejects unsafe base %s', (value) => expect(marketplaceBase(value)).toBeUndefined());

it('denies revoked keys, disabled bearer authentication and invalid install origins', async () => {
  key.enabled = false;
  await get().expect(401);
  key.enabled = true;
  (getSystemConfigDao as jest.Mock).mockReturnValue({
    get: async () => ({ ...config, routing: { enableBearerAuth: false } }),
  });
  await get().expect(401);
  (getSystemConfigDao as jest.Mock).mockReturnValue({
    get: async () => ({ install: { baseUrl: 'http://localhost' } }),
  });
  await get().expect(503);
});

it('only publishes public groups for a scoped system key and honors custom headers', async () => {
  key.kind = 'system';
  key.allowedGroups = [id, other];
  (getSystemConfigDao as jest.Mock).mockReturnValue({
    get: async () => ({
      ...config,
      oauthServer: { enabled: true, dynamicRegistration: { enabled: true } },
      routing: { bearerAuthHeaderName: 'X-Hub' },
    }),
  });
  await get().expect(401);
  const { body } = await request(app)
    .get(index)
    .set('X-Hub', 'Bearer ' + token)
    .expect(200);
  expect(body.plugins.map((entry: { name: string }) => entry.name)).toEqual(['other']);
});

it('fails closed if a published file no longer matches its digest', async () => {
  publish('demo', id);
  const url = new URL((await get().expect(200)).body.plugins[0].source.url);
  fs.writeFileSync(path.join(dir, 'skills/demo/SKILL.md'), 'changed');
  await get(url.pathname).expect(500);
});

it('limits the total number of files across Skills in a group', async () => {
  for (const name of ['one', 'two'])
    publish(
      name,
      id,
      Array.from({ length: 256 }, (_, i) => 'file-' + i),
    );
  await get().expect(413);
});

const gitApp = express();
gitApp.get(
  '/groups/:id/marketplace.zip',
  (req, _res, next) => {
    Object.assign(req, { user: { isAdmin: req.get('X-Test-Admin') === 'yes' } });
    next();
  },
  requireAdminMiddleware,
  templateRateLimiter,
  exportGitMarketplace,
);
const downloadGit = (groupId = id) =>
  request(gitApp)
    .get('/groups/' + groupId + '/marketplace.zip')
    .set('X-Test-Admin', 'yes')
    .responseType('blob');

it('withdraws ambiguous names from the index, direct downloads and Git exports', async () => {
  const url = new URL((await get().expect(200)).body.plugins[0].source.url);
  key.allowedGroups = [id, other];
  (getGroupDao as jest.Mock).mockReturnValue({
    findById: async () => group,
    findAll: async () => [group, { ...group, id: other, name: 'team-a' }],
  });
  expect((await get().expect(200)).body.plugins).toEqual([]);
  await get(url.pathname).expect(404);
  await downloadGit().expect(409);
});

it('exports one group to both Git indexes for admins without embedding credentials', async () => {
  publish('greet', id, ['assets/data.bin']);
  publish('other-group-skill', other);
  await request(gitApp)
    .get('/groups/' + id + '/marketplace.zip')
    .expect(403);
  await downloadGit(other).expect(404);
  await downloadGit('invalid').expect(404);
  const { body, headers } = await downloadGit().expect(200);
  expect(headers['cache-control']).toContain('no-store');
  expect(headers['content-type']).toMatch(/application\/zip/);
  expect(headers['content-disposition']).toContain('mcphub-team-a.zip');
  expect((await downloadGit()).body.equals(body)).toBe(true);
  const zip = new AdmZip(body);
  const name = 'team-a';
  for (const [client, indexPath] of [
    ['claude', '.claude-plugin'],
    ['codex', '.agents/plugins'],
  ]) {
    const catalog = JSON.parse(zip.readAsText(indexPath + '/marketplace.json'));
    expect(catalog.name).toBe('mcphub-team-a');
    expect(catalog.plugins).toHaveLength(1);
    const [{ source }] = catalog.plugins;
    const dir = 'plugins/' + client + '/' + name;
    expect(client === 'claude' ? source : source.path).toBe('./' + dir);
    expect(zip.readFile(dir + '/skills/greet/assets/data.bin')).toEqual(Buffer.from([0, 255]));
    const server = JSON.parse(zip.readAsText(dir + '/.mcp.json')).mcpServers[name];
    expect(server.url).toBe('https://hub.example/hub/mcp/' + id);
    if (client === 'codex') expect(server.bearer_token_env_var).toBe('MCPHUB_TOKEN');
    else expect(server.headers.Authorization).toBe('Bearer ${MCPHUB_TOKEN}');
  }
  for (const entry of zip.getEntries()) {
    expect(entry.entryName + entry.getData().toString()).not.toMatch(
      /other-group-skill|secret-fixture-key|upstream-secret/,
    );
  }
});

it('rejects Git control files and disabled bearer authentication', async () => {
  publish('greet', id, ['.GiT/config']);
  await downloadGit().expect(422);
  (getSystemConfigDao as jest.Mock).mockReturnValue({
    get: async () => ({ ...config, routing: { enableBearerAuth: false } }),
  });
  await downloadGit().expect(503);
});

it.each([
  { dynamicRegistration: { enabled: true } },
  { enabled: true, dynamicRegistration: { enabled: true } },
])('discovers OAuth for Git and Claude HTTP with config %j', async (oauthServer) => {
  const previous = (await get().expect(200)).body.plugins[0];
  (getSystemConfigDao as jest.Mock).mockReturnValue({
    get: async () => ({ ...config, oauthServer }),
  });
  const expected = {
    mcpServers: { 'team-a': { type: 'http', url: 'https://hub.example/hub/mcp/' + id } },
  };
  const git = new AdmZip((await downloadGit().expect(200)).body);
  for (const client of ['codex', 'claude']) {
    expect(JSON.parse(git.readAsText('plugins/' + client + '/team-a/.mcp.json'))).toEqual(expected);
  }
  expect(git.readAsText('README.md')).toContain('OAuth');
  expect(git.readAsText('README.md')).not.toContain('MCPHUB_TOKEN');
  expect(
    JSON.parse(git.readAsText('.agents/plugins/marketplace.json')).plugins[0].policy.authentication,
  ).toBe('ON_INSTALL');
  await request(app).get(index).expect(401);
  const [plugin] = (await get().expect(200)).body.plugins;
  expect(plugin.version).not.toBe(previous.version);
  const url = new URL(plugin.source.url).pathname;
  await request(app).get(url).expect(401);
  const archive = new AdmZip((await get(url).responseType('blob').expect(200)).body);
  expect(JSON.parse(archive.readAsText('.mcp.json'))).toEqual(expected);
});

it.each([
  undefined,
  { enabled: true },
  { enabled: true, dynamicRegistration: {} },
  { enabled: true, dynamicRegistration: { enabled: false } },
  { enabled: true, dynamicRegistration: { enabled: true, requiresAuthentication: true } },
])('keeps token auth when public registration is unavailable: %j', async (oauthServer) => {
  (getSystemConfigDao as jest.Mock).mockReturnValue({
    get: async () => ({ ...config, oauthServer }),
  });
  const zip = new AdmZip((await downloadGit().expect(200)).body);
  expect(zip.readAsText('plugins/codex/team-a/.mcp.json')).toContain('MCPHUB_TOKEN');
  expect(zip.readAsText('plugins/claude/team-a/.mcp.json')).toContain('MCPHUB_TOKEN');
  const [plugin] = (await get().expect(200)).body.plugins;
  const url = new URL(plugin.source.url).pathname;
  const archive = new AdmZip((await get(url).responseType('blob').expect(200)).body);
  expect(archive.readAsText('.mcp.json')).toContain('MCPHUB_TOKEN');
});

it('preserves custom headers for both clients even with OAuth enabled', async () => {
  (getSystemConfigDao as jest.Mock).mockReturnValue({
    get: async () => ({
      ...config,
      oauthServer: { enabled: true, dynamicRegistration: { enabled: true } },
      routing: { bearerAuthHeaderName: 'X-Hub' },
    }),
  });
  const zip = new AdmZip((await downloadGit().expect(200)).body);
  const name = 'team-a';
  const server = JSON.parse(zip.readAsText('plugins/codex/' + name + '/.mcp.json')).mcpServers[
    name
  ];
  expect(
    JSON.parse(zip.readAsText('plugins/claude/team-a/.mcp.json')).mcpServers[name].headers,
  ).toEqual({ 'X-Hub': 'Bearer ${MCPHUB_TOKEN}' });
  expect(server.env_http_headers).toEqual({ 'X-Hub': 'MCPHUB_AUTH_HEADER' });
  expect(server.bearer_token_env_var).toBeUndefined();
});
