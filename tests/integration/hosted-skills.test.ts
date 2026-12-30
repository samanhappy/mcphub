jest.mock('openid-client', () => ({}));

import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { LegacyMcpClient } from '../../src/clients/legacyMcpClient.js';
import { setServerInfosForTest } from '../../src/services/mcpService.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { Agent, EnvHttpProxyAgent, ProxyAgent } from 'undici';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { closeModernMcpHandler, handleMcpPostRequest } from '../../src/services/sseService.js';
import {
  deleteHostedSkill,
  discoverHostedSkills,
  importHostedSkill,
  listHostedSkills,
  previewHostedSkillFile,
  publishHostedSkill,
  uploadSkillDirectory,
} from '../../src/controllers/hostedSkillController.js';
import { requireAdminMiddleware } from '../../src/utils/requireAdmin.js';
import {
  authenticatedRouteRateLimiter,
  mcpConnectionRateLimiter,
} from '../../src/utils/rateLimit.js';
import {
  getGroupDao,
  getServerDao,
  getSystemConfigDao,
  JsonFileDaoFactory,
  setDaoFactory,
} from '../../src/dao/DaoFactory.js';

import { updateSystemConfig } from '../../src/controllers/serverController.js';

const app = express();
let server: ReturnType<typeof app.listen>;
app.use(express.json());
app.post('/mcp/:group?', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
app.use('/api', authenticatedRouteRateLimiter, (req, _res, next) => {
  Object.assign(req, { user: { isAdmin: req.get('X-Test-Admin') === 'yes' } });
  next();
});
app.put('/api/system-config', updateSystemConfig);
app.get('/api/skills', requireAdminMiddleware, listHostedSkills);
app.get('/api/skills/discover', requireAdminMiddleware, discoverHostedSkills);
app.get('/api/skills/:id/file', requireAdminMiddleware, previewHostedSkillFile);
app.post('/api/skills', requireAdminMiddleware, uploadSkillDirectory, importHostedSkill);
app.put('/api/skills/:id', requireAdminMiddleware, publishHostedSkill);
app.delete('/api/skills/:id', requireAdminMiddleware, deleteHostedSkill);

const team = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const publicToken = 'public-key';
const memberToken = 'team-member-key';
const serverScopedToken = 'personal-server-key';

const rpc = (
  method: string,
  params: Record<string, unknown> = {},
  endpoint = '/mcp',
  token = publicToken,
  clientCapabilities: Record<string, unknown> = {},
) =>
  request(server)
    .post(endpoint)
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', 'application/json, text/event-stream')
    .set('MCP-Protocol-Version', '2026-07-28')
    .set('Mcp-Method', method)
    .set(method === 'resources/read' ? { 'Mcp-Name': String(params.uri) } : {})
    .send({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'skills-test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': clientCapabilities,
        },
      },
    });

const manifest = Buffer.from(
  '\uFEFF---\r\nname: team-guide\r\ndescription: Team workflow\r\nmetadata:\r\n  flag: yes\r\n---\r\n[Guide](references/guide.txt)\r\n',
);
const attachment = Buffer.from([0xff, 0x00, 0x80]);
const idForLegacySnapshot = '33333333-3333-4333-8333-333333333333';
const directoryUpload = (body: Array<[string, Buffer]>) =>
  Buffer.from(
    JSON.stringify({
      directory: 'team-guide',
      files: body.map(([path, bytes]) => ({ path, base64: bytes.toString('base64') })),
    }),
  );
const importDirectory = (files: Array<[string, Buffer]>) =>
  request(server)
    .post('/api/skills')
    .set('X-Test-Admin', 'yes')
    .attach('directory', directoryUpload(files), 'skill.json');

let directory: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;
beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-skills-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  fs.writeFileSync(
    process.env.MCPHUB_SETTING_PATH,
    JSON.stringify({
      mcpServers: {},
      resources: [
        {
          id: 'existing-resource',
          uri: 'skill://mcphub/existing',
          name: 'Existing resource',
          content: 'Existing resource content',
        },
      ],
      users: [{ username: 'member', password: 'unused' }],
      groups: [
        {
          id: team,
          name: 'team',
          owner: 'admin',
          visibility: 'group',
          sharedWithUsers: ['member'],
          servers: [],
        },
        { id: other, name: 'other', owner: 'admin', visibility: 'public', servers: [] },
      ],
      bearerKeys: [
        {
          id: 'public',
          name: 'public',
          token: publicToken,
          kind: 'system',
          enabled: true,
          accessType: 'all',
        },
        {
          id: 'member-all',
          name: 'member-all',
          token: 'member-all-key',
          kind: 'user',
          owner: 'member',
          enabled: true,
          accessType: 'all',
        },
        {
          id: 'member',
          name: 'member',
          token: memberToken,
          kind: 'user',
          owner: 'member',
          enabled: true,
          accessType: 'groups',
          allowedGroups: [team],
        },
        {
          id: 'server-scoped',
          name: 'server-scoped',
          token: serverScopedToken,
          kind: 'user',
          owner: 'member',
          enabled: true,
          accessType: 'servers',
          allowedServers: ['44444444-4444-4444-8444-444444444444'],
        },
      ],
      systemConfig: { routing: { enableBearerAuth: true }, oauthServer: { enabled: false } },
    }),
  );
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
});
afterAll(async () => {
  await closeModernMcpHandler();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(directory, { recursive: true, force: true });
  if (previousPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = previousPath;
});
beforeEach(() => {
  jest.spyOn(process, 'cwd').mockReturnValue(directory);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(path.join(directory, 'data'), { recursive: true, force: true });
  fs.rmSync(path.join(directory, 'settings.json.skills'), { recursive: true, force: true });
});

const catalogPath = () => path.join(directory, 'data', 'skills');
const skillPath = () => path.join(catalogPath(), 'team-guide');

it('replaces a published Skill snapshot without changing its identity or publication', async () => {
  const created = (await importDirectory([
    ['SKILL.md', manifest],
    ['references/guide.txt', attachment],
  ]).expect(201)).body.data;
  const published = (await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: true, groupIds: [team, other], visibility: 'public' })
    .expect(200)).body.data;
  const updatedManifest = Buffer.from('---\nname: team-guide\ndescription: Updated guide\n---\nNew content\n');
  const replaced = (await importDirectory([['SKILL.md', updatedManifest]]).expect(200)).body.data;
  expect(replaced).toMatchObject({
    id: published.id,
    owner: published.owner,
    enabled: true,
    global: true,
    groupIds: [team, other],
    visibility: 'public',
    description: 'Updated guide',
  });
  expect(replaced.version).not.toBe(created.version);
  expect(replaced.files).toHaveLength(1);
  expect(replaced.files[0].uri).toBe(created.files.find((file: { path: string }) => file.path === 'SKILL.md').uri);
  expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(updatedManifest);
  expect(fs.existsSync(path.join(skillPath(), 'references/guide.txt'))).toBe(false);
});

