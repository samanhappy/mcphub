jest.mock('openid-client', () => ({}));

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcrypt';
import express from 'express';
import request from 'supertest';
import {
  getBearerKeyDao,
  getSystemConfigDao,
  JsonFileDaoFactory,
  setDaoFactory,
} from '../../src/dao/DaoFactory.js';
import config, { clearSettingsCache } from '../../src/config/index.js';
import { initMiddlewares } from '../../src/middlewares/index.js';
import { initRoutes } from '../../src/routes/index.js';
import { setCachedSystemConfig } from '../../src/utils/systemConfigCache.js';
import { flushPendingBearerKeyUsage } from '../../src/utils/bearerKeyUsage.js';
import {
  buildSkillSnapshot,
  installedSkillNames,
  saveSkillSnapshot,
} from '../../src/services/hostedSkillCatalog.js';
import { scanSkillRepository } from '../../src/services/hostedSkillRepository.js';
import {
  authorizationEngine,
  type AuthorizationRequest,
} from '../../src/services/authorization/index.js';
import { signDashboardToken } from '../../src/utils/userSession.js';
import type { IUser, McpSettings } from '../../src/types/index.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  ...jest.requireActual('../../src/services/betterAuthConfig.js'),
  getBetterAuthRuntimeConfig: jest.fn(async () => ({ enabled: false, basePath: '/better-auth' })),
}));

