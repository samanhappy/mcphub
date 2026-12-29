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
  discoverHostedSkills,
  getHostedSkillShareCandidates,
  importHostedSkill,
  listHostedSkills,
  previewHostedSkillFile,
  publishHostedSkill,
  requireSkillImportAllowed,
  updateGroupHostedSkills,
  uploadSkillDirectory,
} from '../../src/controllers/hostedSkillController.js';
import { getAllSettings, updateSystemConfig } from '../../src/controllers/serverController.js';
import {
  authenticatedRouteRateLimiter,
  mcpConnectionRateLimiter,
} from '../../src/utils/rateLimit.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { GroupDaoImpl } from '../../src/dao/GroupDao.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { deleteUser } from '../../src/services/userService.js';
import { isRegistrationUsernameReserved } from '../../src/services/registrationService.js';

const aliceGroupId = '11111111-1111-4111-8111-111111111111';
const aliceToolsGroupId = '22222222-2222-4222-8222-222222222222';
const bobGroupId = '33333333-3333-4333-8333-333333333333';
const adminPrivateGroupId = '44444444-4444-4444-8444-444444444444';
const sharedTeamGroupId = '55555555-5555-4555-8555-555555555555';

const systemToken = 'system-all-key';
const adminToken = 'admin-user-key';
const aliceToken = 'alice-user-key';
const bobToken = 'bob-user-key';
const carolToken = 'carol-user-key';
const serverScopedToken = 'server-scoped-key';

const testUsers: Record<
  string,
  { username: string; password: string; isAdmin: boolean; userGroups?: string[] }
> = {
  admin: { username: 'admin', password: 'unused', isAdmin: true },
  alice: { username: 'alice', password: 'unused', isAdmin: false, userGroups: ['builders'] },
  bob: { username: 'bob', password: 'unused', isAdmin: false, userGroups: ['viewers'] },
  carol: { username: 'carol', password: 'unused', isAdmin: false, userGroups: ['editors'] },
};

const app = express();
let server: ReturnType<typeof app.listen>;
app.use(express.json());
app.post('/mcp/:group(.*)?', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
app.use('/api', authenticatedRouteRateLimiter, (req, _res, next) => {
  const username = req.get('X-Test-User') || 'admin';
  const user = testUsers[username] ?? { username, password: 'unused', isAdmin: false };
  Object.assign(req, { user });
  UserContextService.getInstance().runWithContext(() => next(), user);
});
app.get('/api/settings', getAllSettings);
app.put('/api/system-config', updateSystemConfig);
app.get('/api/skills', listHostedSkills);
app.get('/api/skills/discover', discoverHostedSkills);
app.get('/api/skills/:id/file', previewHostedSkillFile);
app.get('/api/skills/:id/share-candidates', getHostedSkillShareCandidates);
app.post('/api/skills', requireSkillImportAllowed, uploadSkillDirectory, importHostedSkill);
app.put('/api/skills/:id', publishHostedSkill);
app.delete('/api/skills/:id', deleteHostedSkill);
app.patch('/api/groups/:id/skills', updateGroupHostedSkills);

const buildSkillArchive = (name: string, description = 'Skill description') =>
  Buffer.from(
    JSON.stringify({
      directory: name,
      files: [
        {
          path: 'SKILL.md',
          base64: Buffer.from(
            `---\nname: ${name}\ndescription: ${description}\n---\nInstructions for ${name}\n`,
          ).toString('base64'),
        },
        {
          path: 'notes.txt',
          base64: Buffer.from(`Notes for ${name}`).toString('base64'),
        },
      ],
    }),
  );

const importAs = (user: string, name: string) =>
  request(server)
    .post('/api/skills')
    .set('X-Test-User', user)
    .attach('directory', buildSkillArchive(name), 'skill.json');

const setAllowUserImport = (enabled: boolean, user = 'admin') =>
  request(server)
    .put('/api/system-config')
    .set('X-Test-User', user)
    .send({ install: { allowUserSkillImport: enabled } });

const rpcModern = (
  method: string,
  params: Record<string, unknown> = {},
  endpoint = '/mcp',
  token = systemToken,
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
          'io.modelcontextprotocol/clientInfo': { name: 'ownership-test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });

const parseMcpResponse = (res: request.Response) => {
  if (res.body && Object.keys(res.body).length > 0) return res.body;
  const lines = res.text.split('\ndata: ');
  return JSON.parse(lines[lines.length - 1]);
};

const legacyToolsCall = async (endpoint: string, token: string, method: string, params = {}) => {
  const initRes = await request(server)
    .post(endpoint)
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', 'application/json, text/event-stream')
    .send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'legacy-client', version: '1' },
      },
    })
    .expect(200);
  const sessionId = initRes.headers['mcp-session-id'];
  const res = await request(server)
    .post(endpoint)
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', 'application/json, text/event-stream')
    .set('mcp-session-id', sessionId)
    .send({ jsonrpc: '2.0', id: 2, method, params })
    .expect(200);
  return parseMcpResponse(res);
};

