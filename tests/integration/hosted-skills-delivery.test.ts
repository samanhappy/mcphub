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
  importHostedSkill,
  publishHostedSkill,
  updateGroupHostedSkills,
  uploadSkillDirectory,
} from '../../src/controllers/hostedSkillController.js';
import { createNewGroup, updateExistingGroup } from '../../src/controllers/groupController.js';
import { requireAdminMiddleware } from '../../src/utils/requireAdmin.js';
import {
  authenticatedRouteRateLimiter,
  mcpConnectionRateLimiter,
} from '../../src/utils/rateLimit.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { mcpEventBus } from '../../src/services/mcpEventBus.js';
import type { GroupSkillChanges } from '../../src/types/hostedSkill.js';

const app = express();
let server: ReturnType<typeof app.listen>;
app.use(express.json());
app.post('/mcp/:group(.*)?', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
app.use('/api', authenticatedRouteRateLimiter, (req, _res, next) => {
  const user = { username: 'admin', isAdmin: req.get('X-Test-Admin') === 'yes' };
  Object.assign(req, { user });
  UserContextService.getInstance().runWithContext(() => next(), user);
});
app.post('/api/skills', requireAdminMiddleware, uploadSkillDirectory, importHostedSkill);
app.put('/api/skills/:id', requireAdminMiddleware, publishHostedSkill);
app.delete('/api/skills/:id', requireAdminMiddleware, deleteHostedSkill);
app.post('/api/groups', createNewGroup);
app.put('/api/groups/:id', updateExistingGroup);
app.patch('/api/groups/:id/skills', requireAdminMiddleware, updateGroupHostedSkills);

const nativeGroupId = '11111111-1111-4111-8111-111111111111';
const toolsGroupId = '22222222-2222-4222-8222-222222222222';
const bothGroupId = '33333333-3333-4333-8333-333333333333';
const emptyToolsGroupId = '44444444-4444-4444-8444-444444444444';
const publicToken = 'public-key';

const parseMcpResponse = (res: request.Response) => {
  if (res.body && Object.keys(res.body).length > 0) return res.body;
  const lines = res.text.split('\ndata: ');
  return JSON.parse(lines[lines.length - 1]);
};

const rpcModern = (
  method: string,
  params: Record<string, unknown> = {},
  endpoint = '/mcp/tools-group',
  clientCapabilities: Record<string, unknown> = {},
) =>
  request(server)
    .post(endpoint)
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
          'io.modelcontextprotocol/clientInfo': { name: 'modern-client', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': clientCapabilities,
        },
      },
    });

const legacySession = async (endpoint: string, capabilities: Record<string, unknown> = {}) => {
  const initRes = await request(server)
    .post(endpoint)
    .set('Authorization', `Bearer ${publicToken}`)
    .set('Accept', 'application/json, text/event-stream')
    .send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities,
        clientInfo: { name: 'legacy-client', version: '1' },
      },
    })
    .expect(200);
  const sessionId = initRes.headers['mcp-session-id'];
  const initBody = parseMcpResponse(initRes);
  const call = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await request(server)
      .post(endpoint)
      .set('Authorization', `Bearer ${publicToken}`)
      .set('Accept', 'application/json, text/event-stream')
      .set('mcp-session-id', sessionId)
      .send({ jsonrpc: '2.0', id: 2, method, params })
      .expect(200);
    return parseMcpResponse(res);
  };
  return { sessionId, initBody, call };
};

const importSkill = async (dir: string, files: Array<[string, Buffer]>) => {
  const payload = Buffer.from(
    JSON.stringify({
      directory: dir,
      files: files.map(([filePath, bytes]) => ({
        path: filePath,
        base64: bytes.toString('base64'),
      })),
    }),
  );
  const res = await request(server)
    .post('/api/skills')
    .set('X-Test-Admin', 'yes')
    .attach('directory', payload, 'skill.json')
    .expect(201);
  return res.body.data;
};