it('restores the previous snapshot if installing the replacement fails', async () => {
  const created = (await importDirectory([['SKILL.md', manifest]]).expect(201)).body.data;
  const rename = fs.renameSync.bind(fs);
  jest.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
    if (String(oldPath).includes('.import-') && String(newPath) === skillPath()) {
      throw new Error('replacement failed');
    }
    return rename(oldPath, newPath);
  });
  const updatedManifest = Buffer.from('---\nname: team-guide\ndescription: Updated\n---\nNew\n');
  await importDirectory([['SKILL.md', updatedManifest]]).expect(500);
  expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(manifest);
  const listed = (await request(server).get('/api/skills').set('X-Test-Admin', 'yes').expect(200)).body.data;
  expect(listed[0].id).toBe(created.id);
  expect(listed[0].version).toBe(created.version);
});

it('keeps the new snapshot live and a later delete final when the old backup cannot be removed', async () => {
  const created = (await importDirectory([['SKILL.md', manifest]]).expect(201)).body.data;
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: true, groupIds: [] })
    .expect(200);
  const backupPath = path.join(catalogPath(), '.backup-team-guide');
  const locked = (target: fs.PathLike) =>
    String(target) === backupPath || path.basename(String(target)).startsWith('.retired-');
  const rm = fs.rmSync.bind(fs);
  const rmSpy = jest.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    if (locked(target)) throw new Error('backup locked');
    return rm(target, options);
  });
  // Archiving the backup as a revision fails too, so it falls back to retiring it.
  const rename = fs.renameSync.bind(fs);
  const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
    if (String(oldPath) === backupPath && String(newPath).includes(`${path.sep}.revisions${path.sep}`)) {
      throw new Error('revision store unavailable');
    }
    return rename(oldPath, newPath);
  });
  const leftovers = () =>
    fs.readdirSync(catalogPath()).filter((entry) => entry !== 'team-guide');
  const list = async () =>
    (await request(server).get('/api/skills').set('X-Test-Admin', 'yes').expect(200)).body.data;
  const updatedManifest = Buffer.from('---\nname: team-guide\ndescription: Updated\n---\nNew\n');
  const replaced = (await importDirectory([['SKILL.md', updatedManifest]]).expect(200)).body.data;
  expect(replaced.id).toBe(created.id);
  // The committed backup leaves the recovery namespace even though it cannot be removed.
  expect(fs.existsSync(backupPath)).toBe(false);
  expect(leftovers().filter((entry) => entry !== '.revisions')).toEqual([
    expect.stringMatching(/^\.retired-/),
  ]);
  renameSpy.mockRestore();
  const listed = await list();
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({
    id: created.id,
    version: replaced.version,
    description: 'Updated',
  });
  expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(updatedManifest);

  await request(server).delete(`/api/skills/${created.id}`).set('X-Test-Admin', 'yes').expect(200);
  expect(await list()).toEqual([]);
  expect(await list()).toEqual([]);
  expect(fs.existsSync(skillPath())).toBe(false);
  expect((await rpc('skills/list')).body.result.skills).toEqual([]);

  rmSpy.mockRestore();
  expect(await list()).toEqual([]);
  expect(fs.readdirSync(catalogPath())).toEqual([]);
});

it('refuses to delete a Skill while its previous snapshot is still recoverable', async () => {
  const created = (await importDirectory([['SKILL.md', manifest]]).expect(201)).body.data;
  const backupPath = path.join(catalogPath(), '.backup-team-guide');
  const rename = fs.renameSync.bind(fs);
  const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
    if (
      String(oldPath) === backupPath &&
      (path.basename(String(newPath)).startsWith('.retired-') ||
        String(newPath).includes(`${path.sep}.revisions${path.sep}`))
    ) {
      throw new Error('backup locked');
    }
    return rename(oldPath, newPath);
  });
  const list = async () =>
    (await request(server).get('/api/skills').set('X-Test-Admin', 'yes').expect(200)).body.data;
  const updatedManifest = Buffer.from('---\nname: team-guide\ndescription: Updated\n---\nNew\n');
  const replaced = (await importDirectory([['SKILL.md', updatedManifest]]).expect(200)).body.data;
  expect(fs.existsSync(backupPath)).toBe(true);

  await request(server).delete(`/api/skills/${created.id}`).set('X-Test-Admin', 'yes').expect(500);
  const listed = await list();
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ id: created.id, version: replaced.version });
  expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(updatedManifest);

  renameSpy.mockRestore();
  await request(server).delete(`/api/skills/${created.id}`).set('X-Test-Admin', 'yes').expect(200);
  expect(await list()).toEqual([]);
  expect(await list()).toEqual([]);
  expect(fs.readdirSync(catalogPath())).toEqual([]);
});

it('only sweeps generated leftovers from the catalog root', async () => {
  const root = catalogPath();
  const archive = path.join(root, '.retired-team-guide');
  const deletedArchive = path.join(root, '.deleted-old-notes');
  const generated = [
    '.retired-0f8b8a52-3c1e-4d2a-9b7e-5a6c4d3e2f10',
    '.deleted-6e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b',
  ];
  for (const dir of [archive, deletedArchive, ...generated.map((entry) => path.join(root, entry))]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sentinel.txt'), 'keep');
  }

  await request(server).get('/api/skills').set('X-Test-Admin', 'yes').expect(200);

  expect(fs.readFileSync(path.join(archive, 'sentinel.txt'), 'utf8')).toBe('keep');
  expect(fs.readFileSync(path.join(deletedArchive, 'sentinel.txt'), 'utf8')).toBe('keep');
  expect(fs.readdirSync(root).sort()).toEqual(['.deleted-old-notes', '.retired-team-guide']);
});