let directory: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;

const resetSettingsFile = () => {
  fs.writeFileSync(
    process.env.MCPHUB_SETTING_PATH!,
    JSON.stringify({
      mcpServers: {},
      users: Object.values(testUsers),
      groups: [
        {
          id: aliceGroupId,
          name: 'alice-native',
          owner: 'alice',
          visibility: 'public',
          skillsDelivery: 'native',
          servers: [],
        },
        {
          id: aliceToolsGroupId,
          name: 'alice-tools',
          owner: 'alice',
          visibility: 'public',
          skillsDelivery: 'tools',
          servers: [],
        },
        {
          id: bobGroupId,
          name: 'bob-group',
          owner: 'bob',
          visibility: 'private',
          skillsDelivery: 'native',
          servers: [],
        },
        {
          id: adminPrivateGroupId,
          name: 'admin-private',
          owner: 'admin',
          visibility: 'private',
          skillsDelivery: 'native',
          servers: [],
        },
        {
          id: sharedTeamGroupId,
          name: 'shared-team',
          owner: 'admin',
          visibility: 'group',
          sharedWithUsers: ['alice', 'bob'],
          skillsDelivery: 'native',
          servers: [],
        },
      ],
      bearerKeys: [
        {
          id: 'sys',
          name: 'sys',
          token: systemToken,
          kind: 'system',
          enabled: true,
          accessType: 'all',
        },
        {
          id: 'server-scoped',
          name: 'server-scoped',
          token: serverScopedToken,
          kind: 'system',
          enabled: true,
          accessType: 'servers',
          allowedServers: ['missing-server'],
        },
        {
          id: 'admin-key',
          name: 'admin-key',
          token: adminToken,
          kind: 'user',
          owner: 'admin',
          enabled: true,
          accessType: 'all',
        },
        {
          id: 'alice-key',
          name: 'alice-key',
          token: aliceToken,
          kind: 'user',
          owner: 'alice',
          enabled: true,
          accessType: 'all',
        },
        {
          id: 'bob-key',
          name: 'bob-key',
          token: bobToken,
          kind: 'user',
          owner: 'bob',
          enabled: true,
          accessType: 'all',
        },
        {
          id: 'carol-key',
          name: 'carol-key',
          token: carolToken,
          kind: 'user',
          owner: 'carol',
          enabled: true,
          accessType: 'all',
        },
      ],
      systemConfig: {
        routing: { enableBearerAuth: true, enableGlobalRoute: true },
        oauthServer: { enabled: false },
      },
    }),
  );
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
};

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-skills-ownership-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  resetSettingsFile();
  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
});

