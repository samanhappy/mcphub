jest.mock('openid-client', () => ({}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createMcpHandler, Server as UpstreamServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { Client, SSEClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { getGroupDao, getServerDao, getSystemConfigDao, getUserDao } from '../../src/dao/index.js';
import { clearSettingsCache } from '../../src/config/index.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import {
  cleanupAllServers,
  getServerByName,
  initializeClientsFromSettings,
  initUpstreamServers,
  updateServerInfoVisibility,
} from '../../src/services/mcpService.js';
import {
  handleMcpPostRequest,
  handleSseConnection,
  handleSseMessage,
} from '../../src/services/sseService.js';
import { updateGroupServers, deleteGroup } from '../../src/services/groupService.js';
import { authorizationService } from '../../src/services/authorizationService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import type { IGroupServerConfig, McpSettings } from '../../src/types/index.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
  searchToolsByVector: jest.fn(async () => []),
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: jest.fn(async () => ({ enabled: false })),
}));

const teamId = '11111111-1111-4111-8111-111111111111';
const grantedId = '22222222-2222-4222-8222-222222222222';
const taskGroupId = '44444444-4444-4444-8444-444444444444';
const taskExtension = 'io.modelcontextprotocol/tasks';
const taskStates = new Map<string, string>();
const taskUpstream = createHttpServer(
  toNodeHandler(
    createMcpHandler(
      () => {
        const upstream = new UpstreamServer(
          { name: 'jobs', version: '1' },
          { capabilities: { tools: {}, extensions: { [taskExtension]: {} } } },
        );
        upstream.setRequestHandler('tools/list', async () => ({
          tools: [{ name: 'start', inputSchema: { type: 'object' } }],
          ttlMs: 60000,
        }));
        upstream.setRequestHandler('tools/call', async () => {
          if (!upstream.getClientCapabilities()?.extensions?.[taskExtension]) {
            return { content: [{ type: 'text', text: 'synchronous' }] };
          }
          const taskId = `upstream-${taskStates.size}`;
          taskStates.set(taskId, 'working');
          return {
            resultType: 'task',
            taskId,
            status: 'working',
            content: [],
            ttlMs: 60000,
          };
        });
        for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel'] as const) {
          upstream.setRequestHandler(
            method,
            { params: z.object({ taskId: z.string() }) },
            async ({ taskId }) => {
              if (!taskStates.has(taskId)) throw new Error('Unknown upstream task');
              if (method === 'tasks/get') return { taskId, status: taskStates.get(taskId) };
              if (method === 'tasks/cancel') taskStates.set(taskId, 'cancelled');
              else taskStates.set(taskId, 'completed');
              return {};
            },
          );
        }
        return upstream;
      },
      { legacy: 'reject' },
    ),
  ),
);
const fixture = path.resolve('tests/fixtures/credential-server.mjs');
const keys = {
  alice: 'alice-key',
  aliceGroup: 'alice-group-key',
  aliceServer: 'alice-server-key',
  bob: 'bob-key',
  carol: 'carol-key',
};

let directory: string;
let app: express.Express;
let server: HttpServer;
let baseUrl: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;

const initialServer = () => ({
  type: 'stdio' as const,
  command: process.execPath,
  args: [fixture],
  owner: 'admin',
  id: grantedId,
  visibility: 'group' as const,
  sharedWithUsers: ['carol'],
  sharedWithUserGroups: undefined,
  allowGroupGrants: true,
  env: { PERSONAL_KEY: 'full-shared' },
});

const initialGroup = () => ({
  id: teamId,
  name: 'team',
  owner: 'carol',
  visibility: 'group' as const,
  sharedWithUserGroups: ['readers'],
  sharedWithUsers: [] as string[],
  servers: [
    {
      name: 'granted',
      tools: ['identity'],
      prompts: 'all' as const,
      resources: 'all' as const,
      pinnedTools: ['identity'],
    },
  ] as IGroupServerConfig[],
});

const parseRpc = (res: request.Response) => {
  if (res.body && Object.keys(res.body).length > 0) return res.body;
  const lines = res.text.split('\ndata: ');
  return JSON.parse(lines[lines.length - 1]);
};