it('keeps shared hub Skills outside a personal server allowlist', async () => {
  const created = (await importDirectory([['SKILL.md', manifest]]).expect(201)).body.data;
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: true, groupIds: [], visibility: 'public' })
    .expect(200);
  try {
    const { uri } = created.files[0];
    expect((await rpc('skills/list').expect(200)).body.result.skills).toHaveLength(1);
    expect((await rpc('resources/read', { uri })).body.result.contents).toHaveLength(1);

    const scoped = (method: string, params = {}) => rpc(method, params, '/mcp', serverScopedToken);
    const discovery = await scoped('server/discover').expect(200);
    expect(
      discovery.body.result.capabilities.extensions?.['io.modelcontextprotocol/skills'],
    ).toBeUndefined();
    await scoped('skills/list').expect(404);
    expect((await scoped('resources/read', { uri })).body.result.contents[0].text).toContain(
      'Resource not found',
    );
  } finally {
    await request(server).delete(`/api/skills/${created.id}`).set('X-Test-Admin', 'yes').expect(200);
  }
});

it('advertises the extension with directoryRead support', async () => {
  const discovery = await rpc('server/discover').expect(200);
  expect(discovery.body).toHaveProperty('result.capabilities');
  expect(discovery.body.result.capabilities.extensions).toHaveProperty(
    ['io.modelcontextprotocol/skills'],
    { directoryRead: true },
  );
  expect(discovery.body.result.capabilities).toHaveProperty('resources');
  const listing = await rpc('skills/list').expect(200);
  expect(listing.body.result).toMatchObject({ skills: [], ttlMs: 0, cacheScope: 'private' });
  const existing = await rpc('resources/read', { uri: 'skill://mcphub/existing' });
  expect(existing.body.result.contents[0].text).toBe('Existing resource content');
  const legacy = await request(server)
    .post('/mcp')
    .set('Authorization', `Bearer ${publicToken}`)
    .set('Accept', 'application/json, text/event-stream')
    .send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'legacy', version: '1' },
      },
    })
    .expect(200);
  const oldResult = legacy.body.result ?? JSON.parse(legacy.text.split('\ndata: ')[1]).result;
  expect(oldResult.capabilities.tools).toBeDefined();
  expect(oldResult.capabilities.extensions ?? {}).not.toHaveProperty([
    'io.modelcontextprotocol/skills',
  ]);
});

it('previews only cataloged files for administrators, including unpublished Skills', async () => {
  const created = (
    await importDirectory([
      ['SKILL.md', manifest],
      ['references/binary', attachment],
      ['references/large.txt', Buffer.alloc(512 * 1024 + 1, 'a')],
    ]).expect(201)
  ).body.data;
  const preview = (file: string, admin = true) =>
    request(server)
      .get(`/api/skills/${created.id}/file`)
      .set('X-Test-Admin', admin ? 'yes' : 'no')
      .query({ path: file });

  await preview('SKILL.md', false).expect(403);
  const result = await preview('SKILL.md').expect('Cache-Control', 'private, no-store').expect(200);
  expect(result.body.data).toEqual({ kind: 'text', text: manifest.toString('utf8') });
  await preview('references/binary').expect(200, { success: true, data: { kind: 'binary' } });
  await preview('references/large.txt').expect(200, { success: true, data: { kind: 'too-large' } });
  await preview('../settings.json').expect(400);
  await preview('references/missing.md').expect(404);
  fs.writeFileSync(path.join(skillPath(), 'SKILL.md'), Buffer.alloc(manifest.length, 'x'));
  await preview('SKILL.md').expect(404);
});