const publishSkill = async (id: string, groupIds: string[], enabled = true) => {
  await request(server)
    .put(`/api/skills/${id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled, global: false, groupIds })
    .expect(200);
};

let directory: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-skills-delivery-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  fs.writeFileSync(
    process.env.MCPHUB_SETTING_PATH,
    JSON.stringify({
      mcpServers: {},
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
      groups: [
        {
          id: nativeGroupId,
          name: 'native-group',
          owner: 'admin',
          visibility: 'public',
          servers: [],
        },
        {
          id: toolsGroupId,
          name: 'tools-group',
          owner: 'admin',
          visibility: 'public',
          skillsDelivery: 'tools',
          servers: [],
        },
        {
          id: bothGroupId,
          name: 'both-group',
          owner: 'admin',
          visibility: 'public',
          skillsDelivery: 'both',
          servers: [],
        },
        {
          id: emptyToolsGroupId,
          name: 'empty-tools-group',
          owner: 'admin',
          visibility: 'public',
          skillsDelivery: 'tools',
          servers: [],
        },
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
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(path.join(directory, 'data'), { recursive: true, force: true });
});

it('serves skills via MCP tools on tools/both groups, pages multibyte text & binary, and isolates native/other-group skills', async () => {
  const guideText = '你好🚀世界-line1\n你好🚀世界-line2\n';
  const binaryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
  const mainSkill = await importSkill('team-guide', [
    [
      'SKILL.md',
      Buffer.from('---\nname: team-guide\ndescription: Team workflow guide\n---\nFollow these steps.\n'),
    ],
    ['references/guide.txt', Buffer.from(guideText, 'utf8')],
    ['assets/icon.bin', binaryBytes],
  ]);
  const secretSkill = await importSkill('secret-skill', [
    [
      'SKILL.md',
      Buffer.from('---\nname: secret-skill\ndescription: Secret skill\n---\nTop secret.\n'),
    ],
  ]);
  await publishSkill(mainSkill.id, [nativeGroupId, toolsGroupId, bothGroupId], true);
  await publishSkill(secretSkill.id, [nativeGroupId], true);

  const smart = await legacySession('/mcp/$smart/tools-group');
  const smartTools = await smart.call('tools/list');
  expect(smartTools.result.tools.map((tool: { name: string }) => tool.name)).toEqual(
    expect.arrayContaining(['mcphub_list_skills', 'mcphub_get_skill', 'mcphub_get_skill_file']),
  );

  // 1. Native group: 2025-11-25 client sees NO skill tools and NO skill instruction line
  const nativeLegacy = await legacySession('/mcp/native-group');
  expect(nativeLegacy.initBody.result.instructions ?? '').not.toContain('mcphub_list_skills');
  const nativeTools = await nativeLegacy.call('tools/list');
  expect(nativeTools.result.tools.map((t: any) => t.name)).not.toContain('mcphub_list_skills');

  // 2. Empty tools group (no published skills): no skill tools listed
  const emptyLegacy = await legacySession('/mcp/empty-tools-group');
  expect(emptyLegacy.initBody.result.instructions ?? '').not.toContain('mcphub_list_skills');
  const emptyTools = await emptyLegacy.call('tools/list');
  expect(emptyTools.result.tools.map((t: any) => t.name)).not.toContain('mcphub_list_skills');

  // 3. Tools group: 2025-11-25 client gets instruction, lists, reads, pages text & reads binary
  const toolsLegacy = await legacySession('/mcp/tools-group');
  expect(toolsLegacy.initBody.result.instructions).toContain(
    'Skills are available: call mcphub_list_skills',
  );
  const toolsList = await toolsLegacy.call('tools/list');
  const toolNames = toolsList.result.tools.map((t: any) => t.name);
  expect(toolNames).toEqual(
    expect.arrayContaining(['mcphub_list_skills', 'mcphub_get_skill', 'mcphub_get_skill_file']),
  );
  for (const tool of toolsList.result.tools) {
    if (tool.name.startsWith('mcphub_')) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
  }

  const listCall = await toolsLegacy.call('tools/call', {
    name: 'mcphub_list_skills',
    arguments: {},
  });
  expect(listCall.result.isError).toBeUndefined();
  const listed = JSON.parse(listCall.result.content[0].text);
  expect(listed.skills).toHaveLength(1);
  expect(listed.skills[0]).toMatchObject({
    name: 'team-guide',
    description: 'Team workflow guide',
  });
  const skillUri = listed.skills[0].uri;

  const getCall = await toolsLegacy.call('tools/call', {
    name: 'mcphub_get_skill',
    arguments: { uri: skillUri },
  });
  const got = JSON.parse(getCall.result.content[0].text);
  expect(got.content).toContain('Follow these steps.');
  expect(got.files.map((f: any) => f.path)).toEqual([
    'SKILL.md',
    'assets/icon.bin',
    'references/guide.txt',
  ]);

  // Page through multibyte UTF-8 text without splitting surrogate pairs
  const page1Call = await toolsLegacy.call('tools/call', {
    name: 'mcphub_get_skill_file',
    arguments: { uri: skillUri, path: 'references/guide.txt', offset: 0, limit: 3 },
  });
  const page1 = JSON.parse(page1Call.result.content[0].text);
  expect(page1.hasMore).toBe(true);
  const page2Call = await toolsLegacy.call('tools/call', {
    name: 'mcphub_get_skill_file',
    arguments: {
      uri: skillUri,
      path: 'references/guide.txt',
      offset: page1.nextOffset,
      limit: 100,
    },
  });
  const page2 = JSON.parse(page2Call.result.content[0].text);
  expect(page2.hasMore).toBe(false);
  expect(page1.content + page2.content).toBe(guideText);

  // Read small binary as base64
  const binCall = await toolsLegacy.call('tools/call', {
    name: 'mcphub_get_skill_file',
    arguments: { name: 'team-guide', path: 'assets/icon.bin' },
  });
  const bin = JSON.parse(binCall.result.content[0].text);
  expect(bin.encoding).toBe('base64');
  expect(Buffer.from(bin.content, 'base64')).toEqual(binaryBytes);

  // Secret skill from another group is invisible even by guessing name
  const secretCall = await toolsLegacy.call('tools/call', {
    name: 'mcphub_get_skill',
    arguments: { name: 'secret-skill' },
  });
  expect(secretCall.result.isError).toBe(true);

  // 4. Tools group on 2026-07-28: native extension is NOT advertised
  const toolsDiscover = await rpcModern('server/discover', {}, '/mcp/tools-group').expect(200);
  expect(toolsDiscover.body.result.capabilities.extensions ?? {}).not.toHaveProperty([
    'io.modelcontextprotocol/skills',
  ]);

  // 5. Both group (Option C):
  // - 2025-11-25 client gets skill tools
  const bothLegacy = await legacySession('/mcp/both-group');
  const bothLegacyTools = await bothLegacy.call('tools/list');
  expect(bothLegacyTools.result.tools.map((t: any) => t.name)).toContain('mcphub_list_skills');

  // - 2026-07-28 client declaring io.modelcontextprotocol/skills NEVER gets skill tools
  const bothNativeTools = await rpcModern(
    'tools/list',
    {},
    '/mcp/both-group',
    { extensions: { 'io.modelcontextprotocol/skills': {} } },
  ).expect(200);
  expect(bothNativeTools.body.result.tools.map((t: any) => t.name)).not.toContain(
    'mcphub_list_skills',
  );
  const bothNativeList = await rpcModern(
    'skills/list',
    {},
    '/mcp/both-group',
    { extensions: { 'io.modelcontextprotocol/skills': {} } },
  ).expect(200);
  expect(bothNativeList.body.result.skills).toHaveLength(1);

  const legacyDeclaringSkills = await legacySession('/mcp/both-group', {
    extensions: { 'io.modelcontextprotocol/skills': {} },
  });
  expect(legacyDeclaringSkills.initBody.result.instructions).toContain('mcphub_list_skills');
  const legacyDeclaringTools = await legacyDeclaringSkills.call('tools/list');
  expect(legacyDeclaringTools.result.tools.map((tool: { name: string }) => tool.name)).toContain(
    'mcphub_list_skills',
  );

  await request(server)
    .put(`/api/groups/${bothGroupId}`)
    .set('X-Test-Admin', 'yes')
    .send({ skillsDelivery: 'off' })
    .expect(200);
  const offDiscover = await rpcModern('server/discover', {}, '/mcp/both-group').expect(200);
  expect(offDiscover.body.result.capabilities.extensions ?? {}).not.toHaveProperty([
    'io.modelcontextprotocol/skills',
  ]);
  const offTools = await legacyDeclaringSkills.call('tools/list');
  expect(offTools.result.tools).toHaveLength(0);
  const smartOffList = await rpcModern('skills/list', {}, '/mcp/$smart/both-group').expect(404);
  expect(smartOffList.body.error?.code).toBe(-32601);
  const offCall = await legacyDeclaringSkills.call('tools/call', {
    name: 'mcphub_list_skills',
    arguments: {},
  });
  expect(offCall.result.isError).toBe(true);

  await request(server)
    .put(`/api/groups/${bothGroupId}`)
    .set('X-Test-Admin', 'yes')
    .send({ skillsDelivery: 'both' })
    .expect(200);
  const restoredTools = await legacyDeclaringSkills.call('tools/list');
  expect(restoredTools.result.tools.map((tool: { name: string }) => tool.name)).toContain(
    'mcphub_list_skills',
  );

  const publishEvent = jest.spyOn(mcpEventBus, 'publish');
  await publishSkill(mainSkill.id, [nativeGroupId, toolsGroupId, bothGroupId], false);
  expect(publishEvent).toHaveBeenCalledWith({ kind: 'tools_list_changed' });
  publishEvent.mockClear();
  await publishSkill(mainSkill.id, [nativeGroupId, toolsGroupId, bothGroupId], false);
  expect(publishEvent).not.toHaveBeenCalled();

  await request(server)
    .delete(`/api/skills/${secretSkill.id}`)
    .set('X-Test-Admin', 'yes')
    .expect(200);
  expect(publishEvent).toHaveBeenCalledWith({ kind: 'tools_list_changed' });
});

it('updates only the specified Skill links and exposes the resulting selection over MCP', async () => {
  const importNamedSkill = (name: string) =>
    importSkill(name, [['SKILL.md', Buffer.from(`---\nname: ${name}\ndescription: Test\n---\nBody`)]]);
  const added = await importNamedSkill('added');
  const removed = await importNamedSkill('removed');
  const paused = await importNamedSkill('paused');
  const newlyImported = await importNamedSkill('newly-imported');
  expect(newlyImported).toMatchObject({ enabled: true, global: false, groupIds: [] });
  await publishSkill(added.id, [nativeGroupId]);
  await publishSkill(paused.id, [], false);
  await request(server)
    .put(`/api/skills/${removed.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: true, groupIds: [nativeGroupId, emptyToolsGroupId] })
    .expect(200);
  const update = (changes: GroupSkillChanges, admin = true, groupId = emptyToolsGroupId) =>
    request(server)
      .patch(`/api/groups/${groupId}/skills`)
      .set('X-Test-Admin', admin ? 'yes' : 'no')
      .send(changes);
  const changes = { add: [added.id, paused.id, newlyImported.id], remove: [removed.id] };
  await update(changes, false).expect(403);
  await update(changes, true, 'unknown').expect(404);
  await update({ ...changes, add: [added.id, removed.id] }).expect(400);
  await update({ ...changes, add: [added.id, 'unknown'] }).expect(400);
  const session = await legacySession('/mcp/empty-tools-group');
  const list = () => session.call('tools/call', { name: 'mcphub_list_skills', arguments: {} });
  expect((await list()).result.structuredContent.skills).toEqual([
    expect.objectContaining({ name: 'removed' }),
  ]);
  const publishEvent = jest.spyOn(mcpEventBus, 'publish').mockClear();
  try {
    const result = await update(changes).expect(200);
    expect(result.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: added.id, groupIds: [nativeGroupId, emptyToolsGroupId] }),
        expect.objectContaining({
          id: removed.id,
          global: true,
          enabled: true,
          groupIds: [nativeGroupId],
        }),
        expect.objectContaining({ id: paused.id, enabled: false, groupIds: [emptyToolsGroupId] }),
        expect.objectContaining({
          id: newlyImported.id,
          enabled: true,
          groupIds: [emptyToolsGroupId],
        }),
      ]),
    );
    expect(publishEvent).toHaveBeenCalledTimes(1);
    const listedSkills = (await list()).result.structuredContent.skills;
    expect(listedSkills).toHaveLength(2);
    expect(listedSkills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'added' }),
        expect.objectContaining({ name: 'newly-imported' }),
      ]),
    );
    publishEvent.mockClear();
    await update(changes).expect(200);
    expect(publishEvent).not.toHaveBeenCalled();
    await update({ add: [], remove: [added.id, paused.id, newlyImported.id] }).expect(200);
  } finally {
    publishEvent.mockRestore();
  }
});

