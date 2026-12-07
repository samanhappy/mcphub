jest.mock('openid-client', () => ({}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { closeModernMcpHandler, handleMcpPostRequest } from '../../src/services/sseService.js';
import {
  importHostedSkill,
  publishHostedSkill,
  uploadSkillDirectory,
} from '../../src/controllers/hostedSkillController.js';
import { requireAdminMiddleware } from '../../src/utils/requireAdmin.js';
import {
  authenticatedRouteRateLimiter,
  mcpConnectionRateLimiter,
} from '../../src/utils/rateLimit.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { UserContextService } from '../../src/services/userContextService.js';

const groupA = '11111111-1111-4111-8111-111111111111';
const groupB = '22222222-2222-4222-8222-222222222222';
const groupC = '33333333-3333-4333-8333-333333333333';
const groupD = '44444444-4444-4444-8444-444444444444';
const groupRouteA = '/mcp/private-a';
const groupRouteB = '/mcp/private-b';
const groupRouteC = '/mcp/public-c';
const groupRouteD = '/mcp/excluded-d';

const tokens = {
  all: 'sys-all-key',
  groups: 'sys-groups-key',
  servers: 'sys-servers-key',
  customGroup: 'sys-custom-group-key',
  customServers: 'sys-custom-servers-key',
  customOther: 'sys-custom-other-key',
  exclude: 'sys-exclude-key',
  other: 'sys-other-group-key',
  alice: 'alice-user-key',
  bob: 'bob-user-key',
};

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

const parseMcpResponse = (res: request.Response) => {
  if (res.body && Object.keys(res.body).length > 0) return res.body;
  const lines = res.text.split('\ndata: ');
  return JSON.parse(lines[lines.length - 1]);
};

const rpcModern = (
  method: string,
  params: Record<string, unknown> = {},
  endpoint = groupRouteA,
  token = tokens.groups,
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
          'io.modelcontextprotocol/clientInfo': { name: 'publication-test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });

const legacyCall = async (endpoint: string, token: string, method: string, params = {}) => {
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
  const res = await request(server)
    .post(endpoint)
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', 'application/json, text/event-stream')
    .set('mcp-session-id', initRes.headers['mcp-session-id'])
    .send({ jsonrpc: '2.0', id: 2, method, params })
    .expect(200);
  return parseMcpResponse(res);
};

const listSkills = async (endpoint: string, token: string) =>
  (await rpcModern('skills/list', {}, endpoint, token).expect(200)).body.result.skills;

const listPromptNames = async (endpoint: string, token: string) =>
  (await rpcModern('prompts/list', {}, endpoint, token).expect(200)).body.result.prompts.map(
    (prompt: { name: string }) => prompt.name,
  );

const listResourceUris = async (endpoint: string, token: string) =>
  (await rpcModern('resources/list', {}, endpoint, token).expect(200)).body.result.resources.map(
    (resource: { uri: string }) => resource.uri,
  );

const listToolNames = async (endpoint: string, token: string) =>
  (await legacyCall(endpoint, token, 'tools/list')).result.tools.map(
    (tool: { name: string }) => tool.name,
  );

let directory: string;
let skillUri: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-group-publication-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  fs.writeFileSync(
    process.env.MCPHUB_SETTING_PATH,
    JSON.stringify({
      mcpServers: {
        'srv-a': { type: 'stdio', command: 'node', args: ['-e', ''] },
        'srv-b': { type: 'stdio', command: 'node', args: ['-e', ''] },
      },
      users: [
        { username: 'admin', password: 'unused', isAdmin: true },
        { username: 'alice', password: 'unused', isAdmin: false },
        { username: 'bob', password: 'unused', isAdmin: false },
      ],
      groups: [
        {
          id: groupA,
          name: 'private-a',
          owner: 'alice',
          visibility: 'private',
          skillsDelivery: 'both',
          servers: ['srv-a'],
        },
        {
          id: groupB,
          name: 'private-b',
          owner: 'bob',
          visibility: 'private',
          skillsDelivery: 'both',
          servers: ['srv-a'],
        },
        {
          id: groupC,
          name: 'public-c',
          owner: 'alice',
          visibility: 'public',
          skillsDelivery: 'both',
          servers: ['srv-a'],
        },
        {
          id: groupD,
          name: 'excluded-d',
          owner: 'bob',
          visibility: 'private',
          skillsDelivery: 'both',
          servers: ['srv-b'],
        },
      ],
      prompts: [
        {
          id: 'prompt-a',
          name: 'group_prompt',
          template: 'Group prompt body',
          groupIds: [groupA],
          enabled: true,
        },
        {
          id: 'prompt-c',
          name: 'public_group_prompt',
          template: 'Public group prompt body',
          groupIds: [groupC],
          enabled: true,
        },
        {
          id: 'prompt-global',
          name: 'global_prompt',
          template: 'Global prompt body',
          enabled: true,
        },
      ],
      resources: [
        {
          id: 'resource-a',
          uri: 'mcphub://group-resource',
          name: 'Group resource',
          content: 'Group resource body',
          groupIds: [groupA],
          enabled: true,
        },
      ],
      bearerKeys: [
        { id: 'sys-all', name: 'sys-all', token: tokens.all, kind: 'system', enabled: true, accessType: 'all' },
        {
          id: 'sys-groups',
          name: 'sys-groups',
          token: tokens.groups,
          kind: 'system',
          enabled: true,
          accessType: 'groups',
          allowedGroups: ['private-a', 'public-c'],
        },
        {
          id: 'sys-servers',
          name: 'sys-servers',
          token: tokens.servers,
          kind: 'system',
          enabled: true,
          accessType: 'servers',
          allowedServers: ['srv-a'],
        },
        {
          id: 'sys-custom-group',
          name: 'sys-custom-group',
          token: tokens.customGroup,
          kind: 'system',
          enabled: true,
          accessType: 'custom',
          allowedGroups: [groupA],
        },
        {
          id: 'sys-custom-servers',
          name: 'sys-custom-servers',
          token: tokens.customServers,
          kind: 'system',
          enabled: true,
          accessType: 'custom',
          allowedServers: ['srv-a'],
        },
        {
          id: 'sys-custom-other',
          name: 'sys-custom-other',
          token: tokens.customOther,
          kind: 'system',
          enabled: true,
          accessType: 'custom',
          allowedGroups: [groupB],
          allowedServers: ['srv-a'],
        },
        {
          id: 'sys-exclude',
          name: 'sys-exclude',
          token: tokens.exclude,
          kind: 'system',
          enabled: true,
          accessType: 'exclude',
          excludedGroups: ['excluded-d'],
        },
        {
          id: 'sys-other',
          name: 'sys-other',
          token: tokens.other,
          kind: 'system',
          enabled: true,
          accessType: 'groups',
          allowedGroups: ['private-b'],
        },
        { id: 'alice-key', name: 'alice-key', token: tokens.alice, kind: 'user', owner: 'alice', enabled: true, accessType: 'all' },
        { id: 'bob-key', name: 'bob-key', token: tokens.bob, kind: 'user', owner: 'bob', enabled: true, accessType: 'all' },
      ],
      systemConfig: {
        routing: { enableBearerAuth: true, enableGlobalRoute: true },
        oauthServer: { enabled: false },
      },
    }),
  );
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  jest.spyOn(process, 'cwd').mockReturnValue(directory);

  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });

  // An admin-owned Skill stays private and is published only to groups A and C.
  const created = (
    await request(server)
      .post('/api/skills')
      .set('X-Test-Admin', 'yes')
      .attach(
        'directory',
        Buffer.from(
          JSON.stringify({
            directory: 'group-guide',
            files: [
              {
                path: 'SKILL.md',
                base64: Buffer.from(
                  '---\nname: group-guide\ndescription: Group guide\n---\nFollow the group guide.\n',
                ).toString('base64'),
              },
            ],
          }),
        ),
        'skill.json',
      )
      .expect(201)
  ).body.data;
  await request(server)
    .put(`/api/skills/${created.id}`)
    .set('X-Test-Admin', 'yes')
    .send({ enabled: true, global: false, groupIds: [groupA, groupC] })
    .expect(200);
  skillUri = created.files.find((file: { path: string }) => file.path === 'SKILL.md').uri;
});