it('imports directories, restricts all reads by publication scope, and removes snapshots', async () => {
  await request(server).get('/api/skills').expect(403);
  await request(server)
    .post('/api/skills')
    .attach('directory', directoryUpload([['SKILL.md', manifest]]), 'skill.json')
    .expect(403);
  await importDirectory([
    ['SKILL.md', manifest],
    ['../outside.txt', Buffer.from('x')],
  ]).expect(400);
  await importDirectory([
    ['SKILL.md', manifest],
    ['references/guide.txt:stream', attachment],
  ]).expect(400);
  await importDirectory([
    ['SKILL.md', manifest],
    ['.MCPHUB.json', attachment],
  ]).expect(400);
  const fixtures: Array<[string, Buffer]> = [
    ['SKILL.md', manifest],
    ['references/guide.txt', attachment],
    ['references/remove.txt', Buffer.from('obsolete')],
  ];
  const created = (await importDirectory(fixtures).expect(201)).body.data;
  expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(manifest);
  expect(fs.readFileSync(path.join(skillPath(), 'references/guide.txt'))).toEqual(attachment);
  expect(created).toMatchObject({ enabled: true, global: false, groupIds: [] });
  const uri = created.files.find((file: { path: string }) => file.path === 'SKILL.md').uri;
  const fileUri = created.files.find(
    (file: { path: string }) => file.path === 'references/guide.txt',
  ).uri;
  const groupRoute = `/mcp/${team}`;
  const groupCall = (method: string, params?: Record<string, unknown>) =>
    rpc(method, params, groupRoute, memberToken);
  expect((await groupCall('skills/list')).body.result.skills).toEqual([]);
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: false, groupIds: [team] })
    .expect(200);
  // Publication to the group is the grant: the admin-owned Skill stays 'private',
  // yet every caller authorized for the group reads it (#1673).
  expect((await groupCall('skills/list')).body.result.skills).toHaveLength(1);

  const listed = (await groupCall('skills/list')).body.result.skills;
  expect(listed).toHaveLength(1);
  const got = (await groupCall('skills/get', { uri })).body.result;
  expect(got).toMatchObject({
    resultType: 'complete',
    skill: listed[0],
    ttlMs: 0,
    cacheScope: 'private',
  });
  expect(got.skill.frontmatter.metadata).toEqual({ flag: 'yes' });
  const guide = (await groupCall('resources/read', { uri: fileUri })).body.result.contents[0];
  const servedManifest = (await groupCall('resources/read', { uri })).body.result.contents[0];
  for (const [resource, bytes] of [
    [guide, attachment],
    [servedManifest, manifest],
  ] as const) {
    const metadata = got.skill.resources.find((file: { uri: string }) => file.uri === resource.uri);
    expect(metadata).toMatchObject({
      size: bytes.length,
      digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    });
  }
  expect(guide.blob).toBe(attachment.toString('base64'));
  expect(servedManifest.text).toBe(manifest.toString('utf8'));

  // The Skill is not global, so the shared endpoint and an unrelated group stay empty.
  for (const endpoint of ['/mcp', '/mcp/other']) {
    expect((await rpc('skills/list', {}, endpoint)).body.result.skills).toEqual([]);
    expect((await rpc('skills/get', { uri }, endpoint)).body.error.code).toBe(-32602);
    expect((await rpc('resources/read', { uri: fileUri }, endpoint)).body.error.code).toBe(-32602);
  }
  // A system key with access to the group consumes its publications.
  expect((await rpc('skills/list', {}, '/mcp/team')).body.result.skills).toHaveLength(1);
  expect((await rpc('skills/get', { uri }, '/mcp/team')).body.result.skill.uri).toBe(uri);
  await rpc('skills/list', {}, '/mcp/other', memberToken).expect(401);
  expect((await rpc('skills/list', {}, '/mcp/team', memberToken)).body.result.skills).toHaveLength(
    1,
  );

  await request(server)
    .put(`/api/skills/${created.id}/content`)
    .set('X-Test-Admin', 'yes')
    .attach('directory', directoryUpload([['SKILL.md', manifest]]), 'skill.json')
    .expect(404);
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: false, global: true, groupIds: [team] })
    .expect(200);
  expect((await groupCall('resources/read', { uri: fileUri })).body.error.code).toBe(-32602);
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: true, groupIds: [] })
    .expect(200);
  expect((await rpc('skills/list')).body.result.skills).toHaveLength(1);
  await request(server).delete(`/api/skills/${created.id}`).set('X-Test-Admin', 'yes').expect(200);
  expect((await rpc('skills/get', { uri })).body.error.code).toBe(-32602);
  expect((await rpc('resources/read', { uri: fileUri })).body.error.code).toBe(-32602);
  const management = await request(server)
    .get('/api/skills')
    .set('X-Test-Admin', 'yes')
    .expect(200);
  expect(management.body.data).toEqual([]);
  expect(fs.existsSync(skillPath())).toBe(false);
});

it.each(['100644', '120000'])(
  'validates GitHub tree entries with mode %s before publishing',
  async (mode) => {
    const url = 'https://github.com/test/repo/tree/main/team-guide';
    const commit = 'a'.repeat(40);
    const root = 'b'.repeat(40);
    const tree = 'c'.repeat(40);
    const gitBlob = (path: string, bytes: Buffer, mode: string) => ({
      path,
      mode,
      type: 'blob',
      size: bytes.length,
      sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
    });
    const fakeFetch = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/commits/main'))
        return Response.json({ sha: commit, commit: { tree: { sha: root } } });
      if (url.endsWith(`/git/trees/${root}`))
        return Response.json({ tree: [{ type: 'tree', path: 'team-guide', sha: tree }] });
      if (url.endsWith(`/git/trees/${tree}?recursive=1`)) {
        return Response.json({
          tree: [
            gitBlob('SKILL.md', manifest, '100644'),
            gitBlob('references/guide.txt', attachment, mode),
          ],
        });
      }
      if (url === `https://raw.githubusercontent.com/test/repo/${commit}/team-guide/SKILL.md`)
        return new Response(new Uint8Array(manifest));
      if (
        url ===
        `https://raw.githubusercontent.com/test/repo/${commit}/team-guide/references/guide.txt`
      )
        return new Response(new Uint8Array(attachment));
      throw new Error('Unexpected GitHub request');
    });
    const response = await request(server)
      .post('/api/skills')
      .set('X-Test-Admin', 'yes')
      .send({ url })
      .expect(mode === '100644' ? 201 : 400);
    if (mode === '100644') {
      expect(response.body.data.source).toEqual({
        type: 'github',
        url,
        commit,
        baseVersion: response.body.data.version,
      });
      expect(response.body.data.files.map((file: { path: string }) => file.path).sort()).toEqual([
        'SKILL.md',
        'references/guide.txt',
      ]);
    } else {
      expect(fakeFetch).toHaveBeenCalledTimes(3);
    }
  },
);

const itWithFileSymlinks = process.platform === 'win32' ? it.skip : it;