const previewPath = '/api/skills/import/repository/preview';
const repo = 'test/repo';
const url = `https://github.com/${repo}`;
const api = `https://api.github.com/repos/${repo}`;
const commit = 'a'.repeat(40);
const rootSha = 'b'.repeat(40);
const raw = `https://raw.githubusercontent.com/${repo}/${commit}/`;
const frontmatter = (name: string, description = 'A guide') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n`;
const legacySnapshot = (id: string, name: string, body: string) =>
  JSON.stringify({
    skill: {
      id,
      name,
      source: { type: 'directory', name },
      files: [{ path: 'SKILL.md' }],
      enabled: true,
      global: false,
      groupIds: [],
    },
    contents: [Buffer.from(body).toString('base64')],
  });

let directory: string;
let settingsPath: string;
let app: express.Express;
let admin: IUser;
let alice: IUser;
let adminToken: string;
let aliceToken: string;
const originalEnv = {
  MCPHUB_SETTING_PATH: process.env.MCPHUB_SETTING_PATH,
  MCPHUB_DATA_DIR: process.env.MCPHUB_DATA_DIR,
  USE_DB: process.env.USE_DB,
  HUB_MODE: process.env.HUB_MODE,
  MCPHUB_REPLICA_MODE: process.env.MCPHUB_REPLICA_MODE,
};

function file(filePath: string, body = '', mode = '100644') {
  const size = Buffer.byteLength(body);
  const sha = createHash('sha1').update(`blob ${size}\0`).update(body).digest('hex');
  return { path: filePath, type: 'blob', mode, sha, size, body };
}

const manifest = (skillPath: string, body: string) =>
  file(skillPath ? `${skillPath}/SKILL.md` : 'SKILL.md', body);

function github(files: ReturnType<typeof file>[]) {
  const replies = new Map<string, unknown>([
    [`${api}/commits/HEAD`, { sha: commit, commit: { tree: { sha: rootSha } } }],
  ]);
  const bodies = new Map<string, string>();
  const directories = new Set<string>();
  const blobs = files.map(({ body, ...entry }) => {
    const parts = entry.path.split('/');
    parts.pop();
    while (parts.length) {
      directories.add(parts.join('/'));
      parts.pop();
    }
    if (entry.path.endsWith('/SKILL.md') || entry.path === 'SKILL.md') {
      bodies.set(raw + entry.path.split('/').map(encodeURIComponent).join('/'), body);
    }
    return entry;
  });
  replies.set(`${api}/git/trees/${rootSha}?recursive=1`, {
    tree: [
      ...Array.from(directories, (folder) => ({
        path: folder,
        type: 'tree',
        mode: '040000',
        sha: 'c'.repeat(40),
        size: 0,
      })),
      ...blobs,
    ],
    truncated: false,
  });
  return jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const target = String(input);
    if (replies.has(target)) return Response.json(replies.get(target));
    const body = bodies.get(target);
    if (body !== undefined) return new Response(body);
    throw new Error(`Unexpected GitHub request: ${target}`);
  });
}

const catalogPath = () => path.join(directory, 'skills');
const legacyPath = () => `${settingsPath}.skills`;

function snapshotTree(root: string): Array<[string, string | null]> {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { recursive: true, encoding: 'utf8' })
    .sort()
    .map((name) => {
      const full = path.join(root, name);
      return [
        name,
        fs.statSync(full).isFile()
          ? createHash('sha256').update(fs.readFileSync(full)).digest('hex')
          : null,
      ];
    });
}

const catalogSnapshot = () => ({
  catalog: snapshotTree(catalogPath()),
  legacy: snapshotTree(legacyPath()),
});

const preview = (token: string, body: Record<string, unknown>) =>
  request(app).post(previewPath).set('x-auth-token', token).send(body);

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-skill-repo-'));
  settingsPath = path.join(directory, 'settings.json');
  process.env.MCPHUB_SETTING_PATH = settingsPath;
  process.env.MCPHUB_DATA_DIR = directory;
  process.env.USE_DB = 'false';
  delete process.env.HUB_MODE;
  delete process.env.MCPHUB_REPLICA_MODE;

  const password = await bcrypt.hash('unused', 4);
  admin = { username: 'admin', password, isAdmin: true };
  alice = { username: 'alice', password, isAdmin: false };
  const settings: McpSettings = {
    users: [admin, alice],
    mcpServers: {},
    groups: [],
    systemConfig: {
      routing: { enableBearerAuth: false, skipAuth: false },
      oauthServer: { enabled: false },
      install: { allowUserSkillImport: true, skillImportProxy: 'direct' },
    },
  };
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  adminToken = signDashboardToken(admin);
  aliceToken = signDashboardToken(alice);

  app = express();
  initMiddlewares(app);
  await initRoutes(app);
});

afterAll(() => {
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(() => {
  delete process.env.HUB_MODE;
  delete process.env.MCPHUB_REPLICA_MODE;
  jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    throw new Error(`Unexpected network request: ${String(input)}`);
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(catalogPath(), { recursive: true, force: true });
  fs.rmSync(legacyPath(), { recursive: true, force: true });
});

it('does not create a missing settings directory when checking legacy Skills or loading the proxy', async () => {
  const missing = path.join(directory, 'missing');
  process.env.MCPHUB_SETTING_PATH = path.join(missing, 'settings.json');
  try {
    expect(installedSkillNames().size).toBe(0);
    expect(fs.existsSync(missing)).toBe(false);
    await expect(scanSkillRepository(url)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fs.existsSync(missing)).toBe(false);
    const denied = await request(app).post(previewPath).send({ url });
    expect([401, 403]).toContain(denied.status);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(fs.existsSync(missing)).toBe(false);
  } finally {
    process.env.MCPHUB_SETTING_PATH = settingsPath;
  }
});

it('lets an admin preview mixed Skills and leaves the catalog, backups and legacy JSON unchanged', async () => {
  saveSkillSnapshot(
    buildSkillSnapshot('kit', { type: 'directory', name: 'kit' }, [
      { path: 'SKILL.md', bytes: Buffer.from(frontmatter('kit', 'Installed version')) },
    ]),
  );
  saveSkillSnapshot(
    buildSkillSnapshot('held', { type: 'directory', name: 'held' }, [
      { path: 'SKILL.md', bytes: Buffer.from(frontmatter('held', 'Backup only')) },
    ]),
  );
  fs.renameSync(path.join(catalogPath(), 'held'), path.join(catalogPath(), '.backup-held'));
  fs.mkdirSync(legacyPath());
  // One source per name so a valid hit cannot hide a miss in the other directory.
  fs.writeFileSync(
    path.join(catalogPath(), '55555555-5555-4555-8555-555555555555.json'),
    legacySnapshot('55555555-5555-4555-8555-555555555555', 'legacy-kit', frontmatter('legacy-kit')),
  );
  fs.writeFileSync(
    path.join(legacyPath(), '66666666-6666-4666-8666-666666666666.json'),
    legacySnapshot(
      '66666666-6666-4666-8666-666666666666',
      'legacy-side',
      frontmatter('legacy-side'),
    ),
  );
  fs.writeFileSync(
    path.join(catalogPath(), '77777777-7777-4777-8777-777777777777.json'),
    legacySnapshot('77777777-7777-4777-8777-777777777777', 'bad-catalog', 'no YAML'),
  );
  fs.writeFileSync(
    path.join(legacyPath(), '88888888-8888-4888-8888-888888888888.json'),
    legacySnapshot('88888888-8888-4888-8888-888888888888', 'bad-side', 'no YAML'),
  );
  const before = catalogSnapshot();

  const fetch = github([
    manifest('bad-catalog', frontmatter('bad-catalog')),
    manifest('bad-side', frontmatter('bad-side')),
    manifest('guide', frontmatter('guide')),
    manifest('held', frontmatter('held')),
    manifest('kit', frontmatter('kit')),
    manifest('legacy-kit', frontmatter('legacy-kit')),
    manifest('legacy-side', frontmatter('legacy-side')),
    manifest('wrong', 'no YAML'),
  ]);
  const response = await preview(adminToken, { url }).expect(200);

  expect(response.body).toMatchObject({
    success: true,
    data: {
      repo,
      ref: 'HEAD',
      path: '',
      commit,
      skills: [
        { path: 'bad-catalog', name: 'bad-catalog', conflict: false, tooling: false },
        { path: 'bad-side', name: 'bad-side', conflict: false, tooling: false },
        { path: 'guide', name: 'guide', conflict: false, tooling: false },
        { path: 'held', name: 'held', conflict: true, tooling: false },
        { path: 'kit', name: 'kit', conflict: true, tooling: false },
        { path: 'legacy-kit', name: 'legacy-kit', conflict: true, tooling: false },
        { path: 'legacy-side', name: 'legacy-side', conflict: true, tooling: false },
      ],
      skipped: [{ path: 'wrong', code: 'frontmatter_missing' }],
    },
  });
  expect(response.body.data.commit).toHaveLength(40);
  expect(catalogSnapshot()).toEqual(before);
  expect(fs.existsSync(path.join(catalogPath(), '.backup-held'))).toBe(true);
  expect(fs.existsSync(path.join(catalogPath(), 'held'))).toBe(false);
  expect(fetch.mock.calls.map(([target]) => String(target)).sort()).toEqual([
    `${api}/commits/HEAD`,
    `${api}/git/trees/${rootSha}?recursive=1`,
    `${raw}bad-catalog/SKILL.md`,
    `${raw}bad-side/SKILL.md`,
    `${raw}guide/SKILL.md`,
    `${raw}held/SKILL.md`,
    `${raw}kit/SKILL.md`,
    `${raw}legacy-kit/SKILL.md`,
    `${raw}legacy-side/SKILL.md`,
    `${raw}wrong/SKILL.md`,
  ]);
});

it.each([
  ['truncated JSON', '{"skill":'],
  ['missing files', '{"skill":{"name":"kit"},"contents":[]}'],
  ['missing contents', '{"skill":{"name":"kit","files":[{"path":"SKILL.md"}]}}'],
  ['invalid file entry', '{"skill":{"name":"kit","files":[null]},"contents":[""]}'],
])('ignores a legacy snapshot with %s without repairing it', async (_, contents) => {
  fs.mkdirSync(legacyPath());
  fs.writeFileSync(path.join(legacyPath(), '55555555-5555-4555-8555-555555555555.json'), contents);
  const before = catalogSnapshot();
  github([manifest('kit', frontmatter('kit'))]);
  const response = await preview(adminToken, { url }).expect(200);
  expect(response.body.data.skills).toMatchObject([{ name: 'kit', conflict: false }]);
  expect(catalogSnapshot()).toEqual(before);
});

it('returns 403 when an admin is denied skill.create, without contacting GitHub', async () => {
  const evaluate = authorizationEngine.evaluate.bind(authorizationEngine);
  jest.spyOn(authorizationEngine, 'evaluate').mockImplementation(async (request) => {
    if ((request as AuthorizationRequest).action === 'skill.create') {
      return {
        allowed: false,
        effect: 'deny',
        reason: 'test-deny-skill-create',
        mode: 'legacy',
      };
    }
    return evaluate(request as AuthorizationRequest);
  });

  const denied = await preview(adminToken, { url }).expect(403);
  expect(denied.body).toMatchObject({ success: false, message: 'Forbidden' });
  expect(global.fetch).not.toHaveBeenCalled();
});

it('returns 403 to a non-admin who may import a single Skill, without contacting GitHub', async () => {
  const allowed = await request(app)
    .post('/api/skills')
    .set('x-auth-token', aliceToken)
    .send({ url: 'https://example.com' });
  expect(allowed.status).not.toBe(403);

  const denied = await preview(aliceToken, { url }).expect(403);
  expect(denied.body).toMatchObject({ success: false, message: 'Admin privileges required' });
  expect(global.fetch).not.toHaveBeenCalled();
});

it('returns 400 for an illegal repository URL without contacting GitHub', async () => {
  const response = await preview(adminToken, { url: 'https://gitlab.com/test/repo' }).expect(400);
  expect(response.body.success).toBe(false);
  expect(global.fetch).not.toHaveBeenCalled();
});

it('returns 503 when the Skills catalog is unavailable', async () => {
  process.env.HUB_MODE = 'hosted';
  const response = await preview(adminToken, { url }).expect(503);
  expect(response.body).toMatchObject({
    success: false,
    message: 'The Skills catalog is available in single-instance mode',
  });
  expect(global.fetch).not.toHaveBeenCalled();
});

it('does not mount a repository confirm route', async () => {
  await request(app)
    .post('/api/skills/import/repository/confirm')
    .set('x-auth-token', adminToken)
    .send({ url, commit, paths: ['guide'] })
    .expect(404);
  expect(global.fetch).not.toHaveBeenCalled();
});

it('keeps legacy settings bytes through preview and still migrates on the same DAO', async () => {
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-skill-legacy-'));
  const isolatedSettings = path.join(isolated, 'settings.json');
  const legacyKey = 'legacy-preview-bearer';
  const originalBasePath = config.basePath;
  const settingsBytes = () => fs.readFileSync(isolatedSettings);
  const post = (target: express.Express, route: string, headers: Record<string, string> = {}) =>
    request(target).post(route).set(headers).send({ url });

  fs.writeFileSync(
    isolatedSettings,
    JSON.stringify({
      users: [admin, alice],
      mcpServers: {},
      groups: [],
      systemConfig: {
        routing: { enableBearerAuth: true, skipAuth: false, bearerAuthKey: legacyKey },
        oauthServer: { enabled: false },
        install: { allowUserSkillImport: true, skillImportProxy: 'direct' },
        smartRouting: { openaiApiKey: 'sk-legacy-preview' },
      },
    }),
  );
  const original = settingsBytes();
  process.env.MCPHUB_SETTING_PATH = isolatedSettings;
  clearSettingsCache();
  setCachedSystemConfig(null);
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  const systemDao = getSystemConfigDao();
  const bearerDao = getBearerKeyDao();
  const usage = jest.spyOn(bearerDao, 'recordLastUsed');

  try {
    const before = snapshotTree(isolated);
    await post(app, previewPath).expect(401);
    await post(app, previewPath, { Authorization: 'Bearer wrong-legacy-key' }).expect(401);
    await post(app, previewPath, { 'x-auth-token': aliceToken }).expect(403);
    await post(app, `${previewPath}/`).expect(401);
    await post(app, previewPath.toUpperCase()).expect(401);
    await post(app, '/api//skills/import/repository/preview').expect(401);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(settingsBytes().equals(original)).toBe(true);
    expect(snapshotTree(isolated)).toEqual(before);

    github([manifest('guide', frontmatter('guide'))]);
    await preview(adminToken, { url }).expect(200);
    await post(app, previewPath, { Authorization: `Bearer ${legacyKey}` }).expect(200);
    await post(app, previewPath.toUpperCase(), { 'x-auth-token': adminToken }).expect(200);
    await post(app, `${previewPath}/`, { 'x-auth-token': adminToken }).expect(200);
    await flushPendingBearerKeyUsage();
    expect(settingsBytes().equals(original)).toBe(true);
    expect(snapshotTree(isolated)).toEqual(before);

    config.basePath = '/Hub';
    const based = express();
    initMiddlewares(based);
    await initRoutes(based);
    const calls = (global.fetch as jest.Mock).mock.calls.length;
    await post(based, `/Hub${previewPath}`).expect(401);
    expect((global.fetch as jest.Mock).mock.calls.length).toBe(calls);
    github([manifest('guide', frontmatter('guide'))]);
    await post(based, `/hub${previewPath}/`, { 'x-auth-token': adminToken }).expect(200);
    await post(based, `/HUB${previewPath}`, { Authorization: `Bearer ${legacyKey}` }).expect(200);
    await post(based, '/Hub/api//skills/import/repository/preview/', {
      Authorization: `Bearer ${legacyKey}`,
    }).expect(200);
    await flushPendingBearerKeyUsage();
    expect(settingsBytes().equals(original)).toBe(true);
    expect(snapshotTree(isolated)).toEqual(before);

    await systemDao.get();
    expect(await bearerDao.findEnabled()).toEqual([
      expect.objectContaining({ enabled: true, kind: 'system', accessType: 'all' }),
    ]);
    const persisted = JSON.parse(settingsBytes().toString('utf8'));
    expect(persisted.systemConfig.smartRouting).toEqual({ llmProviderApiKey: 'sk-legacy-preview' });
    expect(persisted.systemConfig.routing.bearerAuthKey).toBe('');
    expect(persisted.bearerKeys).toHaveLength(1);
    expect(persisted.bearerKeys[0].tokenHash).toBeTruthy();
    expect(settingsBytes().equals(original)).toBe(false);
    const migratedBytes = settingsBytes();
    const migratedTree = snapshotTree(isolated);
    await post(based, `/Hub${previewPath}`, { Authorization: `Bearer ${legacyKey}` }).expect(200);
    await flushPendingBearerKeyUsage();
    expect(snapshotTree(isolated)).toEqual(migratedTree);
    expect(usage).not.toHaveBeenCalled();

    await request(based)
      .get('/Hub/api/skills')
      .set('Authorization', `Bearer ${legacyKey}`)
      .expect(200);
    await flushPendingBearerKeyUsage();
    expect(usage).toHaveBeenCalledWith(persisted.bearerKeys[0].id, expect.any(Date));
    expect(settingsBytes()).toEqual(migratedBytes);
  } finally {
    usage.mockRestore();
    config.basePath = originalBasePath;
    process.env.MCPHUB_SETTING_PATH = settingsPath;
    clearSettingsCache();
    setCachedSystemConfig(null);
    JsonFileDaoFactory.getInstance().resetInstances();
    setDaoFactory(JsonFileDaoFactory.getInstance());
    fs.rmSync(isolated, { recursive: true, force: true });
  }
});
