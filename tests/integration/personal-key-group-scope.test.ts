jest.mock('openid-client', () => ({}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import request from 'supertest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import {
  getBearerKeyDao,
  getBuiltinPromptDao,
  getBuiltinResourceDao,
  getGroupDao,
  getServerDao,
  getSystemConfigDao,
} from '../../src/dao/index.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import {
  executeScopedOpenAPITool,
  getScopedOpenAPISpec,
} from '../../src/controllers/openApiController.js';
import {
  handleMcpOtherRequest,
  handleMcpPostRequest,
  handleSseMessage,
  transports,
} from '../../src/services/sseService.js';
import {
  cleanupAllServers,
  getServerByName,
  initializeClientsFromSettings,
  initUpstreamServers,
} from '../../src/services/mcpService.js';
import { clearSettingsCache } from '../../src/config/index.js';
import { logger, redact } from '../../src/utils/logger.js';
import { searchToolsByVector } from '../../src/services/vectorSearchService.js';
import type { McpSettings } from '../../src/types/index.js';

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
const otherId = '22222222-2222-4222-8222-222222222222';
let directory: string;
let app: express.Express;
let server: HttpServer;
let baseUrl: string;
const clients: Client[] = [];
const originalEnv = {
  MCPHUB_SETTING_PATH: process.env.MCPHUB_SETTING_PATH,
  USE_DB: process.env.USE_DB,
};

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-personal-scope-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  process.env.USE_DB = 'false';
  const fixture = path.resolve('tests/fixtures/credential-server.mjs');
  const upstream = {
    type: 'stdio' as const,
    command: process.execPath,
    args: [fixture],
    owner: 'admin',
  };
  const settings: McpSettings = {
    users: [
      { username: 'alice', password: 'unused' },
      { username: 'admin', password: 'unused', isAdmin: true },
    ],
    mcpServers: {
      visible: {
        ...upstream,
        id: '11111111-1111-4111-8111-111111111112',
        visibility: 'public',
        env: { PERSONAL_KEY: 'full-visible' },
      },
      hidden: { ...upstream, visibility: 'private' },
      outside: { ...upstream, id: '22222222-2222-4222-8222-222222222223', visibility: 'public' },
    },
    groups: [
      {
        id: teamId,
        name: 'team',
        owner: 'admin',
        visibility: 'public',
        servers: [
          { name: 'visible', tools: ['identity'], prompts: [], resources: [] },
          { name: 'hidden' },
        ],
      },
      { id: otherId, name: 'other', owner: 'admin', visibility: 'public', servers: ['outside'] },
    ],
    bearerKeys: [
      {
        id: 'scoped',
        name: 'scoped',
        token: 'scoped',
        kind: 'user',
        owner: 'alice',
        enabled: true,
        accessType: 'groups',
        allowedGroups: [teamId],
      },
      {
        id: 'legacy',
        name: 'legacy',
        token: 'legacy',
        kind: 'user',
        owner: 'alice',
        enabled: true,
        accessType: 'all',
      },
      {
        id: 'server-scoped',
        name: 'server-scoped',
        token: 'server-scoped',
        kind: 'user',
        owner: 'alice',
        enabled: true,
        accessType: 'servers',
        allowedServers: ['11111111-1111-4111-8111-111111111112'],
      },
      {
        id: 'admin-key',
        name: 'admin-key',
        token: 'admin-key',
        kind: 'user',
        owner: 'admin',
        enabled: true,
        accessType: 'groups',
        allowedGroups: [teamId],
      },
      {
        id: 'system-server-scoped',
        name: 'system-server-scoped',
        token: 'system-server-scoped',
        kind: 'system',
        enabled: true,
        accessType: 'servers',
        allowedServers: ['visible'],
      },
      {
        id: 'limited',
        name: 'Limited',
        token: 'private-value-2115',
        enabled: true,
        kind: 'system',
        accessType: 'exclude',
        excludedServers: ['outside'],
        excludedGroups: ['team'],
      },
    ],
    systemConfig: {
      smartRouting: { enabled: true },
      routing: {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth: true,
        skipAuth: false,
      },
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
      ['visible', 'hidden', 'outside'].every(
        (name) => getServerByName(name)?.status === 'connected',
      )
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  for (const name of ['visible', 'hidden', 'outside'])
    expect(getServerByName(name)?.status).toBe('connected');
  await initUpstreamServers();
  app = express();
  app.use(express.json());
  for (const route of ['/mcp', '/mcp/:group(*)', '/:user/mcp/:group(*)']) {
    app.post(route, mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
    app.get(route, mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpOtherRequest);
    app.delete(route, mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpOtherRequest);
  }
  app.post('/messages', mcpConnectionRateLimiter, sseUserContextMiddleware, handleSseMessage);
  app.get(
    ['/openapi/openapi.json', '/openapi/openapi.yaml', '/openapi/:group/openapi.json'],
    mcpConnectionRateLimiter,
    getScopedOpenAPISpec,
  );
  app.get(
    '/openapi/tools/:serverName/:toolName',
    mcpConnectionRateLimiter,
    executeScopedOpenAPITool,
  );
  app.post(
    '/openapi/tools/:serverName/:toolName',
    mcpConnectionRateLimiter,
    executeScopedOpenAPITool,
  );
  app.get(
    '/openapi/:group/tools/:serverName/:toolName',
    mcpConnectionRateLimiter,
    executeScopedOpenAPITool,
  );
  server = await new Promise<HttpServer>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  for (const client of clients) await client.close();
  for (const entry of Object.values(transports)) await entry.transport.close();
  cleanupAllServers();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise((resolve) => setTimeout(resolve, 100));
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
});

const connect = async (route: string, token = 'scoped') => {
  const client = new Client({ name: 'personal-scope-e2e', version: '1' });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}${route}`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
};
const initialize = (route: string, token = 'scoped') =>
  request(app)
    .post(route)
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', 'application/json, text/event-stream')
    .send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'scope-test', version: '1' },
      },
    });

it.each([
  ['/mcp/outside', 'unknown-value-2115', 'unmatched'],
  ['/mcp/outside', 'system-server-scoped', 'server_not_in_allowed_servers'],
  ['/mcp/team', 'system-server-scoped', 'group_not_contained_in_allowed_servers'],
  ['/mcp/$smart', 'system-server-scoped', 'smart_route_not_allowed'],
  ['/mcp/outside', 'private-value-2115', 'excluded_server'],
  ['/mcp/other', 'private-value-2115', 'group_all_servers_excluded'],
  [`/mcp/${teamId}`, 'private-value-2115', 'excluded_group'],
  ['/mcp/other', 'scoped', 'group_not_in_allowed_groups'],
  ['/mcp/visible', 'scoped', 'groups_key_on_server_route'],
  ['/mcp', 'scoped', 'global_route_not_allowed'],
  ['/mcp/nope', 'scoped', 'route_not_found'],
  ['/mcp/hidden', 'server-scoped', 'personal_servers_route_not_visible'],
  ['/mcp/team', 'server-scoped', 'personal_servers_group_not_allowed'],
])('keeps 401 generic for %s with %s and logs %s once', async (route, token, code) => {
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  try {
    const res = await initialize(route, token);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({
      error: 'invalid_token',
      error_description: 'Invalid bearer token',
    });
    expect(res.headers['www-authenticate']).toContain(
      'Bearer error="invalid_token", error_description="Invalid bearer token"',
    );
    expect(JSON.stringify([res.body, res.headers])).not.toContain(code);
    const calls = redact(warn.mock.calls);
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ code, outcome: 'denied' });
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private-value|unknown-value/);
    if (code === 'excluded_group') {
      expect(calls[0][1]).toMatchObject({
        principal: { id: 'limited', name: 'Limited', kind: 'system' },
        target: { kind: 'group', name: 'team', id: teamId },
      });
    }
  } finally {
    warn.mockRestore();
  }
});

it('intersects group scope, owner visibility and capability selections for discovery and execution', async () => {
  const client = await connect('/mcp/team');
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['visible-identity']);
  expect((await client.listPrompts()).prompts).toEqual([]);
  expect((await client.listResources()).resources).toEqual([]);
  expect((await client.callTool({ name: 'visible-identity', arguments: {} })).isError).not.toBe(
    true,
  );
  for (const name of ['outside-identity', 'hidden-identity', 'visible-rotate_identity']) {
    expect((await client.callTool({ name, arguments: {} })).isError).toBe(true);
  }
  await expect(client.getPrompt({ name: 'visible-identity' })).rejects.toThrow();
  expect(JSON.stringify(await client.readResource({ uri: 'personal://identity' }))).toContain(
    'Resource not found',
  );
});

it.each([
  '/mcp',
  '/mcp/$smart',
  '/mcp/other',
  '/mcp/visible',
  '/mcp/outside',
  '/mcp/$smart/other',
  '/alice/mcp/other',
])('denies out-of-scope route %s', async (route) =>
  expect((await initialize(route)).status).toBe(401),
);

it('allows IDs and matching user routes while rejecting a different username', async () => {
  expect((await initialize(`/mcp/${teamId}`)).status).toBe(200);
  expect((await initialize('/alice/mcp/team')).status).toBe(200);
  expect((await initialize('/admin/mcp/team')).status).toBe(403);
});

it('enforces scope for modern stateless requests', async () => {
  for (const [route, status] of [
    ['/mcp/team', 200],
    ['/mcp/outside', 401],
    ['/mcp/$smart', 401],
  ] as const) {
    const response = await request(app)
      .post(route)
      .set('Authorization', 'Bearer scoped')
      .set('Accept', 'application/json, text/event-stream')
      .set('MCP-Protocol-Version', '2026-07-28')
      .set('Mcp-Method', 'tools/list')
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      });
    expect(response.status).toBe(status);
    if (status === 200)
      expect(response.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
        'visible-identity',
      ]);
  }
});

it('limits smart search, describe and invocation to the permitted group capabilities', async () => {
  const client = await connect('/mcp/$smart/team');
  const searched = await client.callTool({
    name: 'search_tools',
    arguments: { query: 'identity' },
  });
  expect(searched).not.toHaveProperty('isError', true);
  expect(searchToolsByVector).toHaveBeenLastCalledWith('identity', 10, expect.any(Number), [
    'visible',
  ]);
  for (const toolName of ['outside-identity', 'hidden-identity', 'visible-rotate_identity']) {
    expect(
      (await client.callTool({ name: 'describe_tool', arguments: { toolName } })).isError,
    ).toBe(true);
    expect(
      (await client.callTool({ name: 'call_tool', arguments: { toolName, arguments: {} } }))
        .isError,
    ).toBe(true);
  }
  expect(
    (
      await client.callTool({
        name: 'call_tool',
        arguments: { toolName: 'visible-identity', arguments: {} },
      })
    ).isError,
  ).not.toBe(true);
});

it('preserves unrestricted personal key behavior and restricts administrator-owned personal keys', async () => {
  const legacy = await connect('/mcp', 'legacy');
  expect((await legacy.listTools()).tools.map((tool) => tool.name)).toContain('outside-identity');
  expect((await initialize('/mcp/other', 'admin-key')).status).toBe(401);
});

it('applies a personal server allowlist to the shared MCP endpoint and existing sessions', async () => {
  const client = await connect('/mcp', 'server-scoped');
  expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('visible-identity');
  expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(
    'outside-identity',
  );
  expect((await client.callTool({ name: 'outside-identity' })).isError).toBe(true);
  expect((await client.listPrompts()).prompts.map((prompt) => prompt.name)).toEqual([
    'visible-identity',
  ]);
  await expect(client.getPrompt({ name: 'outside-identity' })).rejects.toThrow();
  expect((await client.listResources()).resources).toHaveLength(1);
  for (const route of ['/mcp/team', '/mcp/$smart', '/mcp/$smart/visible', '/alice/mcp/team']) {
    expect((await initialize(route, 'server-scoped')).status).toBe(401);
  }

  const prompt = await getBuiltinPromptDao().create({ name: 'hub-prompt', template: 'Hello' });
  const resource = await getBuiltinResourceDao().create({ uri: 'builtin://hub', content: 'Hello' });
  try {
    expect((await client.listPrompts()).prompts.map(({ name }) => name)).not.toContain(prompt.name);
    expect((await client.listResources()).resources.map(({ uri }) => uri)).not.toContain(
      resource.uri,
    );
    await expect(client.getPrompt({ name: prompt.name })).rejects.toThrow();
    expect(JSON.stringify(await client.readResource({ uri: resource.uri }))).toContain(
      'Resource not found',
    );
  } finally {
    await getBuiltinPromptDao().delete(prompt.id);
    await getBuiltinResourceDao().delete(resource.id);
  }
  await getBearerKeyDao().update('server-scoped', {
    allowedServers: ['22222222-2222-4222-8222-222222222223'],
  });
  const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
  expect(toolNames).toContain('outside-identity');
  expect(toolNames).not.toContain('visible-identity');
  expect((await client.callTool({ name: 'visible-identity' })).isError).toBe(true);

  const servers = getServerDao();
  await servers.update('outside', { visibility: 'private' });
  try {
    expect((await client.listTools()).tools).toEqual([]);
    expect((await client.callTool({ name: 'outside-identity' })).isError).toBe(true);
  } finally {
    await servers.update('outside', { visibility: 'public' });
  }
  const response = await request(app)
    .post('/mcp')
    .set('Authorization', 'Bearer server-scoped')
    .set('Accept', 'application/json, text/event-stream')
    .set('MCP-Protocol-Version', '2026-07-28')
    .set('Mcp-Method', 'tools/list')
    .send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
  expect(response.status).toBe(200);
  expect(response.body.result.tools.map(({ name }: { name: string }) => name)).toEqual([
    'outside-identity',
  ]);
});

it('lets a personal server-scoped key use per-server routes without widening scope', async () => {
  await getBearerKeyDao().update('server-scoped', {
    allowedServers: ['11111111-1111-4111-8111-111111111112'],
  });
  expect((await initialize('/mcp/visible', 'server-scoped')).status).toBe(200);
  expect((await initialize('/alice/mcp/visible', 'server-scoped')).status).toBe(200);
  expect((await initialize('/admin/mcp/visible', 'server-scoped')).status).toBe(403);
  for (const route of [
    '/mcp/outside',
    '/mcp/hidden',
    '/mcp/team',
    '/mcp/$smart',
    '/mcp/$smart/visible',
  ]) {
    expect((await initialize(route, 'server-scoped')).status).toBe(401);
  }

  const client = await connect('/mcp/visible', 'server-scoped');
  const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
  expect(toolNames.sort()).toEqual(['identity', 'rotate_identity']);
  expect((await client.callTool({ name: 'outside-identity', arguments: {} })).isError).toBe(true);

  const prompt = await getBuiltinPromptDao().create({ name: 'route-prompt', template: 'Hello' });
  try {
    expect((await client.listPrompts()).prompts.map(({ name }) => name)).not.toContain(prompt.name);
  } finally {
    await getBuiltinPromptDao().delete(prompt.id);
  }
});

it('bounds a system server-scoped key to its allowlist on the shared endpoint', async () => {
  const client = await connect('/mcp', 'system-server-scoped');
  const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
  expect(toolNames).toContain('visible-identity');
  expect(toolNames).not.toContain('outside-identity');
  expect(toolNames).not.toContain('hidden-identity');
  expect((await client.callTool({ name: 'outside-identity', arguments: {} })).isError).toBe(true);

  const prompt = await getBuiltinPromptDao().create({ name: 'hub-prompt', template: 'Hello' });
  const resource = await getBuiltinResourceDao().create({ uri: 'builtin://hub', content: 'Hello' });
  try {
    expect((await client.listPrompts()).prompts.map(({ name }) => name)).not.toContain(prompt.name);
    expect((await client.listResources()).resources.map(({ uri }) => uri)).not.toContain(
      resource.uri,
    );
  } finally {
    await getBuiltinPromptDao().delete(prompt.id);
    await getBuiltinResourceDao().delete(resource.id);
  }

  const stateless = await request(app)
    .post('/mcp')
    .set('Authorization', 'Bearer system-server-scoped')
    .set('Accept', 'application/json, text/event-stream')
    .set('MCP-Protocol-Version', '2026-07-28')
    .set('Mcp-Method', 'tools/list')
    .send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
  expect(stateless.status).toBe(200);
  expect(stateless.body.result.tools.map(({ name }: { name: string }) => name)).toContain(
    'visible-identity',
  );
  expect(stateless.body.result.tools.map(({ name }: { name: string }) => name)).not.toContain(
    'outside-identity',
  );

  for (const route of ['/mcp/outside', '/mcp/team', '/mcp/$smart']) {
    expect((await initialize(route, 'system-server-scoped')).status).toBe(401);
  }
  const scoped = await connect('/mcp/visible', 'system-server-scoped');
  expect((await scoped.listTools()).tools.map((tool) => tool.name)).toContain('identity');

  const smart = await connect('/mcp/$smart/visible', 'system-server-scoped');
  expect(
    (await smart.callTool({ name: 'call_tool', arguments: { toolName: 'outside-identity' } }))
      .isError,
  ).toBe(true);
  expect(
    (await smart.callTool({ name: 'call_tool', arguments: { toolName: 'visible-identity' } }))
      .isError,
  ).not.toBe(true);
});

it('keeps the OpenAPI surface inside a system server-scoped key allowlist', async () => {
  const spec = await request(app)
    .get('/openapi/openapi.json')
    .set('Authorization', 'Bearer system-server-scoped');
  expect(spec.status).toBe(200);
  const serialized = JSON.stringify(spec.body);
  expect(serialized).toContain('visible');
  expect(serialized).not.toContain('outside');
  expect(serialized).not.toContain('hidden');

  expect(
    (
      await request(app)
        .get('/openapi/outside/openapi.json')
        .set('Authorization', 'Bearer system-server-scoped')
    ).status,
  ).toBe(401);
  expect(
    (
      await request(app)
        .post('/openapi/tools/outside/identity')
        .set('Authorization', 'Bearer system-server-scoped')
        .send({})
    ).status,
  ).toBe(404);
  expect(
    (
      await request(app)
        .post('/openapi/tools/visible/identity')
        .set('Authorization', 'Bearer system-server-scoped')
        .send({})
    ).status,
  ).toBe(200);
});

it('explains an unknown route target instead of failing silently', async () => {
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  try {
    const client = await connect('/mcp/nope', 'legacy');
    expect((await client.listTools()).tools).toEqual([]);
    expect(client.getInstructions()).toContain("No group or server named 'nope'");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("'nope'"));

    const known = await connect('/mcp/visible', 'legacy');
    expect(known.getInstructions() ?? '').not.toContain('No group or server named');
    expect((await initialize('/mcp/nope', 'scoped')).status).toBe(401);
  } finally {
    warn.mockRestore();
  }
});

it('rechecks scope changes for existing sessions and permits multiple selected groups', async () => {
  const client = await connect('/mcp/team');
  await getBearerKeyDao().update('scoped', { allowedGroups: [otherId] });
  await expect(client.listTools()).rejects.toThrow();
  await getBearerKeyDao().update('scoped', { allowedGroups: [teamId, otherId] });
  expect((await initialize('/mcp/other')).status).toBe(200);
  await getBearerKeyDao().update('scoped', { allowedGroups: [teamId] });
});

it('checks live group visibility on an existing session', async () => {
  const client = await connect('/mcp/team');
  await getGroupDao().update(teamId, { visibility: 'private' });
  await expect(client.listTools()).rejects.toThrow();
  await getGroupDao().update(teamId, { visibility: 'public' });
});

it('fails closed for empty or stale scopes and a deleted/recreated group', async () => {
  await getBearerKeyDao().update('scoped', { allowedGroups: [] });
  expect((await initialize('/mcp/team')).status).toBe(401);
  await getBearerKeyDao().update('scoped', { allowedGroups: [teamId] });
  const group = await getGroupDao().findById(teamId);
  await getGroupDao().delete(teamId);
  const { id: _id, ...replacementConfig } = group!;
  const replacement = await getGroupDao().create(replacementConfig);
  expect((await initialize('/mcp/team')).status).toBe(401);
  await getGroupDao().delete(replacement.id);
  // Restore the fixture ID without relying on create() to accept caller IDs.
  const settings = JSON.parse(fs.readFileSync(process.env.MCPHUB_SETTING_PATH!, 'utf8'));
  settings.groups.push(group);
  fs.writeFileSync(process.env.MCPHUB_SETTING_PATH!, JSON.stringify(settings));
  clearSettingsCache();
});

it('uses the scoped group ID before a conflicting legacy group name', async () => {
  const collision = await getGroupDao().create({
    name: teamId,
    servers: ['outside'],
    owner: 'admin',
    visibility: 'public',
  });
  try {
    expect((await initialize(`/mcp/${collision.id}`)).status).toBe(401);
    const client = await connect(`/mcp/${teamId}`);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['visible-identity']);
    expect((await client.callTool({ name: 'outside-identity', arguments: {} })).isError).toBe(true);
    expect((await initialize('/mcp/team')).status).toBe(200);
  } finally {
    await getGroupDao().delete(collision.id);
  }
});

it('distinguishes ignored MCP keys from enforced OpenAPI restrictions with auth disabled', async () => {
  const dao = getSystemConfigDao();
  const config = await dao.get();
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  try {
    await dao.update({ ...config, routing: { ...config?.routing, enableBearerAuth: false } });
    expect((await initialize('/mcp/outside', 'private-value-2115')).status).toBe(200);
    expect(warn).toHaveBeenCalledWith(
      'Bearer scope mismatch',
      expect.objectContaining({
        authEnabled: false,
        code: 'excluded_server',
        outcome: 'ignored',
      }),
    );
    warn.mockClear();
    const res = await request(app)
      .get('/openapi/outside/openapi.json')
      .set('Authorization', 'Bearer private-value-2115');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'OpenAPI authentication failed' });
    expect(warn).toHaveBeenCalledWith(
      'Bearer scope mismatch',
      expect.objectContaining({
        authEnabled: false,
        code: 'excluded_server',
        outcome: 'denied',
      }),
    );
  } finally {
    warn.mockRestore();
    await dao.update(config!);
  }
});

it('keeps personal-key restrictions when bearer authentication is disabled', async () => {
  const dao = getSystemConfigDao();
  const config = await dao.get();
  await dao.update({ ...config, routing: { ...config?.routing, enableBearerAuth: false } });
  expect((await initialize('/mcp/other')).status).toBe(401);
  expect((await initialize('/mcp/team')).status).toBe(200);
  await dao.update(config!);
});

it('checks SSE message scope before dispatch using the stored session group', async () => {
  const handlePostMessage = jest.fn(async (_req, res) => {
    res.status(202).end();
  });
  const sessionId = 'scope-sse-session';
  transports[sessionId] = { group: 'team', transport: { handlePostMessage } as never };
  const send = () =>
    request(app)
      .post(`/messages?sessionId=${sessionId}`)
      .set('Authorization', 'Bearer scoped')
      .send({});
  expect((await send()).status).toBe(202);
  await getBearerKeyDao().update('scoped', { allowedGroups: [otherId] });
  expect((await send()).status).toBe(401);
  expect(handlePostMessage).toHaveBeenCalledTimes(1);
  delete transports[sessionId];
  await getBearerKeyDao().update('scoped', { allowedGroups: [teamId] });
});