it('records the new commit when the same GitHub source is imported again', async () => {
  const url = 'https://github.com/test/repo/tree/main/team-guide';
  const updatedManifest = Buffer.from('---\nname: team-guide\ndescription: Updated guide\n---\nB\n');
  const revisions = {
    ['a'.repeat(40)]: { root: 'b'.repeat(40), tree: 'c'.repeat(40), bytes: manifest },
    ['d'.repeat(40)]: { root: 'e'.repeat(40), tree: 'f'.repeat(40), bytes: updatedManifest },
    ['1'.repeat(40)]: { root: '2'.repeat(40), tree: '3'.repeat(40), bytes: updatedManifest },
  };
  let head = 'a'.repeat(40);
  jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const requested = String(input);
    const { root, tree, bytes } = revisions[head];
    if (requested.endsWith('/commits/main'))
      return Response.json({ sha: head, commit: { tree: { sha: root } } });
    if (requested.endsWith(`/git/trees/${root}`))
      return Response.json({ tree: [{ type: 'tree', path: 'team-guide', sha: tree }] });
    if (requested.endsWith(`/git/trees/${tree}?recursive=1`)) {
      return Response.json({
        tree: [
          {
            path: 'SKILL.md',
            mode: '100644',
            type: 'blob',
            size: bytes.length,
            sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
          },
        ],
      });
    }
    if (requested === `https://raw.githubusercontent.com/test/repo/${head}/team-guide/SKILL.md`)
      return new Response(new Uint8Array(bytes));
    throw new Error('Unexpected GitHub request: ' + requested);
  });
  const importUrl = () =>
    request(server).post('/api/skills').set('X-Test-Admin', 'yes').send({ url });

  const created = (await importUrl().expect(201)).body.data;
  expect(created.source).toEqual({
    type: 'github',
    url,
    commit: 'a'.repeat(40),
    baseVersion: created.version,
  });
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: true, groupIds: [team], visibility: 'public' })
    .expect(200);

  head = 'd'.repeat(40);
  const refreshed = (await importUrl().expect(200)).body.data;
  const expected = {
    id: created.id,
    source: { type: 'github', url, commit: 'd'.repeat(40), baseVersion: refreshed.version },
    description: 'Updated guide',
    enabled: true,
    global: true,
    groupIds: [team],
    visibility: 'public',
  };
  expect(refreshed).toMatchObject(expected);
  expect(refreshed.version).not.toBe(created.version);
  const listed = (await request(server).get('/api/skills').set('X-Test-Admin', 'yes').expect(200))
    .body.data;
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ ...expected, version: refreshed.version });

  // A new commit with identical content records the commit but creates no revision.
  head = '1'.repeat(40);
  const unchanged = (await importUrl().expect(200)).body.data;
  expected.source = { ...expected.source, commit: '1'.repeat(40) };
  expect(unchanged).toMatchObject({ ...expected, version: refreshed.version });
  expect(fs.readdirSync(path.join(directory, 'data', 'skills', '.revisions', created.id))).toEqual([
    '1',
  ]);

  // A local upload over a remote Skill keeps the remote source and its baseline.
  const uploaded = (
    await importDirectory([['SKILL.md', Buffer.from('---\nname: team-guide\ndescription: Local\n---\n')]])
      .expect(200)
  ).body.data;
  expect(uploaded.source).toEqual(expected.source);
  expect(uploaded.version).not.toBe(uploaded.source.baseVersion);
});

itWithFileSymlinks('ignores linked Skill directories and linked resource parents', async () => {
  const created = (
    await importDirectory([
      ['SKILL.md', manifest],
      ['references/guide.txt', attachment],
    ]).expect(201)
  ).body.data;
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: true, groupIds: [] })
    .expect(200);

  const resourceDir = path.join(skillPath(), 'references');
  const resourceTarget = path.join(directory, 'linked-references');
  fs.renameSync(resourceDir, resourceTarget);
  fs.symlinkSync(resourceTarget, resourceDir, 'dir');
  const skillUri = created.files.find((file: { path: string }) => file.path === 'SKILL.md').uri;
  const rootDirUri = skillUri.slice(0, -'/SKILL.md'.length);
  const refDirUri = `${rootDirUri}/references`;
  const resourceUri = created.files.find(
    (file: { path: string }) => file.path === 'references/guide.txt',
  ).uri;
  expect((await rpc('resources/read', { uri: resourceUri })).body.error.code).toBe(-32602);
  expect((await rpc('resources/directory/read', { uri: refDirUri })).body.error.code).toBe(-32602);
  const parentListing = (await rpc('resources/directory/read', { uri: rootDirUri }).expect(200))
    .body.result.resources;
  expect(parentListing.map((entry: { uri: string }) => entry.uri)).toEqual([skillUri]);
  fs.unlinkSync(resourceDir);
  fs.renameSync(resourceTarget, resourceDir);

  const fixture = path.join(directory, 'linked-skill');
  fs.renameSync(skillPath(), fixture);
  fs.symlinkSync(fixture, skillPath(), 'dir');
  try {
    const result = (await rpc('skills/list').expect(200)).body.result;
    expect(result.skills.map(({ uri }: { uri: string }) => uri)).not.toContain(
      created.files[0].uri,
    );
    expect((await rpc('skills/get', { uri: created.files[0].uri })).body.error.code).toBe(-32602);
    await request(server)
      .delete(`/api/skills/${created.id}`)
      .set('X-Test-Admin', 'yes')
      .expect(404);
    expect(fs.existsSync(fixture)).toBe(true);
  } finally {
    fs.unlinkSync(skillPath());
    fs.rmSync(fixture, { recursive: true });
  }
});

it('publishes only the nested Skill subtree in its manifest', async () => {
  const nested = Buffer.from('---\nname: nested\ndescription: Nested workflow\n---\n');
  const created = (
    await importDirectory([
      ['SKILL.md', manifest],
      ['nested/SKILL.md', nested],
      ['nested/guide.txt', attachment],
    ]).expect(201)
  ).body.data;
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: true, groupIds: [] })
    .expect(200);

  const { uri } = created.files.find((file: { path: string }) => file.path === 'nested/SKILL.md');
  const listing = (await rpc('skills/list').expect(200)).body.result.skills;
  const entry = (await rpc('skills/get', { uri }).expect(200)).body.result.skill;
  expect(listing).toContainEqual(entry);
  expect(entry.resources.map((file: { uri: string }) => file.uri)).toEqual([
    uri,
    uri.replace('SKILL.md', 'guide.txt'),
  ]);
});

