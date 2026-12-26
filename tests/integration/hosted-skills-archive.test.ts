jest.mock('openid-client', () => ({}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import express from 'express';
import request from 'supertest';
import {
  deleteHostedSkill,
  importHostedSkill,
  publishHostedSkill,
  uploadSkillDirectory,
} from '../../src/controllers/hostedSkillController.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { closeModernMcpHandler, handleMcpPostRequest } from '../../src/services/sseService.js';
import { MAX_SKILL_BYTES, MAX_SKILL_FILES } from '../../src/services/hostedSkillCatalog.js';
import { i18nMiddleware } from '../../src/middlewares/i18n.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { initI18n } from '../../src/utils/i18n.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import { requireAdminMiddleware } from '../../src/utils/requireAdmin.js';

const app = express();
let server: ReturnType<typeof app.listen>;
app.use(express.json());
app.post('/mcp/:group?', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
app.use('/api', i18nMiddleware);
app.use('/api', (req, _res, next) => {
  Object.assign(req, { user: { isAdmin: req.get('X-Test-Admin') === 'yes' } });
  next();
});
app.post('/api/skills', requireAdminMiddleware, uploadSkillDirectory, importHostedSkill);
app.put('/api/skills/:id', requireAdminMiddleware, publishHostedSkill);
app.delete('/api/skills/:id', requireAdminMiddleware, deleteHostedSkill);

const publicToken = 'public-key';
const manifest = Buffer.from(
  '---\nname: team-guide\ndescription: Team workflow\n---\nSee references and scripts.\n',
);
const guide = Buffer.from('guide');
const script = Buffer.from('echo ok\n');

const rpc = (method: string, params: Record<string, unknown> = {}) =>
  request(server)
    .post('/mcp')
    .set('Authorization', `Bearer ${publicToken}`)
    .set('Accept', 'application/json, text/event-stream')
    .set('MCP-Protocol-Version', '2026-07-28')
    .set('Mcp-Method', method)
    .send({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'skills-archive-test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });

const zipBuffer = (build: (zip: AdmZip) => void) => {
  const zip = new AdmZip();
  build(zip);
  return zip.toBuffer();
};

const renameEntry = (zip: AdmZip, from: string, to: string) => {
  const entry = zip.getEntry(from);
  if (!entry) throw new Error(`Missing zip entry ${from}`);
  entry.entryName = to;
};

const importArchive = (body: Buffer, filename = 'skill.zip') =>
  request(server).post('/api/skills').set('X-Test-Admin', 'yes').attach('archive', body, filename);

const skillFiles = (files: Array<[string, Buffer]>) =>
  zipBuffer((zip) => {
    for (const [name, bytes] of files) zip.addFile(name, bytes);
  });

let directory: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;

beforeAll(async () => {
  await initI18n();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-skill-archive-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  fs.writeFileSync(
    process.env.MCPHUB_SETTING_PATH,
    JSON.stringify({
      mcpServers: {},
      users: [],
      groups: [],
      bearerKeys: [
        {
          id: 'public',
          name: 'public',
          token: publicToken,
          kind: 'system',
          enabled: true,
          accessType: 'all',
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
});

const skillRoot = () => path.join(directory, 'data', 'skills', 'team-guide');

it('imports a zip archive and lists the skill directory over resources/directory/read', async () => {
  const created = (
    await importArchive(
      skillFiles([
        ['SKILL.md', manifest],
        ['references/guide.txt', guide],
        ['scripts/run.sh', script],
      ]),
    ).expect(201)
  ).body.data;

  expect(created).toMatchObject({
    name: 'team-guide',
    description: 'Team workflow',
    source: { type: 'directory', name: 'team-guide' },
  });
  expect(created.files.map((file: { path: string }) => file.path).sort()).toEqual([
    'SKILL.md',
    'references/guide.txt',
    'scripts/run.sh',
  ]);
  expect(fs.readFileSync(path.join(skillRoot(), 'SKILL.md'))).toEqual(manifest);
  expect(fs.readFileSync(path.join(skillRoot(), 'references', 'guide.txt'))).toEqual(guide);
  expect(fs.readFileSync(path.join(skillRoot(), 'scripts', 'run.sh'))).toEqual(script);

  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: true, groupIds: [] })
    .expect(200);

  const skillUri: string = created.files.find(
    (file: { path: string }) => file.path === 'SKILL.md',
  ).uri;
  const rootDirUri = skillUri.slice(0, -'/SKILL.md'.length);
  const listing = (await rpc('resources/directory/read', { uri: rootDirUri }).expect(200)).body
    .result;
  expect(listing.resources.map((entry: { name: string }) => entry.name)).toEqual([
    'SKILL.md',
    'references',
    'scripts',
  ]);
  const referencesUri = listing.resources.find(
    (entry: { name: string }) => entry.name === 'references',
  ).uri;
  const scriptsUri = listing.resources.find(
    (entry: { name: string }) => entry.name === 'scripts',
  ).uri;
  expect(
    (await rpc('resources/directory/read', { uri: referencesUri }).expect(200)).body.result
      .resources,
  ).toEqual([
    expect.objectContaining({
      name: 'guide.txt',
      mimeType: 'text/plain',
      uri: `${referencesUri}/guide.txt`,
    }),
  ]);
  expect(
    (await rpc('resources/directory/read', { uri: scriptsUri }).expect(200)).body.result.resources,
  ).toEqual([expect.objectContaining({ name: 'run.sh', uri: `${scriptsUri}/run.sh` })]);
});

it('strips a single top-level wrapper folder and imports under that name', async () => {
  const created = (
    await importArchive(
      skillFiles([
        ['team-guide/', Buffer.alloc(0)],
        ['team-guide/SKILL.md', manifest],
        ['team-guide/references/guide.txt', guide],
        ['team-guide/scripts/run.sh', script],
      ]),
    ).expect(201)
  ).body.data;

  expect(created).toMatchObject({
    name: 'team-guide',
    source: { type: 'directory', name: 'team-guide' },
  });
  expect(created.files.map((file: { path: string }) => file.path).sort()).toEqual([
    'SKILL.md',
    'references/guide.txt',
    'scripts/run.sh',
  ]);
  expect(fs.readFileSync(path.join(skillRoot(), 'references', 'guide.txt'))).toEqual(guide);
});

it.each([
  ['../escaped.txt', 'escaped.txt'],
  ['/etc/passwd', 'abs.txt'],
  ['..\\..\\evil.txt', 'win.txt'],
  ['team-guide/../../etc/passwd', 'nested.txt'],
])('rejects an archive path that escapes the root (%s)', async (escapedName, placeholder) => {
  const body = zipBuffer((zip) => {
    zip.addFile('SKILL.md', manifest);
    zip.addFile(placeholder, Buffer.from('nope'));
    renameEntry(zip, placeholder, escapedName);
  });
  const response = await importArchive(body).expect(400);
  expect(response.body).toEqual({
    success: false,
    message: 'Path escapes the archive root',
  });
  expect(fs.existsSync(path.join(directory, 'data', 'skills'))).toBe(false);
  expect(fs.existsSync(path.join(directory, 'escaped.txt'))).toBe(false);
  expect(fs.existsSync(path.join(directory, 'evil.txt'))).toBe(false);
});

it.each([
  [0o120755, 'Archive contains a symbolic link'],
  [0o020644, 'Archive contains an entry that is not a regular file'],
])('rejects a non-regular archive entry (mode %s)', async (mode, message) => {
  const body = zipBuffer((zip) => {
    zip.addFile('SKILL.md', manifest);
    const entry = zip.addFile('references/guide.txt', guide);
    entry.header.attr = (mode << 16) >>> 0;
  });
  const response = await importArchive(body).expect(400);
  expect(response.body).toEqual({ success: false, message });
  expect(fs.existsSync(skillRoot())).toBe(false);
});

it('rejects an archive whose uncompressed contents exceed 16 MiB', async () => {
  const response = await importArchive(
    skillFiles([
      ['SKILL.md', manifest],
      ['references/blob.bin', Buffer.alloc(MAX_SKILL_BYTES)],
    ]),
  ).expect(400);
  expect(response.body).toEqual({
    success: false,
    message: 'Archive exceeds 16 MiB uncompressed',
  });
  expect(fs.existsSync(skillRoot())).toBe(false);
});

it('rejects an archive with too many entries', async () => {
  const response = await importArchive(
    zipBuffer((zip) => {
      for (let index = 0; index < 4097; index += 1) {
        zip.addFile(`d${String(index).padStart(4, '0')}/`, Buffer.alloc(0));
      }
    }),
  ).expect(400);
  expect(response.body).toEqual({
    success: false,
    message: 'Archive contains too many entries',
  });
});

const patchDirectoryRecord = (
  archive: Buffer,
  patch: (buffer: Buffer, endOfDirectory: number) => void,
) => {
  const copy = Buffer.from(archive);
  patch(copy, copy.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])));
  return copy;
};

it('rejects an end-of-directory count above the entry limit before parsing entries', async () => {
  const archive = patchDirectoryRecord(skillFiles([['SKILL.md', manifest]]), (buffer, eocd) => {
    buffer.writeUInt16LE(4097, eocd + 8);
    buffer.writeUInt16LE(4097, eocd + 10);
  });
  const response = await importArchive(archive).expect(400);
  expect(response.body).toEqual({
    success: false,
    message: 'Archive contains too many entries',
  });
});

it('rejects an end-of-directory size above the metadata budget', async () => {
  const archive = patchDirectoryRecord(skillFiles([['SKILL.md', manifest]]), (buffer, eocd) => {
    buffer.writeUInt32LE(8 * 1024 * 1024, eocd + 12);
  });
  const response = await importArchive(archive).expect(400);
  expect(response.body).toEqual({
    success: false,
    code: 'invalid_skill_archive',
    message: 'Invalid zip archive',
  });
});

it('rejects a directory size too small for the headers it declares', async () => {
  const archive = patchDirectoryRecord(skillFiles([['SKILL.md', manifest]]), (buffer, eocd) => {
    buffer.writeUInt32LE(buffer.readUInt32LE(eocd + 12) - 1, eocd + 12);
  });
  const response = await importArchive(archive).expect(400);
  expect(response.body).toEqual({
    success: false,
    code: 'invalid_skill_archive',
    message: 'Invalid zip archive',
  });
});

it('rejects a header whose length fields run past the declared directory', async () => {
  const archive = skillFiles([['SKILL.md', manifest]]);
  const header = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  expect(header).toBeGreaterThan(0);
  const inflated = Buffer.from(archive);
  inflated.writeUInt16LE(0xffff, header + 30);
  const response = await importArchive(inflated).expect(400);
  expect(response.body).toEqual({
    success: false,
    code: 'invalid_skill_archive',
    message: 'Invalid zip archive',
  });
});

it('rejects disagreeing entry counts in the end-of-directory record', async () => {
  const archive = patchDirectoryRecord(skillFiles([['SKILL.md', manifest]]), (buffer, eocd) => {
    buffer.writeUInt16LE(2, eocd + 8);
  });
  const response = await importArchive(archive).expect(400);
  expect(response.body).toEqual({
    success: false,
    code: 'invalid_skill_archive',
    message: 'Invalid zip archive',
  });
});

it('rejects a root-layout archive whose frontmatter exceeds 64 KiB', async () => {
  const oversized = Buffer.from(
    `---\nname: team-guide\ndescription: Team workflow\nnotes: ${'x'.repeat(64 * 1024)}\n---\nBody\n`,
  );
  const response = await importArchive(skillFiles([['SKILL.md', oversized]])).expect(400);
  expect(response.body).toEqual({
    success: false,
    message: 'SKILL.md needs YAML frontmatter of up to 64 KiB',
  });
});

it('rejects an archive with more than 512 files', async () => {
  const response = await importArchive(
    zipBuffer((zip) => {
      zip.addFile('SKILL.md', manifest);
      for (let index = 0; index < MAX_SKILL_FILES; index += 1) {
        zip.addFile(`references/f${index}.txt`, Buffer.from('x'));
      }
    }),
  ).expect(400);
  expect(response.body.message).toBe('A Skill may contain at most 512 files and 16 MiB');
});

it('rejects an archive without SKILL.md at the root', async () => {
  const response = await importArchive(skillFiles([['references/guide.txt', guide]])).expect(400);
  expect(response.body).toEqual({
    success: false,
    message: 'No SKILL.md at the archive root',
  });
});

it.each([
  ['en', 'Invalid zip archive'],
  ['ru-RU', 'Не удалось прочитать ZIP-архив'],
])('rejects an invalid zip archive in %s', async (language, message) => {
  const response = await importArchive(Buffer.from('this is not a zip'))
    .set('Accept-Language', language)
    .expect(400);
  expect(response.body).toEqual({ success: false, code: 'invalid_skill_archive', message });
});

it('still imports the folder-picker directory payload', async () => {
  const payload = Buffer.from(
    JSON.stringify({
      directory: 'team-guide',
      files: [{ path: 'SKILL.md', base64: manifest.toString('base64') }],
    }),
  );
  const created = (
    await request(server)
      .post('/api/skills')
      .set('X-Test-Admin', 'yes')
      .attach('directory', payload, 'skill.json')
      .expect(201)
  ).body.data;
  expect(created).toMatchObject({
    name: 'team-guide',
    source: { type: 'directory', name: 'team-guide' },
  });
  expect(fs.readFileSync(path.join(skillRoot(), 'SKILL.md'))).toEqual(manifest);
});

it('rejects an archive whose implied parent directories exceed the entry limit', async () => {
  const deep = Array.from({ length: 30 }, (_, level) => `s${level}`).join('/');
  const response = await importArchive(
    zipBuffer((zip) => {
      for (let index = 0; index < 200; index += 1) {
        zip.addFile(`u${index}/${deep}/f.md`, Buffer.alloc(0));
      }
    }),
  ).expect(400);
  expect(response.body).toEqual({
    success: false,
    message: 'Archive contains too many entries',
  });
});

it('counts a declared parent directory once toward the entry limit', async () => {
  // 2,501 records in total. Counting the 2,000 declared directories twice would pass 4,096.
  const response = await importArchive(
    zipBuffer((zip) => {
      zip.addFile('SKILL.md', manifest);
      for (let index = 0; index < 500; index += 1) {
        zip.addFile(`d${index}/a/b/c/f.md`, Buffer.alloc(0));
        for (const directory of ['', 'a/', 'a/b/', 'a/b/c/']) {
          zip.addFile(`d${index}/${directory}`, Buffer.alloc(0));
        }
      }
    }),
  );
  expect(response.body.message).not.toBe('Archive contains too many entries');
  expect(response.status).toBeLessThan(300);
});

it('rejects an entry name longer than any valid Skill path before parsing', async () => {
  const response = await importArchive(
    zipBuffer((zip) => {
      zip.addFile(`${'a/'.repeat(2100)}f.md`, Buffer.alloc(0));
    }),
  ).expect(400);
  expect(response.body).toEqual({ success: false, message: 'Invalid Skill file path' });
});

it('rejects deeply nested names that share their parent directories before parsing', async () => {
  const deep = 'a/'.repeat(2040);
  const response = await importArchive(
    zipBuffer((zip) => {
      for (let index = 0; index < 64; index += 1) {
        zip.addFile(`${deep}f${index}`, Buffer.alloc(0));
      }
    }),
  ).expect(400);
  expect(response.body).toEqual({
    success: false,
    message: 'Archive paths are nested too deeply',
  });
});