it('exposes globally published Skills as MCP tools on the global routes', async () => {
  const globalSkill = await importSkill('global-guide', [
    [
      'SKILL.md',
      Buffer.from('---\nname: global-guide\ndescription: Global guide\n---\nGlobal body.\n'),
    ],
    ['references/notes.txt', Buffer.from('Global notes.\n')],
  ]);
  const groupSkill = await importSkill('group-only', [
    [
      'SKILL.md',
      Buffer.from('---\nname: group-only\ndescription: Group only\n---\nGroup body.\n'),
    ],
  ]);
  await request(server)
    .put(`/api/skills/${globalSkill.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: true, groupIds: [] })
    .expect(200);
  await publishSkill(groupSkill.id, [nativeGroupId, toolsGroupId], true);

  const skillUri = globalSkill.files.find((f: { path: string }) => f.path === 'SKILL.md').uri;
  const groupSkillUri = groupSkill.files.find((f: { path: string }) => f.path === 'SKILL.md').uri;
  for (const endpoint of ['/mcp/$smart', '/mcp']) {
    const legacy = await legacySession(endpoint);
    expect(legacy.initBody.result.instructions).toContain(
      'Skills are available: call mcphub_list_skills',
    );
    const tools = await legacy.call('tools/list');
    expect(tools.result.tools.map((t: any) => t.name)).toEqual(
      expect.arrayContaining(['mcphub_list_skills', 'mcphub_get_skill', 'mcphub_get_skill_file']),
    );

    const listCall = await legacy.call('tools/call', {
      name: 'mcphub_list_skills',
      arguments: {},
    });
    expect(listCall.result.isError).toBeUndefined();
    const listed = listCall.result.structuredContent;
    expect(listed.skills).toEqual([
      expect.objectContaining({ name: 'global-guide', uri: skillUri }),
    ]);

    const modernTools = await rpcModern('tools/list', {}, endpoint).expect(200);
    expect(modernTools.body.result.tools.map((t: any) => t.name)).toEqual(
      expect.arrayContaining(['mcphub_list_skills', 'mcphub_get_skill', 'mcphub_get_skill_file']),
    );

    const getCall = await legacy.call('tools/call', {
      name: 'mcphub_get_skill',
      arguments: { uri: skillUri },
    });
    expect(getCall.result.structuredContent.content).toContain('Global body.');
    const fileCall = await legacy.call('tools/call', {
      name: 'mcphub_get_skill_file',
      arguments: { uri: skillUri, path: 'references/notes.txt' },
    });
    expect(fileCall.result.structuredContent.content).toBe('Global notes.\n');

    const groupCall = await legacy.call('tools/call', {
      name: 'mcphub_get_skill',
      arguments: { name: 'group-only' },
    });
    expect(groupCall.result.isError).toBe(true);
    const groupUriCall = await legacy.call('tools/call', {
      name: 'mcphub_get_skill',
      arguments: { uri: groupSkillUri },
    });
    expect(groupUriCall.result.isError).toBe(true);
    const groupFileCall = await legacy.call('tools/call', {
      name: 'mcphub_get_skill_file',
      arguments: { uri: groupSkillUri },
    });
    expect(groupFileCall.result.isError).toBe(true);
  }

  const unknownLegacy = await legacySession('/mcp/$smart/nope');
  const unknownTools = await unknownLegacy.call('tools/list');
  expect(unknownTools.result.tools.map((t: any) => t.name)).not.toContain('mcphub_list_skills');

  // Native-capable clients keep using the Skills extension without duplicate tools.
  const nativeCapabilities = { extensions: { 'io.modelcontextprotocol/skills': {} } };
  for (const endpoint of ['/mcp/$smart', '/mcp']) {
    const nativeTools = await rpcModern(
      'tools/list',
      {},
      endpoint,
      nativeCapabilities,
    ).expect(200);
    expect(nativeTools.body.result.tools.map((t: any) => t.name)).not.toContain(
      'mcphub_list_skills',
    );
    const nativeList = await rpcModern(
      'skills/list',
      {},
      endpoint,
      nativeCapabilities,
    ).expect(200);
    expect(nativeList.body.result.skills).toEqual([
      expect.objectContaining({
        uri: skillUri,
        frontmatter: expect.objectContaining({ name: 'global-guide' }),
      }),
    ]);
  }

  await publishSkill(globalSkill.id, [], false);
  const emptyGlobal = await legacySession('/mcp/$smart');
  expect(emptyGlobal.initBody.result.instructions ?? '').not.toContain(
    'Skills are available: call mcphub_list_skills',
  );
  const emptyGlobalTools = await emptyGlobal.call('tools/list');
  expect(emptyGlobalTools.result.tools.map((t: any) => t.name)).not.toContain(
    'mcphub_list_skills',
  );
});

it('keeps global MCP sessions usable when the Skills store is unreadable', async () => {
  const catalog = await import('../../src/services/hostedSkillCatalog.js');
  const list = jest.spyOn(catalog, 'listSkillSnapshots').mockImplementation(() => {
    throw Object.assign(new Error('Skills directory is unreadable'), { code: 'EACCES' });
  });
  const session = await legacySession('/mcp/$smart');
  expect(session.initBody.result.instructions ?? '').not.toContain('mcphub_list_skills');
  const response = await session.call('tools/list');
  expect(response.result.tools.map((tool: { name: string }) => tool.name)).not.toContain(
    'mcphub_list_skills',
  );
  expect(list).toHaveBeenCalled();
});

it('validates skillsDelivery on group create and update APIs', async () => {
  await request(server)
    .post('/api/groups')
    .set('X-Test-Admin', 'yes')
    .send({ name: 'invalid-delivery', skillsDelivery: 'invalid' })
    .expect(400);

  const created = await request(server)
    .post('/api/groups')
    .set('X-Test-Admin', 'yes')
    .send({ name: 'valid-delivery', skillsDelivery: 'both' })
    .expect(201);
  expect(created.body.data.skillsDelivery).toBe('both');

  await request(server)
    .put(`/api/groups/${created.body.data.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ skillsDelivery: 'bad' })
    .expect(400);

  const updated = await request(server)
    .put(`/api/groups/${created.body.data.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ skillsDelivery: 'tools' })
    .expect(200);
  expect(updated.body.data.skillsDelivery).toBe('tools');
});