it('lists Skill directories with resources/directory/read and enforces scope and URI rules', async () => {
  const created = (
    await importDirectory([
      ['SKILL.md', manifest],
      ['references/guide.txt', Buffer.from('guide')],
      ['references/sub/deep.md', Buffer.from('# Deep')],
    ]).expect(201)
  ).body.data;
  const skillUri: string = created.files.find(
    (file: { path: string }) => file.path === 'SKILL.md',
  ).uri;
  const rootDirUri = skillUri.slice(0, -'/SKILL.md'.length);
  const refDirUri = `${rootDirUri}/references`;
  const groupCall = (method: string, params?: Record<string, unknown>) =>
    rpc(method, params, `/mcp/${team}`, memberToken);

  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: false, groupIds: [team] })
    .expect(200);
  // Publication to the group grants directory reads; the Skill's own visibility
  // no longer gates a caller authorized for the group (#1673).
  expect(
    (await groupCall('resources/directory/read', { uri: rootDirUri }).expect(200)).body.result
      .resultType,
  ).toBe('complete');

  const rootDir = (await groupCall('resources/directory/read', { uri: rootDirUri }).expect(200))
    .body.result;
  expect(rootDir).toMatchObject({
    resultType: 'complete',
    resources: [
      { uri: skillUri, name: 'SKILL.md', mimeType: 'text/markdown' },
      { uri: refDirUri, name: 'references', mimeType: 'inode/directory' },
    ],
    ttlMs: 0,
    cacheScope: 'private',
  });

  const refDir = (await groupCall('resources/directory/read', { uri: refDirUri }).expect(200)).body
    .result;
  expect(refDir).toMatchObject({
    resultType: 'complete',
    resources: [
      { uri: `${refDirUri}/guide.txt`, name: 'guide.txt', mimeType: 'text/plain' },
      { uri: `${refDirUri}/sub`, name: 'sub', mimeType: 'inode/directory' },
    ],
    ttlMs: 0,
    cacheScope: 'private',
  });

  // Reject trailing slash, file URI, unknown directory, and unauthorized scope with -32602
  expect(
    (await groupCall('resources/directory/read', { uri: `${rootDirUri}/` })).body.error.code,
  ).toBe(-32602);
  expect((await groupCall('resources/directory/read', { uri: skillUri })).body.error.code).toBe(
    -32602,
  );
  expect(
    (await groupCall('resources/directory/read', { uri: `${rootDirUri}/missing` })).body.error.code,
  ).toBe(-32602);
  expect((await rpc('resources/directory/read', { uri: rootDirUri })).body.error.code).toBe(-32602);
});

it('paginates resources/directory/read and rejects cursors from other directories', async () => {
  const files: Array<[string, Buffer]> = [
    ['SKILL.md', manifest],
    ['other/note.txt', Buffer.from('note')],
  ];
  for (let i = 1; i <= 25; i++) {
    const padded = String(i).padStart(2, '0');
    files.push([`items/item-${padded}.txt`, Buffer.from(`item ${padded}`)]);
  }
  const created = (await importDirectory(files).expect(201)).body.data;
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: true, groupIds: [] })
    .expect(200);

  const skillUri: string = created.files.find(
    (file: { path: string }) => file.path === 'SKILL.md',
  ).uri;
  const rootDirUri = skillUri.slice(0, -'/SKILL.md'.length);
  const itemsDirUri = `${rootDirUri}/items`;
  const otherFileUri = `${rootDirUri}/other/note.txt`;

  const page1 = (await rpc('resources/directory/read', { uri: itemsDirUri }).expect(200)).body
    .result;
  expect(page1.resources).toHaveLength(20);
  expect(page1.nextCursor).toBe(page1.resources[19].uri);

  const page2 = (
    await rpc('resources/directory/read', { uri: itemsDirUri, cursor: page1.nextCursor }).expect(
      200,
    )
  ).body.result;
  expect(page2.resources).toHaveLength(5);
  expect(page2.nextCursor).toBeUndefined();
  expect([...page1.resources, ...page2.resources].map((r: { name: string }) => r.name)).toEqual(
    Array.from({ length: 25 }, (_, i) => `item-${String(i + 1).padStart(2, '0')}.txt`),
  );

  // Reject cursor from another directory or arbitrary invalid cursor string with -32602
  expect(
    (await rpc('resources/directory/read', { uri: itemsDirUri, cursor: otherFileUri })).body.error
      .code,
  ).toBe(-32602);
  expect(
    (await rpc('resources/directory/read', { uri: itemsDirUri, cursor: 'not-a-valid-cursor' })).body
      .error.code,
  ).toBe(-32602);
});

it('restores the previous Skill when a replacement is interrupted', async () => {
  const created = (await importDirectory([['SKILL.md', manifest]]).expect(201)).body.data;
  fs.renameSync(skillPath(), path.join(catalogPath(), '.backup-team-guide'));

  const management = await request(server)
    .get('/api/skills')
    .set('X-Test-Admin', 'yes')
    .expect(200);
  expect(management.body.data).toEqual([created]);
  expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(manifest);
});

it('migrates preview snapshots and retains conflicting copies outside the catalog', async () => {
  const legacyPath = path.join(directory, 'settings.json.skills');
  fs.mkdirSync(legacyPath);
  fs.mkdirSync(catalogPath(), { recursive: true });
  const secondId = '44444444-4444-4444-8444-444444444444';
  for (const [root, id] of [
    [catalogPath(), idForLegacySnapshot],
    [legacyPath, secondId],
  ]) {
    fs.writeFileSync(
      path.join(root, `${id}.json`),
      JSON.stringify({
        skill: {
          id,
          name: 'team-guide',
          source: { type: 'directory', name: 'team-guide' },
          files: [{ path: 'SKILL.md' }],
          enabled: true,
          global: true,
          groupIds: [],
        },
        contents: [manifest.toString('base64')],
      }),
    );
  }

  const uri = `skill://mcphub/${idForLegacySnapshot}/team-guide/SKILL.md`;
  const result = (await rpc('resources/read', { uri }).expect(200)).body.result;
  expect(result.contents[0].text).toBe(manifest.toString('utf8'));
  expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(manifest);
  expect(fs.existsSync(path.join(catalogPath(), `${idForLegacySnapshot}.json`))).toBe(false);
  expect(fs.readdirSync(legacyPath)).toEqual([
    expect.stringMatching(/^44444444.*\.json\..*\.conflict$/),
  ]);
  await request(server)
    .delete(`/api/skills/${idForLegacySnapshot}`)
    .set('X-Test-Admin', 'yes')
    .expect(200);
  expect((await rpc('skills/list').expect(200)).body.result.skills).toEqual([]);
});

