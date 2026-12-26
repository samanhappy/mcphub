jest.mock('openid-client', () => ({}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { closeModernMcpHandler, handleMcpPostRequest } from '../../src/services/sseService.js';
import {
  deleteHostedSkill,
  getHostedSkillRevision,
  importHostedSkill,
  listHostedSkillRevisions,
  listHostedSkills,
  previewHostedSkillRevisionFile,
  publishHostedSkill,
  restoreHostedSkillRevision,
  uploadSkillDirectory,
} from '../../src/controllers/hostedSkillController.js';
import { MAX_SKILL_REVISIONS } from '../../src/services/hostedSkillCatalog.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { UserContextService } from '../../src/services/userContextService.js';

const users: Record<string, { username: string; password: string; isAdmin: boolean }> = {
  admin: { username: 'admin', password: 'unused', isAdmin: true },
  alice: { username: 'alice', password: 'unused', isAdmin: false },
  bob: { username: 'bob', password: 'unused', isAdmin: false },
};
const systemToken = 'system-all-key';
const syncKey = { id: 'sync-key-id', name: 'sync@laptop', token: 'never-store-this-token' };

const app = express();
let server: ReturnType<typeof app.listen>;
app.use(express.json());
app.post('/mcp/:group?', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
app.use('/api', (req, _res, next) => {
  const user = users[req.get('X-Test-User') || 'admin'];
  Object.assign(req, { user });
  // Simulates the auth middleware for a bearer-key request.
  if (req.get('X-Test-Bearer') === 'yes')
    Object.assign(req, { authVia: 'bearer', bearerKey: syncKey });
  UserContextService.getInstance().runWithContext(() => next(), user);
});
app.get('/api/skills', listHostedSkills);
app.post('/api/skills', uploadSkillDirectory, importHostedSkill);
app.put('/api/skills/:id', publishHostedSkill);
app.delete('/api/skills/:id', deleteHostedSkill);
app.get('/api/skills/:id/revisions', listHostedSkillRevisions);
app.get('/api/skills/:id/revisions/:revision', getHostedSkillRevision);
app.get('/api/skills/:id/revisions/:revision/file', previewHostedSkillRevisionFile);
app.post('/api/skills/:id/revisions/:revision/restore', restoreHostedSkillRevision);

const manifest = (description: string) =>
  Buffer.from(`---\nname: team-guide\ndescription: ${description}\n---\nBody: ${description}\n`);
const attachment = Buffer.from([0xff, 0x00, 0x80, 0x01]);
const upload = (
  files: Array<[string, Buffer]>,
  {
    user = 'admin',
    bearer = false,
    expectedVersion,
  }: { user?: string; bearer?: boolean; expectedVersion?: string } = {},
) => {
  const req = request(server)
    .post('/api/skills')
    .set('X-Test-User', user)
    .set(bearer ? { 'X-Test-Bearer': 'yes' } : {});
  if (expectedVersion !== undefined) req.field('expectedVersion', expectedVersion);
  return req.attach(
    'directory',
    Buffer.from(
      JSON.stringify({
        directory: 'team-guide',
        files: files.map(([p, bytes]) => ({ path: p, base64: bytes.toString('base64') })),
      }),
    ),
    'skill.json',
  );
};
const revisions = async (id: string, user = 'admin') =>
  (await request(server).get(`/api/skills/${id}/revisions`).set('X-Test-User', user).expect(200))
    .body.data;
const restore = (
  id: string,
  revision: number | string,
  body: Record<string, unknown> = {},
  user = 'admin',
) =>
  request(server)
    .post(`/api/skills/${id}/revisions/${revision}/restore`)
    .set('X-Test-User', user)
    .send(body);
const rpc = (method: string, params: Record<string, unknown> = {}) =>
  request(server)
    .post('/mcp')
    .set('Authorization', `Bearer ${systemToken}`)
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
          'io.modelcontextprotocol/clientInfo': { name: 'revisions-test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });

let directory: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;
const catalogPath = () => path.join(directory, 'data', 'skills');
const skillPath = () => path.join(catalogPath(), 'team-guide');
const historyPath = (id: string) => path.join(catalogPath(), '.revisions', id);

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-skill-revisions-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  fs.writeFileSync(
    process.env.MCPHUB_SETTING_PATH,
    JSON.stringify({
      mcpServers: {},
      users: Object.values(users),
      groups: [],
      bearerKeys: [
        {
          id: 'system',
          name: 'system',
          token: systemToken,
          kind: 'system',
          enabled: true,
          accessType: 'all',
        },
      ],
      systemConfig: {
        routing: { enableBearerAuth: true },
        oauthServer: { enabled: false },
        install: { allowUserSkillImport: true },
      },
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
});

it('keeps the replaced snapshot as a revision and records who made each one', async () => {
  const v1 = (
    await upload([
      ['SKILL.md', manifest('v1')],
      ['notes.bin', attachment],
    ]).expect(201)
  ).body.data;
  const v2 = (await upload([['SKILL.md', manifest('v2')]], { bearer: true }).expect(200)).body.data;
  expect(v2.id).toBe(v1.id);

  const history = await revisions(v1.id);
  expect(history).toEqual([
    expect.objectContaining({
      revision: 2,
      version: v2.version,
      current: true,
      fileCount: 1,
      actor: { username: 'admin', via: 'bearer', keyId: syncKey.id, keyName: syncKey.name },
    }),
    expect.objectContaining({
      revision: 1,
      version: v1.version,
      current: false,
      fileCount: 2,
      actor: { username: 'admin', via: 'jwt' },
    }),
  ]);
  expect(Date.parse(history[0].createdAt)).not.toBeNaN();
  // The retained revision keeps its bytes; the live directory only has the new snapshot.
  expect(fs.readFileSync(path.join(historyPath(v1.id), '1', 'notes.bin'))).toEqual(attachment);
  expect(fs.existsSync(path.join(skillPath(), 'notes.bin'))).toBe(false);
  // Credentials never reach the catalog.
  const stored = fs
    .readdirSync(catalogPath(), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'));
  expect(stored.some((text) => text.includes(syncKey.token))).toBe(false);
});

it('adds no revision for an upload with identical content', async () => {
  const v1 = (await upload([['SKILL.md', manifest('v1')]]).expect(201)).body.data;
  const again = (await upload([['SKILL.md', manifest('v1')]]).expect(200)).body.data;
  expect(again.version).toBe(v1.version);
  expect(await revisions(v1.id)).toEqual([expect.objectContaining({ revision: 1, current: true })]);
  expect(fs.existsSync(historyPath(v1.id))).toBe(false);
});

it('repairs damaged live files when identical content is uploaded again', async () => {
  const files: Array<[string, Buffer]> = [
    ['SKILL.md', manifest('v1')],
    ['notes.bin', attachment],
  ];
  const v1 = (await upload(files).expect(201)).body.data;
  await request(server)
    .put(`/api/skills/${v1.id}`)
    .send({ enabled: true, global: true, groupIds: [], visibility: 'public' })
    .expect(200);
  const uri = v1.files.find((file: { path: string }) => file.path === 'notes.bin').uri;
  const readAttachment = async () => (await rpc('resources/read', { uri })).body;
  expect((await readAttachment()).result.contents[0].blob).toBe(attachment.toString('base64'));

  // The metadata stays intact, so the stored version still matches the upload.
  for (const damage of [
    () => fs.rmSync(path.join(skillPath(), 'notes.bin')),
    () => fs.writeFileSync(path.join(skillPath(), 'notes.bin'), Buffer.from('altered')),
  ]) {
    damage();
    expect((await readAttachment()).result).toBeUndefined();

    const again = (await upload(files).expect(200)).body.data;
    expect(again).toMatchObject({ id: v1.id, version: v1.version, enabled: true, global: true });
    expect((await readAttachment()).result.contents[0].blob).toBe(attachment.toString('base64'));
    // The repair is not a new revision and leaves nothing else behind.
    expect(await revisions(v1.id)).toEqual([
      expect.objectContaining({
        revision: 1,
        current: true,
        actor: { username: 'admin', via: 'jwt' },
      }),
    ]);
    expect(fs.readdirSync(catalogPath())).toEqual(['team-guide']);
  }
});

it(`retains only the latest ${MAX_SKILL_REVISIONS} earlier revisions`, async () => {
  const created = (await upload([['SKILL.md', manifest('r1')]]).expect(201)).body.data;
  const total = MAX_SKILL_REVISIONS + 3;
  for (let n = 2; n <= total; n += 1) {
    await upload([['SKILL.md', manifest(`r${n}`)]]).expect(200);
  }
  const history = await revisions(created.id);
  expect(history.map((entry: { revision: number }) => entry.revision)).toEqual(
    Array.from({ length: MAX_SKILL_REVISIONS + 1 }, (_, index) => total - index),
  );
  expect(fs.readdirSync(historyPath(created.id))).toHaveLength(MAX_SKILL_REVISIONS);
  // Pruned revisions are swept, nothing else is left in the catalog root.
  await request(server).get('/api/skills').expect(200);
  expect(fs.readdirSync(catalogPath()).sort()).toEqual(['.revisions', 'team-guide']);
});

it('restores a revision as a new latest snapshot with consistent MCP digests', async () => {
  const v1 = (
    await upload([
      ['SKILL.md', manifest('v1')],
      ['notes.bin', attachment],
    ]).expect(201)
  ).body.data;
  await request(server)
    .put(`/api/skills/${v1.id}`)
    .send({ enabled: true, global: true, groupIds: [], visibility: 'public' })
    .expect(200);
  await upload([['SKILL.md', manifest('v2')]]).expect(200);

  const restored = (await restore(v1.id, 1).expect(200)).body.data;
  expect(restored).toMatchObject({ id: v1.id, version: v1.version, enabled: true, global: true });
  expect(restored.files).toEqual(v1.files);
  expect(fs.readFileSync(path.join(skillPath(), 'notes.bin'))).toEqual(attachment);

  const history = await revisions(v1.id);
  expect(history.map((entry: { revision: number }) => entry.revision)).toEqual([3, 2, 1]);
  expect(history[0]).toMatchObject({ current: true, restoredFrom: 1, version: v1.version });

  // Fresh manifests and reads agree with the restored bytes.
  const skillUri = v1.files.find((file: { path: string }) => file.path === 'SKILL.md').uri;
  const read = (await rpc('resources/read', { uri: skillUri }).expect(200)).body.result;
  expect(read.contents[0].text).toBe(manifest('v1').toString('utf8'));
  const listed = (await rpc('skills/list').expect(200)).body.result.skills;
  expect(JSON.stringify(listed)).toContain(
    v1.files.find((file: { path: string }) => file.path === 'notes.bin').digest,
  );

  // Restoring content that is already live writes nothing.
  const again = (await restore(v1.id, 1).expect(200)).body.data;
  expect(again.version).toBe(v1.version);
  expect((await revisions(v1.id)).map((entry: { revision: number }) => entry.revision)).toEqual([
    3, 2, 1,
  ]);
});

it('rejects stale writes when an expectedVersion is given', async () => {
  const v1 = (await upload([['SKILL.md', manifest('v1')]]).expect(201)).body.data;
  const v2 = (
    await upload([['SKILL.md', manifest('v2')]], { expectedVersion: v1.version }).expect(200)
  ).body.data;

  const stale = await upload([['SKILL.md', manifest('v3')]], {
    expectedVersion: v1.version,
  }).expect(409);
  expect(stale.body).toMatchObject({ code: 'SKILL_VERSION_CONFLICT', currentVersion: v2.version });
  expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(manifest('v2'));

  const staleRestore = await restore(v1.id, 1, { expectedVersion: v1.version }).expect(409);
  expect(staleRestore.body.currentVersion).toBe(v2.version);
  await restore(v1.id, 1, { expectedVersion: v2.version }).expect(200);

  await upload([['SKILL.md', manifest('v4')]], { expectedVersion: 'not-a-version' }).expect(400);
  // An expected version for a Skill that does not exist is a conflict, not a create.
  await request(server).delete(`/api/skills/${v1.id}`).expect(200);
  await upload([['SKILL.md', manifest('v5')]], { expectedVersion: v1.version }).expect(409);
  await request(server).get('/api/skills').expect(200, { success: true, data: [] });
  // Without expectedVersion uploads behave as before.
  await upload([['SKILL.md', manifest('v6')]]).expect(201);
});

it('answers 404 for unknown revisions and keeps the live snapshot', async () => {
  const v1 = (await upload([['SKILL.md', manifest('v1')]]).expect(201)).body.data;
  await upload([['SKILL.md', manifest('v2')]]).expect(200);
  await restore(v1.id, 2).expect(404); // the live revision is not a retained one
  await restore(v1.id, 9).expect(404);
  await restore(v1.id, '0').expect(404);
  await restore(v1.id, '..%2F..').expect(404);
  await restore('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1).expect(404);
  expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(manifest('v2'));
});

it('refuses to restore a damaged revision and keeps the live snapshot', async () => {
  const v1 = (await upload([['SKILL.md', manifest('v1')]]).expect(201)).body.data;
  const v2 = (await upload([['SKILL.md', manifest('v2')]]).expect(200)).body.data;
  fs.writeFileSync(path.join(historyPath(v1.id), '1', 'SKILL.md'), manifest('tampered'));
  await restore(v1.id, 1).expect(500);
  const listed = (await request(server).get('/api/skills').expect(200)).body.data;
  expect(listed[0].version).toBe(v2.version);
  expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(manifest('v2'));
});

it('limits history and restore to the Skill owner and administrators', async () => {
  const created = (await upload([['SKILL.md', manifest('a1')]], { user: 'alice' }).expect(201)).body
    .data;
  await upload([['SKILL.md', manifest('a2')]], { user: 'alice' }).expect(200);
  expect(await revisions(created.id, 'alice')).toHaveLength(2);
  expect(await revisions(created.id, 'admin')).toHaveLength(2);
  // bob cannot see alice's private Skill at all.
  await request(server)
    .get(`/api/skills/${created.id}/revisions`)
    .set('X-Test-User', 'bob')
    .expect(404);
  await restore(created.id, 1, {}, 'bob').expect(404);
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-User', 'alice')
    .send({ enabled: true, global: false, groupIds: [], visibility: 'public' })
    .expect(200);
  // A viewer of a public Skill still cannot read who changed it or roll it back.
  await request(server)
    .get(`/api/skills/${created.id}/revisions`)
    .set('X-Test-User', 'bob')
    .expect(403);
  await restore(created.id, 1, {}, 'bob').expect(403);
  const restored = (await restore(created.id, 1, {}, 'alice').expect(200)).body.data;
  expect(restored.description).toBe('a1');
  expect((await revisions(created.id, 'alice'))[0].actor).toEqual({
    username: 'alice',
    via: 'jwt',
  });
});

it('archives a committed backup that a crash left behind', async () => {
  const v1 = (await upload([['SKILL.md', manifest('v1')]]).expect(201)).body.data;
  const backup = path.join(catalogPath(), '.backup-team-guide');
  const rename = fs.renameSync.bind(fs);
  // Simulate a crash after the new snapshot went live but before the old one left the backup.
  const spy = jest.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
    if (String(oldPath) === backup) throw new Error('crashed');
    return rename(oldPath, newPath);
  });
  const v2 = (await upload([['SKILL.md', manifest('v2')]]).expect(200)).body.data;
  expect(fs.existsSync(backup)).toBe(true);
  spy.mockRestore();

  const history = await revisions(v1.id);
  expect(fs.existsSync(backup)).toBe(false);
  expect(history).toEqual([
    expect.objectContaining({ revision: 2, version: v2.version, current: true }),
    expect.objectContaining({ revision: 1, version: v1.version, current: false }),
  ]);
});

it('discards the damaged copy when a crash interrupts a repair', async () => {
  const files: Array<[string, Buffer]> = [
    ['SKILL.md', manifest('v1')],
    ['notes.bin', attachment],
  ];
  const v1 = (await upload(files).expect(201)).body.data;
  fs.rmSync(path.join(skillPath(), 'notes.bin'));
  const backup = path.join(catalogPath(), '.backup-team-guide');
  const rename = fs.renameSync.bind(fs);
  // Simulate a crash after the repaired snapshot went live but before the damaged one was
  // removed. Both carry revision 1.
  const spy = jest.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
    if (String(oldPath) === backup) throw new Error('crashed');
    return rename(oldPath, newPath);
  });
  await upload(files).expect(200);
  expect(fs.existsSync(backup)).toBe(true);
  spy.mockRestore();

  expect(await revisions(v1.id)).toEqual([expect.objectContaining({ revision: 1, current: true })]);
  expect(fs.readdirSync(catalogPath())).toEqual(['team-guide']);
  // The next replacement keeps the repaired snapshot as revision 1.
  await upload([['SKILL.md', manifest('v2')]]).expect(200);
  expect(fs.readFileSync(path.join(historyPath(v1.id), '1', 'notes.bin'))).toEqual(attachment);
  expect((await restore(v1.id, 1).expect(200)).body.data.version).toBe(v1.version);
});

it('numbers revisions after a snapshot written before revisions existed', async () => {
  const v1 = (await upload([['SKILL.md', manifest('v1')]]).expect(201)).body.data;
  const metadata = path.join(skillPath(), '.mcphub.json');
  const { revision: _revision, ...legacy } = JSON.parse(fs.readFileSync(metadata, 'utf8'));
  fs.writeFileSync(metadata, JSON.stringify(legacy));
  expect(await revisions(v1.id)).toEqual([expect.objectContaining({ revision: 1, current: true })]);

  await upload([['SKILL.md', manifest('v2')]]).expect(200);
  const history = await revisions(v1.id);
  expect(history.map((entry: { revision: number }) => entry.revision)).toEqual([2, 1]);
  expect(history[1]).not.toHaveProperty('actor');
  expect((await restore(v1.id, 1).expect(200)).body.data.version).toBe(v1.version);
});

it('deletes the history with the Skill', async () => {
  const v1 = (await upload([['SKILL.md', manifest('v1')]]).expect(201)).body.data;
  await upload([['SKILL.md', manifest('v2')]]).expect(200);
  await request(server).delete(`/api/skills/${v1.id}`).expect(200);
  expect(fs.readdirSync(catalogPath())).toEqual([]);

  const again = (await upload([['SKILL.md', manifest('v1')]]).expect(201)).body.data;
  expect(again.id).not.toBe(v1.id);
  expect(await revisions(again.id)).toEqual([
    expect.objectContaining({ revision: 1, current: true }),
  ]);
});

it('previews a retained revision before restoring it', async () => {
  const v1 = (
    await upload([
      ['SKILL.md', manifest('v1')],
      ['notes.bin', attachment],
    ]).expect(201)
  ).body.data;
  await upload([['SKILL.md', manifest('v2')]]).expect(200);
  const get = (url: string, user = 'admin') =>
    request(server).get(`/api/skills/${v1.id}/revisions/${url}`).set('X-Test-User', user);

  const detail = (await get('1').expect(200)).body.data;
  expect(detail).toMatchObject({
    revision: 1,
    version: v1.version,
    current: false,
    description: 'v1',
    files: v1.files,
  });
  const text = (await get(`1/file?path=SKILL.md`).expect(200)).body.data;
  expect(text).toEqual({ kind: 'text', text: manifest('v1').toString('utf8') });
  expect((await get(`1/file?path=notes.bin`).expect(200)).body.data).toEqual({ kind: 'binary' });

  // Only retained revisions and their own files are readable.
  await get('2').expect(404);
  await get('9').expect(404);
  await get('0').expect(404);
  await get('2/file?path=SKILL.md').expect(404);
  await get('1/file?path=missing.md').expect(404);
  await get('1/file?path=..%2F..%2Fsettings.json').expect(400);
  await get('1/file').expect(400);

  // Reading never changes the live Skill.
  expect(fs.readFileSync(path.join(skillPath(), 'SKILL.md'))).toEqual(manifest('v2'));
  expect(fs.readdirSync(historyPath(v1.id))).toEqual(['1']);
});

it('limits revision previews to the Skill owner and administrators', async () => {
  const created = (await upload([['SKILL.md', manifest('a1')]], { user: 'alice' }).expect(201)).body
    .data;
  await upload([['SKILL.md', manifest('a2')]], { user: 'alice' }).expect(200);
  const get = (url: string, user: string) =>
    request(server).get(`/api/skills/${created.id}/revisions/${url}`).set('X-Test-User', user);
  await get('1', 'alice').expect(200);
  await get('1/file?path=SKILL.md', 'admin').expect(200);
  await get('1', 'bob').expect(404);
  await get('1/file?path=SKILL.md', 'bob').expect(404);
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-User', 'alice')
    .send({ enabled: true, global: false, groupIds: [], visibility: 'public' })
    .expect(200);
  await get('1', 'bob').expect(403);
  await get('1/file?path=SKILL.md', 'bob').expect(403);
});