const rpc = (
  method: string,
  params: Record<string, unknown> = {},
  route = '/mcp/team',
  token = keys.alice,
  clientCapabilities: Record<string, unknown> = {},
) => {
  const name =
    method === 'tools/call'
      ? (params.name as string)
      : method === 'prompts/get'
        ? (params.name as string)
        : method === 'resources/read'
          ? (params.uri as string)
          : method.startsWith('tasks/')
            ? (params.taskId as string)
            : undefined;
  let req = request(app)
    .post(route)
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', 'application/json, text/event-stream')
    .set('MCP-Protocol-Version', '2026-07-28')
    .set('Mcp-Method', method);
  if (name) req = req.set('Mcp-Name', name);
  return req.send({
    jsonrpc: '2.0',
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'grant-test', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': clientCapabilities,
      },
    },
  });
};

const listTools = async (route = '/mcp/team', token = keys.alice) => {
  const res = await rpc('tools/list', {}, route, token).expect(200);
  const body = parseRpc(res);
  expect(body.error).toBeUndefined();
  return body.result.tools.map((tool: { name: string }) => tool.name) as string[];
};

beforeAll(async () => {
  await new Promise<void>((resolve) => taskUpstream.listen(0, '127.0.0.1', resolve));
  const taskPort = (taskUpstream.address() as { port: number }).port;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-group-grants-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  const settings: McpSettings = {
    users: [
      { username: 'admin', password: 'unused', isAdmin: true },
      { username: 'carol', password: 'unused' },
      { username: 'alice', password: 'unused', userGroups: ['readers'] },
      { username: 'bob', password: 'unused' },
    ],
    mcpServers: {
      granted: initialServer(),
      jobs: {
        type: 'streamable-http',
        url: `http://127.0.0.1:${taskPort}/mcp`,
        owner: 'admin',
        visibility: 'group',
        sharedWithUsers: ['carol'],
        allowGroupGrants: true,
      },
    },
    groups: [
      initialGroup(),
      {
        id: taskGroupId,
        name: 'task-group',
        owner: 'carol',
        visibility: 'group',
        sharedWithUserGroups: ['readers'],
        sharedWithUsers: [],
        servers: [{ name: 'jobs', tools: 'all', prompts: 'all', resources: 'all' }],
      },
    ],
    bearerKeys: [
      { id: 'alice-key', name: 'alice', token: keys.alice, kind: 'user', owner: 'alice', enabled: true, accessType: 'all' },
      { id: 'alice-group-key', name: 'alice-group', token: keys.aliceGroup, kind: 'user', owner: 'alice', enabled: true, accessType: 'groups', allowedGroups: [teamId] },
      { id: 'alice-server-key', name: 'alice-server', token: keys.aliceServer, kind: 'user', owner: 'alice', enabled: true, accessType: 'servers', allowedServers: [grantedId] },
      { id: 'bob-key', name: 'bob', token: keys.bob, kind: 'user', owner: 'bob', enabled: true, accessType: 'all' },
      { id: 'carol-key', name: 'carol', token: keys.carol, kind: 'user', owner: 'carol', enabled: true, accessType: 'all' },
    ],
    systemConfig: {
      smartRouting: { enabled: true },
      routing: { enableGlobalRoute: true, enableGroupNameRoute: true, enableBearerAuth: true, skipAuth: false },
      oauthServer: { enabled: false },
    },
  };
  fs.writeFileSync(process.env.MCPHUB_SETTING_PATH, JSON.stringify(settings));
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  await initializeClientsFromSettings(true);
  for (let attempt = 0; attempt < 200; attempt++) {
    if (
      getServerByName('granted')?.status === 'connected' &&
      getServerByName('jobs')?.status === 'connected'
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(getServerByName('granted')?.status).toBe('connected');
  expect(getServerByName('jobs')?.status).toBe('connected');
  await initUpstreamServers();
  app = express();
  for (const route of ['/mcp', '/mcp/:group(*)', '/:user/mcp/:group(*)']) {
    app.post(
      route,
      express.json(),
      mcpConnectionRateLimiter,
      sseUserContextMiddleware,
      handleMcpPostRequest,
    );
  }
  app.get('/sse/:group', mcpConnectionRateLimiter, sseUserContextMiddleware, handleSseConnection);
  app.post('/messages', mcpConnectionRateLimiter, sseUserContextMiddleware, handleSseMessage);
  app.post('/:user/messages', mcpConnectionRateLimiter, sseUserContextMiddleware, handleSseMessage);
  server = await new Promise<HttpServer>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  cleanupAllServers();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  taskUpstream.closeAllConnections();
  await new Promise<void>((resolve) => taskUpstream.close(() => resolve()));
  await new Promise((resolve) => setTimeout(resolve, 100));
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  if (previousPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = previousPath;
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
});

it('exposes only selected capabilities to a group-only member', async () => {
  expect(await listTools()).toEqual(['granted-identity']);

  const call = parseRpc(
    await rpc('tools/call', { name: 'granted-identity', arguments: {} }).expect(200),
  );
  expect(call.error).toBeUndefined();
  expect(call.result?.isError).not.toBe(true);
  expect(call.result.content[0].text).toContain('full-shared');

  const filtered = parseRpc(
    await rpc('tools/call', { name: 'granted-rotate_identity', arguments: {} }).expect(200),
  );
  expect(filtered.error || filtered.result?.isError).toBeTruthy();

  const promptsRes = parseRpc(await rpc('prompts/list').expect(200));
  expect(promptsRes.result.prompts).toHaveLength(1);
  const promptName = promptsRes.result.prompts[0].name;
  expect(promptName).toMatch(/identity$/);
  const prompt = parseRpc(await rpc('prompts/get', { name: promptName }).expect(200));
  expect(prompt.error).toBeUndefined();
  expect(prompt.result.messages[0].content.text).toContain('full-shared');

  const resourcesRes = parseRpc(await rpc('resources/list').expect(200));
  expect(resourcesRes.result.resources.map((r: { uri: string }) => r.uri)).toEqual([
    'personal://identity',
  ]);
  const resource = parseRpc(
    await rpc('resources/read', { uri: 'personal://identity' }).expect(200),
  );
  expect(resource.error).toBeUndefined();
  expect(resource.result.contents[0].text).toContain('full-shared');
});

it('keeps direct, global and bare smart routes free of the grant', async () => {
  for (const route of ['/mcp/granted', '/mcp', '/mcp/$smart']) {
    const res = await rpc('tools/list', {}, route).expect(200);
    const body = parseRpc(res);
    const names = (body.result?.tools ?? []).map((tool: { name: string }) => tool.name);
    expect(names).not.toContain('granted-identity');
    expect(names).not.toContain('granted-rotate_identity');
  }
  const direct = await rpc('tools/call', { name: 'granted-identity', arguments: {} }, '/mcp/granted');
  if (direct.status === 200) {
    const body = parseRpc(direct);
    expect(body.error || body.result?.isError).toBeTruthy();
  } else {
    expect(direct.status).toBeGreaterThanOrEqual(400);
  }
});

it('serves the grant on group-scoped smart and group-ID routes', async () => {
  const smartRes = parseRpc(await rpc('tools/list', {}, '/mcp/$smart/team').expect(200));
  const smartTools = smartRes.result.tools as Array<{ name: string; description?: string }>;
  expect(smartTools.map((tool) => tool.name)).toContain('granted-identity');
  expect(smartTools.map((tool) => tool.name)).not.toContain('granted-rotate_identity');
  expect(smartTools.find((tool) => tool.name === 'search_tools')?.description).toContain('granted');

  const metaCall = parseRpc(
    await rpc(
      'tools/call',
      { name: 'call_tool', arguments: { toolName: 'granted-identity', arguments: {} } },
      '/mcp/$smart/team',
    ).expect(200),
  );
  expect(metaCall.error).toBeUndefined();
  expect(metaCall.result?.isError).not.toBe(true);
  expect(JSON.stringify(metaCall.result.content)).toContain('full-shared');

  expect(await listTools(`/mcp/${teamId}`)).toEqual(['granted-identity']);
  expect(await listTools('/mcp/team', keys.carol)).toEqual(['granted-identity']);
});

it('serves the grant on the legacy SSE group route', async () => {
  const client = new Client({ name: 'grant-sse-test', version: '1' });
  try {
    await client.connect(
      new SSEClientTransport(new URL(`${baseUrl}/sse/team`), {
        requestInit: { headers: { Authorization: `Bearer ${keys.alice}` } },
      }),
    );
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      'granted-identity',
    ]);
    const result = await client.callTool({ name: 'granted-identity', arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.content)).toContain('full-shared');
  } finally {
    await client.close();
  }
});

it('intersects group grants with bearer key scope and group membership', async () => {
  expect(await listTools('/mcp/team', keys.aliceGroup)).toEqual(['granted-identity']);
  expect((await rpc('tools/list', {}, '/mcp/team', keys.aliceGroup).expect(200)).status).toBe(200);

  expect((await rpc('tools/list', {}, '/mcp/team', keys.aliceServer)).status).toBe(401);
  expect((await rpc('tools/list', {}, '/mcp/granted', keys.aliceGroup)).status).toBe(401);
  expect((await rpc('tools/list', {}, '/mcp/team', keys.bob)).status).toBe(403);
});

it('still intersects the grant with tool policies', async () => {
  const original = (await getSystemConfigDao().get())?.toolPolicies ?? [];
  try {
    await getSystemConfigDao().update({
      toolPolicies: [
        { id: 'deny-identity', effect: 'deny', groupId: teamId, serverId: grantedId, tool: 'identity' },
      ],
    });
    clearSettingsCache();
    expect(await listTools()).toEqual([]);
    const denied = parseRpc(
      await rpc('tools/call', { name: 'granted-identity', arguments: {} }).expect(200),
    );
    expect(denied.error || denied.result?.isError).toBeTruthy();
  } finally {
    await getSystemConfigDao().update({ toolPolicies: original });
    clearSettingsCache();
  }
  expect(await listTools()).toEqual(['granted-identity']);
});

it('does not leak the grant into server access or group republishing', async () => {
  const alice = (await getUserDao().findByUsername('alice'))!;
  const definition = (await getServerDao().findById('granted'))!;
  expect(authorizationService.can('server.invoke', definition, alice)).toBe(false);

  const ownGroupId = '33333333-3333-4333-8333-333333333333';
  await getGroupDao().create({
    id: ownGroupId,
    name: 'alice-own-group',
    owner: 'alice',
    visibility: 'private',
    servers: [],
  });
  try {
    await UserContextService.getInstance().runWithContext(async () => {
      expect(await updateGroupServers(ownGroupId, ['granted'])).toMatchObject({ servers: [] });
    }, alice);
  } finally {
    await UserContextService.getInstance().runWithContext(async () => {
      await deleteGroup(ownGroupId);
    }, alice);
  }
});

it('revokes immediately when the grant or its consent chain changes', async () => {
  const groupSnapshot = (await getGroupDao().findById(teamId))!;
  const serverSnapshot = (await getServerDao().findById('granted'))!;
  const carol = (await getUserDao().findByUsername('carol'))!;
  const alice = (await getUserDao().findByUsername('alice'))!;
  const expectGranted = async () => expect(await listTools()).toEqual(['granted-identity']);
  const expectNoGrant = async () => expect(await listTools()).toEqual([]);

  try {
    await getServerDao().update('granted', { allowGroupGrants: false });
    await expectNoGrant();
  } finally {
    await getServerDao().update('granted', { allowGroupGrants: serverSnapshot.allowGroupGrants });
  }
  await expectGranted();

  try {
    await getServerDao().update('granted', { sharedWithUsers: [] });
    await expectNoGrant();
  } finally {
    await getServerDao().update('granted', { sharedWithUsers: serverSnapshot.sharedWithUsers });
  }
  await expectGranted();

  try {
    await getUserDao().update('carol', { disabled: true });
    await expectNoGrant();
  } finally {
    await getUserDao().update('carol', { disabled: carol.disabled });
  }
  await expectGranted();

  try {
    await getGroupDao().update(teamId, { owner: 'missing-owner' });
    await expectNoGrant();
  } finally {
    await getGroupDao().update(teamId, { owner: groupSnapshot.owner });
  }
  await expectGranted();

  try {
    await getGroupDao().update(teamId, { servers: [] });
    await expectNoGrant();
  } finally {
    await getGroupDao().update(teamId, { servers: groupSnapshot.servers });
  }
  await expectGranted();

  try {
    await getGroupDao().update(teamId, { visibility: 'private', sharedWithUserGroups: [] });
    expect((await rpc('tools/list').then((r) => r.status))).toBe(403);
  } finally {
    await getGroupDao().update(teamId, {
      visibility: groupSnapshot.visibility,
      sharedWithUserGroups: groupSnapshot.sharedWithUserGroups,
    });
  }
  await expectGranted();

  try {
    await getUserDao().update('alice', { userGroups: [] });
    expect((await rpc('tools/list').then((r) => r.status))).toBe(403);
  } finally {
    await getUserDao().update('alice', { userGroups: alice.userGroups });
  }
  await expectGranted();
});

it('serves grants in replica mode and revokes them live', async () => {
  const previous = process.env.MCPHUB_REPLICA_MODE;
  process.env.MCPHUB_REPLICA_MODE = 'true';
  const serverSnapshot = (await getServerDao().findById('granted'))!;
  try {
    expect(await listTools()).toEqual(['granted-identity']);
    const call = parseRpc(
      await rpc('tools/call', { name: 'granted-identity', arguments: {} }).expect(200),
    );
    expect(call.error).toBeUndefined();
    expect(call.result?.isError).not.toBe(true);

    await getServerDao().update('granted', { allowGroupGrants: false });
    expect(await listTools()).toEqual([]);
  } finally {
    await getServerDao().update('granted', {
      allowGroupGrants: serverSnapshot.allowGroupGrants,
    });
    if (previous === undefined) delete process.env.MCPHUB_REPLICA_MODE;
    else process.env.MCPHUB_REPLICA_MODE = previous;
  }
  expect(await listTools()).toEqual(['granted-identity']);
});

it('requires the owner to retain direct access through a shared user group', async () => {
  const serverSnapshot = (await getServerDao().findById('granted'))!;
  const carolSnapshot = (await getUserDao().findByUsername('carol'))!;
  try {
    await getUserDao().update('carol', { userGroups: ['owners'] });
    await getServerDao().update('granted', {
      visibility: 'group',
      sharedWithUsers: [],
      sharedWithUserGroups: ['owners'],
    });
    expect(await listTools()).toEqual(['granted-identity']);

    await getUserDao().update('carol', { userGroups: [] });
    expect(await listTools()).toEqual([]);
  } finally {
    await getUserDao().update('carol', { userGroups: carolSnapshot.userGroups });
    await getServerDao().update('granted', {
      visibility: serverSnapshot.visibility,
      sharedWithUsers: serverSnapshot.sharedWithUsers,
      sharedWithUserGroups: serverSnapshot.sharedWithUserGroups,
    });
  }
  expect(await listTools()).toEqual(['granted-identity']);
});

it('preserves runtime allowGroupGrants when a caller only updates visibility', () => {
  const info = getServerByName('granted')!;
  const snapshot = {
    visibility: info.visibility,
    sharedWithUsers: info.sharedWithUsers,
    sharedWithUserGroups: info.sharedWithUserGroups,
    allowGroupGrants: info.config?.allowGroupGrants,
  };
  try {
    updateServerInfoVisibility(
      'granted',
      'group',
      info.sharedWithUsers,
      info.sharedWithUserGroups,
    );
    expect(getServerByName('granted')?.config?.allowGroupGrants).toBe(snapshot.allowGroupGrants);

    updateServerInfoVisibility(
      'granted',
      'group',
      info.sharedWithUsers,
      info.sharedWithUserGroups,
      false,
    );
    expect(getServerByName('granted')?.config?.allowGroupGrants).toBe(false);
  } finally {
    updateServerInfoVisibility(
      'granted',
      snapshot.visibility,
      snapshot.sharedWithUsers,
      snapshot.sharedWithUserGroups,
      snapshot.allowGroupGrants,
    );
  }
});

it('authorizes task operations for group-granted tools', async () => {
  const capabilities = { extensions: { [taskExtension]: {} } };
  const route = '/mcp/task-group';
  const tools = parseRpc(
    await rpc('tools/list', {}, route, keys.alice, capabilities).expect(200),
  );
  expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['jobs-start']);

  const started = parseRpc(
    await rpc(
      'tools/call',
      { name: 'jobs-start', arguments: {} },
      route,
      keys.alice,
      capabilities,
    ).expect(200),
  );
  expect(started.error).toBeUndefined();
  expect(started.result.resultType).toBe('task');
  const taskId = started.result.taskId as string;

  const fetched = parseRpc(
    await rpc('tasks/get', { taskId }, route, keys.alice, capabilities).expect(200),
  );
  expect(fetched.error).toBeUndefined();
  expect(fetched.result).toMatchObject({ taskId, status: 'working' });

  const cancelled = parseRpc(
    await rpc('tasks/cancel', { taskId }, route, keys.alice, capabilities).expect(200),
  );
  expect(cancelled.error).toBeUndefined();
  const afterCancel = parseRpc(
    await rpc('tasks/get', { taskId }, route, keys.alice, capabilities).expect(200),
  );
  expect(afterCancel.result).toMatchObject({ taskId, status: 'cancelled' });
});