it.each([
  ['server', EnvHttpProxyAgent],
  ['direct', Agent],
  ['http://127.0.0.1:8080', ProxyAgent],
] as const)(
  'imports a pinned skills.sh entry with configured proxy %s',
  async (skillImportProxy, expectedDispatcher) => {
    await request(server)
      .put('/api/system-config')
      .set('X-Test-Admin', 'yes')
      .send({ install: { skillImportProxy } })
      .expect(200);
    expect((await getSystemConfigDao().getSection('install'))?.skillImportProxy).toBe(
      skillImportProxy,
    );
    jest.replaceProperty(process, 'env', { ...process.env, https_proxy: 'http://127.0.0.1:3128' });
    const commit = 'a'.repeat(40);
    const root = 'b'.repeat(40);
    const tree = 'c'.repeat(40);
    const sha = createHash('sha1')
      .update(`blob ${manifest.length}\0`)
      .update(manifest)
      .digest('hex');
    const blob = { path: 'SKILL.md', type: 'blob', mode: '100644', size: manifest.length, sha };
    const fakeFetch = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://api.github.com/repos/test/repo/commits/HEAD')
        return Response.json({ sha: commit, commit: { tree: { sha: root } } });
      if (url.endsWith(`/git/trees/${root}?recursive=1`))
        return Response.json({ tree: [{ ...blob, path: 'plugins/team-guide/SKILL.md' }] });
      if (
        url === `https://raw.githubusercontent.com/test/repo/${commit}/plugins/team-guide/SKILL.md`
      )
        return new Response(new Uint8Array(manifest));
      throw new Error('Unexpected source request: ' + url);
    });
    const url = 'https://www.skills.sh/test/repo/team-guide';
    const response = await request(server)
      .post('/api/skills')
      .set('X-Test-Admin', 'yes')
      .send({ url })
      .expect(201);
    expect(response.body.data).toMatchObject({
      name: 'team-guide',
      enabled: true,
      source: { type: 'skills-sh', url: 'https://skills.sh/test/repo/team-guide', commit },
    });
    expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(manifest);
    expect(fakeFetch).toHaveBeenCalledTimes(3);
    const dispatcher = expect.any(expectedDispatcher);
    for (const [, options] of fakeFetch.mock.calls) {
      expect(options).toEqual(expect.objectContaining({ dispatcher, redirect: 'error' }));
    }
  },
);

it('restricts proxy settings to admins and rejects invalid proxy URLs', async () => {
  const endpoint = '/api/system-config';
  await request(server)
    .put(endpoint)
    .send({ install: { skillImportProxy: 'direct' } })
    .expect(403);
  const previous = (await getSystemConfigDao().getSection('install'))?.skillImportProxy;
  await request(server)
    .put(endpoint)
    .set('X-Test-Admin', 'yes')
    .send({ install: { skillImportProxy: 'file:///tmp/proxy' } })
    .expect(400);
  expect((await getSystemConfigDao().getSection('install'))?.skillImportProxy).toBe(previous);
});

it('rejects non-GitHub skills.sh links before making network requests', async () => {
  const fakeFetch = jest.spyOn(global, 'fetch');
  await request(server)
    .post('/api/skills')
    .set('X-Test-Admin', 'yes')
    .send({ url: 'https://skills.sh/example.com/team-guide' })
    .expect(400);
  expect(fakeFetch).not.toHaveBeenCalled();
});

it.each([
  ['/api/skills/discover', 'https://skills.sh/api/skills/all-time/0'],
  ['/api/skills/discover?q=team%20guide', 'https://skills.sh/api/search?q=team+guide&limit=20'],
])('loads public catalog entries from %s for admins', async (endpoint, upstream) => {
  const fakeFetch = jest.spyOn(global, 'fetch').mockResolvedValue(
    Response.json({
      skills: [
        { source: 'test/repo', skillId: 'team-guide', name: 'Team Guide', installs: 37 },
        { source: 'example.com', skillId: 'other', name: 'Non-GitHub entry' },
      ],
    }),
  );
  await request(server).get(endpoint).expect(403);
  expect(fakeFetch).not.toHaveBeenCalled();
  const result = await request(server).get(endpoint).set('X-Test-Admin', 'yes').expect(200);
  expect(result.body.data).toEqual([
    {
      source: 'test/repo',
      name: 'Team Guide',
      installs: 37,
      url: 'https://skills.sh/test/repo/team-guide',
    },
  ]);
  expect(fakeFetch).toHaveBeenCalledWith(upstream, expect.any(Object));
});

it('requires an explicit GitHub directory when more than one Skill directory matches', async () => {
  const commit = 'a'.repeat(40);
  const root = 'b'.repeat(40);
  const fakeFetch = jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(Response.json({ sha: commit, commit: { tree: { sha: root } } }))
    .mockResolvedValueOnce(
      Response.json({
        tree: [
          { type: 'blob', path: 'team-guide/SKILL.md' },
          { type: 'blob', path: 'plugins/team-guide/SKILL.md' },
        ],
      }),
    );
  const result = await request(server)
    .post('/api/skills')
    .set('X-Test-Admin', 'yes')
    .send({ url: 'https://skills.sh/test/repo/team-guide' })
    .expect(400);
  expect(result.body.message).toContain('Multiple Skill directories match');
  expect(fakeFetch).toHaveBeenCalledTimes(2);
  expect(fs.existsSync(skillPath())).toBe(false);
});

it('returns a gateway error when the skills.sh search service is unavailable', async () => {
  jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
  await request(server).get('/api/skills/discover?q=team').set('X-Test-Admin', 'yes').expect(502);
});