afterAll(async () => {
  jest.restoreAllMocks();
  await closeModernMcpHandler();
  if (server) {
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  fs.rmSync(directory, { recursive: true, force: true });
  if (previousPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = previousPath;
});

it('serves a private group publication to system keys that name the group', async () => {
  for (const token of [tokens.groups, tokens.all, tokens.customGroup]) {
    expect(await listSkills(groupRouteA, token)).toHaveLength(1);
    expect(
      (await rpcModern('skills/get', { uri: skillUri }, groupRouteA, token).expect(200)).body.result
        .skill.uri,
    ).toBe(skillUri);
    expect(await listToolNames(groupRouteA, token)).toContain('mcphub_list_skills');
    expect(await listPromptNames(groupRouteA, token)).toContain('group_prompt');
    expect(await listResourceUris(groupRouteA, token)).toContain('mcphub://group-resource');
  }
});

it('keeps group publications out of reach for server-containment grants', async () => {
  for (const token of [tokens.servers, tokens.customServers]) {
    expect(await listSkills(groupRouteA, token)).toEqual([]);
    expect((await rpcModern('skills/get', { uri: skillUri }, groupRouteA, token).expect(200)).body
      .error.code).toBe(-32602);
    expect(await listToolNames(groupRouteA, token)).not.toContain('mcphub_list_skills');
    expect(await listPromptNames(groupRouteA, token)).not.toContain('group_prompt');
    expect(await listResourceUris(groupRouteA, token)).not.toContain('mcphub://group-resource');
    // Content that is not published to the group stays available on the validated route.
    expect(await listPromptNames(groupRouteA, token)).toContain('global_prompt');
  }
});

it('requires a grant on the group itself even when the group is public', async () => {
  // A public group admits every caller to the route, so this isolates the group grant
  // from the group visibility rule.
  for (const token of [tokens.all, tokens.groups]) {
    expect(await listSkills(groupRouteC, token)).toHaveLength(1);
    expect(await listPromptNames(groupRouteC, token)).toContain('public_group_prompt');
  }
  for (const token of [tokens.servers, tokens.customServers]) {
    expect(await listSkills(groupRouteC, token)).toEqual([]);
    expect((await rpcModern('skills/get', { uri: skillUri }, groupRouteC, token).expect(200)).body
      .error.code).toBe(-32602);
    expect(await listToolNames(groupRouteC, token)).not.toContain('mcphub_list_skills');
    expect(await listPromptNames(groupRouteC, token)).not.toContain('public_group_prompt');
    expect(await listPromptNames(groupRouteC, token)).toContain('global_prompt');
  }
});

it('serves the group publication to a user authorized for the group and denies everyone else', async () => {
  expect(await listSkills(groupRouteA, tokens.alice)).toHaveLength(1);
  expect(await listPromptNames(groupRouteA, tokens.alice)).toContain('group_prompt');

  // Bob owns another private group and holds no access to group A.
  await rpcModern('skills/list', {}, groupRouteA, tokens.bob).expect(403);
  await rpcModern('skills/list', {}, groupRouteA, tokens.other).expect(401);
});

it('leaves visibility outside the publishing group unchanged', async () => {
  // The Skill is not global, so neither the shared endpoint nor another group serves it.
  expect(await listSkills('/mcp', tokens.all)).toEqual([]);
  expect(await listSkills(groupRouteB, tokens.bob)).toEqual([]);
  expect(await listPromptNames(groupRouteB, tokens.bob)).not.toContain('group_prompt');
  expect(await listResourceUris(groupRouteB, tokens.bob)).not.toContain('mcphub://group-resource');
});

it('keeps group publications out of reach when a custom key names only another group', async () => {
  // Full server containment admits the key to group A, but the key grants group B.
  expect(await listSkills(groupRouteA, tokens.customOther)).toEqual([]);
  expect(await listPromptNames(groupRouteA, tokens.customOther)).not.toContain('group_prompt');
  expect(await listPromptNames(groupRouteA, tokens.customOther)).toContain('global_prompt');
});

it('applies the same group grant on smart group routes', async () => {
  expect(await listSkills('/mcp/$smart/private-a', tokens.groups)).toHaveLength(1);
  expect(await listPromptNames('/mcp/$smart/private-a', tokens.groups)).toContain('group_prompt');
  for (const token of [tokens.servers, tokens.customServers, tokens.customOther]) {
    expect(await listSkills('/mcp/$smart/private-a', token)).toEqual([]);
    expect(await listPromptNames('/mcp/$smart/private-a', token)).not.toContain('group_prompt');
    expect(await listPromptNames('/mcp/$smart/private-a', token)).toContain('global_prompt');
  }
});

it('serves every non-excluded group to an exclude-scoped key', async () => {
  expect(await listSkills(groupRouteA, tokens.exclude)).toHaveLength(1);
  expect(await listPromptNames(groupRouteC, tokens.exclude)).toContain('public_group_prompt');
  // The excluded group is denied at the route, before publications are considered.
  await rpcModern('skills/list', {}, groupRouteD, tokens.exclude).expect(401);
});