afterAll(async () => {
  await closeModernMcpHandler();
  if (server) {
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  fs.rmSync(directory, { recursive: true, force: true });
  if (previousPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = previousPath;
});

beforeEach(() => {
  jest.spyOn(process, 'cwd').mockReturnValue(directory);
  resetSettingsFile();
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(path.join(directory, 'data'), { recursive: true, force: true });
  fs.rmSync(path.join(directory, 'settings.json.skills'), { recursive: true, force: true });
});

it('gates non-admin Skill import and discovery behind install.allowUserSkillImport (default off)', async () => {
  const settingsOff = await request(server)
    .get('/api/settings')
    .set('X-Test-User', 'alice')
    .expect(200);
  expect(settingsOff.body.data.systemConfig.install.allowUserSkillImport).toBe(false);

  await importAs('alice', 'alice-blocked').expect(403);
  await request(server)
    .post('/api/skills')
    .set('X-Test-User', 'alice')
    .send({ url: 'https://skills.sh/test/repo/alice-blocked' })
    .expect(403);
  const fakeFetch = jest.spyOn(global, 'fetch');
  await request(server).get('/api/skills/discover').set('X-Test-User', 'alice').expect(403);
  expect(fakeFetch).not.toHaveBeenCalled();

  await setAllowUserImport(true, 'alice').expect(403);
  await request(server)
    .put('/api/system-config')
    .set('X-Test-User', 'admin')
    .send({ install: { allowUserSkillImport: 'yes' } })
    .expect(400);

  await setAllowUserImport(true, 'admin').expect(200);
  const settingsOn = await request(server)
    .get('/api/settings')
    .set('X-Test-User', 'alice')
    .expect(200);
  expect(settingsOn.body.data.systemConfig.install.allowUserSkillImport).toBe(true);

  const created = (await importAs('alice', 'alice-skill').expect(201)).body.data;
  expect(created).toMatchObject({
    name: 'alice-skill',
    owner: 'alice',
    visibility: 'private',
    enabled: true,
    global: false,
    groupIds: [],
  });
});

it('enforces catalog-wide unique names without leaking private Skill metadata on conflict', async () => {
  await setAllowUserImport(true).expect(200);
  await importAs('alice', 'unique-skill').expect(201);

  const conflict = await importAs('bob', 'unique-skill').expect(409);
  expect(conflict.body.message).toBe('A Skill with this name already exists.');
  expect(JSON.stringify(conflict.body)).not.toContain('alice');
});

it('lets the owner or an administrator replace files while preserving sharing and publication', async () => {
  await setAllowUserImport(true).expect(200);
  const created = (await importAs('alice', 'unique-skill').expect(201)).body.data;
  const published = (await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-User', 'admin')
    .send({
      enabled: true,
      global: true,
      groupIds: [aliceGroupId, adminPrivateGroupId],
      visibility: 'group',
      sharedWithUsers: ['bob'],
      sharedWithUserGroups: ['editors'],
    })
    .expect(200)).body.data;
  await importAs('bob', 'unique-skill').expect(409);
  const owned = (await importAs('alice', 'unique-skill').expect(200)).body.data;
  expect(owned.id).toBe(created.id);
  const admin = (await importAs('admin', 'unique-skill').expect(200)).body.data;
  expect(admin).toMatchObject({
    id: created.id,
    owner: 'alice',
    visibility: 'group',
    sharedWithUsers: ['bob'],
    sharedWithUserGroups: ['editors'],
    enabled: true,
    global: true,
    groupIds: published.groupIds,
  });
});

it('leaves the catalog unchanged when the group lookup fails during a non-admin import', async () => {
  await setAllowUserImport(true).expect(200);
  jest
    .spyOn(GroupDaoImpl.prototype, 'findAll')
    .mockRejectedValueOnce(new Error('groups unavailable'));
  await importAs('alice', 'lookup-skill').expect(500);
  const listed = (await request(server).get('/api/skills').set('X-Test-User', 'admin').expect(200))
    .body.data;
  expect(listed.map((skill: { name: string }) => skill.name)).not.toContain('lookup-skill');
  await importAs('alice', 'lookup-skill').expect(201);
});

it('enforces ownership, visibility, sharing, group mutation checks, and cross-user group linking', async () => {
  await setAllowUserImport(true).expect(200);
  const aliceSkill = (await importAs('alice', 'alice-workflow').expect(201)).body.data;

  // Bob cannot see or preview Alice's private Skill.
  expect((await request(server).get('/api/skills').set('X-Test-User', 'bob').expect(200)).body.data).toEqual([]);
  await request(server)
    .get(`/api/skills/${aliceSkill.id}/file`)
    .query({ path: 'SKILL.md' })
    .set('X-Test-User', 'bob')
    .expect(404);
  await request(server)
    .put(`/api/skills/${aliceSkill.id}`)
    .set('X-Test-User', 'bob')
    .send({ enabled: true, global: false, groupIds: [bobGroupId] })
    .expect(404);
  await request(server)
    .delete(`/api/skills/${aliceSkill.id}`)
    .set('X-Test-User', 'bob')
    .expect(404);

  // Alice cannot publish globally or to groups she cannot mutate.
  await request(server)
    .put(`/api/skills/${aliceSkill.id}`)
    .set('X-Test-User', 'alice')
    .send({ enabled: true, global: true, groupIds: [] })
    .expect(403);
  await request(server)
    .put(`/api/skills/${aliceSkill.id}`)
    .set('X-Test-User', 'alice')
    .send({ enabled: true, global: false, groupIds: [bobGroupId] })
    .expect(403);
  await request(server)
    .put(`/api/skills/${aliceSkill.id}`)
    .set('X-Test-User', 'alice')
    .send({ enabled: true, global: false, groupIds: [sharedTeamGroupId] })
    .expect(403);

  // Share candidates are restricted to owner/admin.
  const candidates = await request(server)
    .get(`/api/skills/${aliceSkill.id}/share-candidates`)
    .set('X-Test-User', 'alice')
    .expect(200);
  expect(candidates.body.data).toEqual(['admin', 'bob', 'carol']);
  expect(candidates.body.userGroups).toEqual(['builders', 'editors', 'viewers']);
  await request(server)
    .get(`/api/skills/${aliceSkill.id}/share-candidates`)
    .set('X-Test-User', 'bob')
    .expect(404);

  // Alice publishes to her own group as group-shared with bob and editors.
  const updated = (
    await request(server)
      .put(`/api/skills/${aliceSkill.id}`)
      .set('X-Test-User', 'alice')
      .send({
        enabled: true,
        global: false,
        groupIds: [aliceGroupId],
        visibility: 'group',
        sharedWithUsers: ['bob'],
        sharedWithUserGroups: ['editors'],
      })
      .expect(200)
  ).body.data;
  expect(updated).toMatchObject({
    owner: 'alice',
    visibility: 'group',
    sharedWithUsers: ['bob'],
    sharedWithUserGroups: ['editors'],
    enabled: true,
    groupIds: [aliceGroupId],
  });

  // Bob can now see & preview the Skill, but cannot mutate or delete it.
  const bobList = (await request(server).get('/api/skills').set('X-Test-User', 'bob').expect(200))
    .body.data;
  expect(bobList).toHaveLength(1);
  expect(bobList[0].sharedWithUsers).toBeUndefined();
  expect(bobList[0].sharedWithUserGroups).toBeUndefined();
  await request(server)
    .get(`/api/skills/${aliceSkill.id}/file`)
    .query({ path: 'SKILL.md' })
    .set('X-Test-User', 'bob')
    .expect(200);
  await request(server)
    .put(`/api/skills/${aliceSkill.id}`)
    .set('X-Test-User', 'bob')
    .send({ enabled: false, global: false, groupIds: [] })
    .expect(403);
  await request(server)
    .delete(`/api/skills/${aliceSkill.id}`)
    .set('X-Test-User', 'bob')
    .expect(403);

  // Bob can link Alice's visible Skill into Bob's own group, but not into Alice's group.
  await request(server)
    .patch(`/api/groups/${aliceGroupId}/skills`)
    .set('X-Test-User', 'bob')
    .send({ add: [], remove: [aliceSkill.id] })
    .expect(403);
  await request(server)
    .patch(`/api/groups/${bobGroupId}/skills`)
    .set('X-Test-User', 'bob')
    .send({ add: [aliceSkill.id], remove: [] })
    .expect(200);

  // Alice does not see Bob's private group ID, and editing Alice's Skill preserves Bob's link.
  const aliceList = (
    await request(server).get('/api/skills').set('X-Test-User', 'alice').expect(200)
  ).body.data;
  expect(aliceList[0].groupIds).toEqual([aliceGroupId]);

  await request(server)
    .put(`/api/skills/${aliceSkill.id}`)
    .set('X-Test-User', 'alice')
    .send({
      enabled: true,
      global: false,
      groupIds: [aliceGroupId, aliceToolsGroupId],
      visibility: 'group',
      sharedWithUsers: ['bob'],
      sharedWithUserGroups: ['editors'],
    })
    .expect(200);

  const adminList = (
    await request(server).get('/api/skills').set('X-Test-User', 'admin').expect(200)
  ).body.data;
  expect(adminList[0].groupIds.sort()).toEqual(
    [aliceGroupId, aliceToolsGroupId, bobGroupId].sort(),
  );
});

it('grants group publications to authorized callers regardless of Skill visibility', async () => {
  await setAllowUserImport(true).expect(200);
  const aliceSkill = (await importAs('alice', 'alice-private-skill').expect(201)).body.data;
  const skillUri = aliceSkill.files.find((f: { path: string }) => f.path === 'SKILL.md').uri;

  // Alice publishes her private Skill to her public native + tools groups.
  await request(server)
    .put(`/api/skills/${aliceSkill.id}`)
    .set('X-Test-User', 'alice')
    .send({ enabled: true, global: false, groupIds: [aliceGroupId, aliceToolsGroupId] })
    .expect(200);

  // Alice sees it on both native and tools routes.
  expect(
    (await rpcModern('skills/list', {}, '/mcp/alice-native', aliceToken).expect(200)).body.result
      .skills,
  ).toHaveLength(1);
  const aliceTools = await legacyToolsCall('/mcp/alice-tools', aliceToken, 'tools/list');
  expect(aliceTools.result.tools.map((t: { name: string }) => t.name)).toContain(
    'mcphub_list_skills',
  );

  // Bob and Carol are authorized for Alice's public group, so the publication itself
  // grants the read even though the Skill stays private (#1673).
  expect(
    (await rpcModern('skills/list', {}, '/mcp/alice-native', bobToken).expect(200)).body.result
      .skills,
  ).toHaveLength(1);
  expect(
    (await rpcModern('skills/get', { uri: skillUri }, '/mcp/alice-native', bobToken).expect(200))
      .body.result.skill.uri,
  ).toBe(skillUri);
  const bobTools = await legacyToolsCall('/mcp/alice-tools', bobToken, 'tools/list');
  expect(bobTools.result.tools.map((t: { name: string }) => t.name)).toContain(
    'mcphub_list_skills',
  );
  expect(
    (await rpcModern('skills/list', {}, '/mcp/alice-native', carolToken).expect(200)).body.result
      .skills,
  ).toHaveLength(1);

  // System key keeps its configured scope on the public group.
  expect(
    (await rpcModern('skills/list', {}, '/mcp/alice-native', systemToken).expect(200)).body.result
      .skills,
  ).toHaveLength(1);

  // Group authorization still gates: Bob's private group is closed to Alice.
  await rpcModern('skills/list', {}, `/mcp/${bobGroupId}`, aliceToken).expect(403);

  // Access obtained through Alice's group does not let Bob republish into his own group.
  await request(server)
    .patch(`/api/groups/${bobGroupId}/skills`)
    .set('X-Test-User', 'bob')
    .send({ add: [aliceSkill.id], remove: [] })
    .expect(400);

  // Global endpoint respects Skill visibility for user-authenticated requests, while system key & admin see it.
  const adminSkill = (await importAs('admin', 'admin-global-skill').expect(201)).body.data;
  await request(server)
    .put(`/api/skills/${adminSkill.id}`)
    .set('X-Test-User', 'admin')
    .send({ enabled: true, global: true, groupIds: [] })
    .expect(200);
  expect((await rpcModern('skills/list', {}, '/mcp', systemToken).expect(200)).body.result.skills).toHaveLength(1);
  expect((await rpcModern('skills/list', {}, '/mcp', adminToken).expect(200)).body.result.skills).toHaveLength(1);
  expect((await rpcModern('skills/list', {}, '/mcp', bobToken).expect(200)).body.result.skills).toEqual([]);
  const systemSmartTools = await legacyToolsCall('/mcp/$smart', systemToken, 'tools/list');
  expect(systemSmartTools.result.tools.map((t: { name: string }) => t.name)).toContain(
    'mcphub_list_skills',
  );
  const bobSmartTools = await legacyToolsCall('/mcp/$smart', bobToken, 'tools/list');
  expect(bobSmartTools.result.tools.map((t: { name: string }) => t.name)).not.toContain(
    'mcphub_list_skills',
  );
  const serverScopedTools = await legacyToolsCall('/mcp', serverScopedToken, 'tools/list');
  expect(serverScopedTools.result.tools.map((t: { name: string }) => t.name)).not.toContain(
    'mcphub_list_skills',
  );
});

it('migrates existing Skills without owner/visibility as admin-owned private while keeping publication', async () => {
  const skillDir = path.join(directory, 'data', 'skills', 'legacy-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  const skillMd = Buffer.from('---\nname: legacy-skill\ndescription: Existing skill\n---\nBody\n');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillMd);
  const legacyId = '66666666-6666-4666-8666-666666666666';
  const uri = `skill://mcphub/${legacyId}/legacy-skill/SKILL.md`;
  fs.writeFileSync(
    path.join(skillDir, '.mcphub.json'),
    JSON.stringify({
      skill: {
        id: legacyId,
        name: 'legacy-skill',
        description: 'Existing skill',
        source: { type: 'directory', name: 'legacy-skill' },
        enabled: true,
        global: false,
        groupIds: [sharedTeamGroupId],
        version: 'v1',
        files: [{ path: 'SKILL.md', uri, digest: 'sha256:00', size: skillMd.length }],
      },
      entries: [
        { uri, frontmatter: { name: 'legacy-skill', description: 'Existing skill' } },
      ],
    }),
  );

  const adminSkills = (
    await request(server).get('/api/skills').set('X-Test-User', 'admin').expect(200)
  ).body.data;
  expect(adminSkills).toHaveLength(1);
  expect(adminSkills[0]).toMatchObject({
    id: legacyId,
    owner: 'admin',
    visibility: 'private',
    enabled: true,
    global: false,
    groupIds: [sharedTeamGroupId],
  });

  // Non-admin does not see the migrated private Skill in the catalog, but reads it
  // through the group it is published to (#1673).
  expect((await request(server).get('/api/skills').set('X-Test-User', 'bob').expect(200)).body.data).toEqual([]);
  expect(
    (await rpcModern('skills/list', {}, `/mcp/${sharedTeamGroupId}`, bobToken).expect(200)).body
      .result.skills,
  ).toHaveLength(1);
  expect(
    (await rpcModern('skills/list', {}, `/mcp/${sharedTeamGroupId}`, adminToken).expect(200)).body
      .result.skills,
  ).toHaveLength(1);
});

it('removes deleted users from Skill sharedWithUsers and reserves usernames referenced by Skills', async () => {
  await setAllowUserImport(true).expect(200);
  const daveSkill = (await importAs('dave', 'dave-only-skill').expect(201)).body.data;
  expect(await isRegistrationUsernameReserved('dave')).toBe(true);
  expect(await isRegistrationUsernameReserved('unused-name')).toBe(false);
  await request(server).delete(`/api/skills/${daveSkill.id}`).set('X-Test-User', 'dave').expect(200);
  expect(await isRegistrationUsernameReserved('dave')).toBe(false);

  const aliceSkill = (await importAs('alice', 'alice-shared').expect(201)).body.data;
  await request(server)
    .put(`/api/skills/${aliceSkill.id}`)
    .set('X-Test-User', 'alice')
    .send({
      enabled: true,
      global: false,
      groupIds: [aliceGroupId],
      visibility: 'group',
      sharedWithUsers: ['bob'],
    })
    .expect(200);

  expect(await isRegistrationUsernameReserved('alice')).toBe(true);
  expect(await isRegistrationUsernameReserved('bob')).toBe(true);

  await deleteUser('bob', { username: 'admin', isAdmin: true });
  const afterDelete = (
    await request(server).get('/api/skills').set('X-Test-User', 'admin').expect(200)
  ).body.data;
  expect(afterDelete[0].sharedWithUsers ?? []).toEqual([]);
});