it('proxies live manifests and unlisted skill files on the authorized server and group routes', async () => {
  const extension = 'io.modelcontextprotocol/skills';
  const root = 'skill://remote/team-guide';
  const uri = root + '/SKILL.md';
  const file = root + '/guide.bin';
  const resource = (uri: string, bytes: Buffer) => ({
    uri,
    size: bytes.length,
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  });
  const skill = {
    uri,
    frontmatter: { name: 'team-guide', description: 'Team workflow' },
    resources: [resource(uri, manifest), resource(file, attachment)],
  };
  const cache = { ttlMs: 0, cacheScope: 'private' as const };
  const ordinary = { uri: 'docs://remote/guide', name: 'guide' };
  let invalidCatalog = false;
  let changed = false;
  const reads: string[] = [];
  const handler = createMcpHandler(async () => {
    const upstream = new Server(
      { name: 'remote', version: '1' },
      {
        capabilities: {
          tools: {},
          resources: {},
          extensions: { [extension]: { directoryRead: true } },
        },
      },
    );
    upstream.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'ping', inputSchema: { type: 'object' as const } }],
      ...cache,
    }));
    upstream.setRequestHandler('skills/list', { params: z.object({}).optional() }, async () => ({
      skills: invalidCatalog ? [{}] : [skill],
      ...cache,
    }));
    upstream.setRequestHandler(
      'skills/get',
      { params: z.object({ uri: z.string() }) },
      async () => ({ skill, ...cache }),
    );
    upstream.setRequestHandler(
      'resources/directory/read',
      { params: z.object({ uri: z.string() }) },
      async () => ({ resources: [{ name: 'guide.bin', uri: file }], ...cache }),
    );
    upstream.setRequestHandler('resources/list', async () => ({ resources: [ordinary], ...cache }));
    upstream.setRequestHandler('resources/read', async ({ params: { uri: target } }) => {
      reads.push(target);
      return {
        contents: [
          target === uri
            ? { uri, text: changed ? 'changed' : manifest.toString() }
            : { uri: target, blob: attachment.toString('base64') },
        ],
        ...cache,
      };
    });
    return upstream;
  });
  const client = new LegacyMcpClient(
    { name: 'proxy', version: '1' },
    { versionNegotiation: { mode: 'auto' } },
  );
  const url = 'https://remote.example.org/mcp';
  const config = await getServerDao().create({
    name: 'remote',
    owner: 'admin',
    visibility: 'public',
    enabled: true,
    type: 'streamable-http',
    url,
  });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        fetch: async (url, init) => handler.fetch(new Request(url, init)),
      }),
    );
    setServerInfosForTest([
      {
        name: 'remote',
        config,
        client,
        status: 'connected',
        enabled: true,
        visibility: 'public',
        tools: [],
        resources: [ordinary],
        prompts: [],
      },
    ]);
    const call = (method: string, params = {}, token = publicToken, route = '/mcp/remote') =>
      rpc(method, params, route, token, { extensions: { [extension]: {} } });
    const result = async (method: string, params = {}) =>
      (await call(method, params).expect(200)).body.result;
    expect((await result('skills/list')).skills).toEqual([skill]);
    expect((await result('skills/get', { uri })).skill).toEqual(skill);
    expect((await result('resources/read', { uri })).contents[0].text).toBe(manifest.toString());
    expect((await result('resources/read', { uri: file })).contents[0].blob).toBe(
      attachment.toString('base64'),
    );
    expect((await result('resources/directory/read', { uri: root })).resources[0].uri).toBe(file);
    expect(await getGroupDao().update(team, { servers: ['remote'] })).toMatchObject({
      servers: ['remote'],
    });
    expect((await call('skills/list', {}, publicToken, '/mcp/team')).body.result.skills).toEqual([
      skill,
    ]);
    expect((await rpc('skills/list', {}, '/mcp/remote')).body.result.skills).toEqual([]);
    for (const method of [
      'skills/list',
      'skills/get',
      'resources/read',
      'resources/directory/read',
    ]) {
      const denied = await call(method, method === 'skills/list' ? {} : { uri }, memberToken);
      expect(denied.body.result).toBeUndefined();
    }
    await call('resources/read', { uri: root + '/other.bin' });
    expect(reads).toEqual([uri, file]);
    await getServerDao().update('remote', { resources: { [file]: { enabled: false } } });
    expect((await result('skills/list')).skills).toEqual([]);
    expect((await call('resources/read', { uri: file })).body.error).toBeDefined();
    expect(reads).toEqual([uri, file]);
    await getServerDao().update('remote', { resources: {} });
    changed = true;
    expect((await call('resources/read', { uri })).body.error).toBeDefined();
    skill.frontmatter.description = 'Updated';
    expect((await result('skills/list')).skills[0].frontmatter.description).toBe('Updated');
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      MCPHUB_REPLICA_MODE: 'true',
    });
    try {
      const member = (method: string, params = {}) => call(method, params, 'member-all-key');
      expect((await member('skills/list')).body.result.skills).toHaveLength(1);
      await getServerDao().update('remote', { visibility: 'private' });
      expect((await member('skills/list')).body.result).toBeUndefined();
      expect((await member('skills/get', { uri })).body.result).toBeUndefined();
      expect((await member('resources/directory/read', { uri: root })).body.result).toBeUndefined();
      await member('resources/read', { uri });
      expect(reads).toHaveLength(3);
    } finally {
      env.restore();
      await getServerDao().update('remote', { visibility: 'public' });
    }
    invalidCatalog = true;
    expect((await result('resources/read', { uri: ordinary.uri })).contents[0].uri).toBe(
      ordinary.uri,
    );
    expect(
      (await result('resources/read', { uri: 'skill://mcphub/existing' })).contents[0].text,
    ).toBe('Existing resource content');
    await call('resources/read', { uri: file });
    expect(reads).toEqual([uri, file, uri, ordinary.uri]);
    invalidCatalog = false;
    const caps = client.getServerCapabilities()!;
    const mock = jest.spyOn(client, 'getServerCapabilities');
    mock.mockReturnValue({ ...caps, extensions: { [extension]: {} } });
    expect((await result('server/discover')).capabilities.extensions[extension].directoryRead).toBe(
      false,
    );
    await call('resources/directory/read', { uri: root }).expect(404);
    mock.mockReturnValue({ ...caps, extensions: {} });
    expect((await result('server/discover')).capabilities.extensions?.[extension]).toBeUndefined();
    expect((await result('tools/list')).tools).toHaveLength(1);
    mock.mockRestore();
    await getServerDao().update('remote', { proxySkills: false });
    await call('skills/list').expect(404);
    expect(reads).toEqual([uri, file, uri, ordinary.uri]);
  } finally {
    await getGroupDao().update(team, { servers: [] });
    setServerInfosForTest([]);
    await client.close();
    await handler.close();
    await getServerDao().delete('remote');
  }
});
