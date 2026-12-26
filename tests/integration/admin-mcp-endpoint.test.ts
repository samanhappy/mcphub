jest.mock('openid-client', () => ({}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import request from 'supertest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { getServerDao, getSystemConfigDao, getUserDao } from '../../src/dao/index.js';
import { clearSettingsCache } from '../../src/config/index.js';
import { initRoutes } from '../../src/routes/index.js';
import { initMiddlewares } from '../../src/middlewares/index.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import { getUserSessionVersion } from '../../src/utils/userSession.js';
import {
  closeAdminMcpHandler,
  handleAdminMcpRequest,
} from '../../src/services/adminMcp/handler.js';
import { parseResourceTarget } from '../../src/utils/oauthConsentResource.js';
import { ADMIN_MCP_ENV } from '../../src/services/adminMcp/settings.js';
import { withServerLogContext } from '../../src/utils/serverLogContext.js';
import type { McpSettings, SystemConfig } from '../../src/types/index.js';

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
// The OAuth server counts as running; issued tokens come from the table below.
// Everything between the token store and the endpoint, including the RFC 8707
// resource comparison in resolveOAuthAuthFromToken, is the real code.
jest.mock('../../src/services/oauthServerService.js', () => ({
  ...jest.requireActual('../../src/services/oauthServerService.js'),
  isOAuthServerEnabled: jest.fn(() => true),
}));
const issuedTokens = new Map<string, { username: string; resourcePath: string }>();
let hubUrl = '';
jest.mock('../../src/models/OAuth.js', () => ({
  ...jest.requireActual('../../src/models/OAuth.js'),
  getToken: jest.fn(async (token: string) => {
    const issued = issuedTokens.get(token);
    if (!issued) return undefined;
    const user = await getUserDao().findByUsername(issued.username);
    return {
      accessToken: token,
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
      clientId: 'agent-client',
      scope: 'read write',
      username: issued.username,
      sessionVersion: user ? getUserSessionVersion(user) : '',
      resource: `${hubUrl}${issued.resourcePath}`,
    };
  }),
}));

const SECRET_QUERY = 'query-secret-value';
const SECRET_HEADER = 'header-secret-value';

let directory: string;
let settingsPath: string;
let app: express.Express;
let server: HttpServer;
const clients: Client[] = [];
const originalEnv = {
  MCPHUB_SETTING_PATH: process.env.MCPHUB_SETTING_PATH,
  USE_DB: process.env.USE_DB,
  [ADMIN_MCP_ENV]: process.env[ADMIN_MCP_ENV],
};

const baseSystemConfig: SystemConfig = {
  routing: {
    enableGlobalRoute: true,
    enableGroupNameRoute: true,
    enableBearerAuth: true,
    skipAuth: false,
  },
  adminMcp: { enabled: true, readOnly: false },
};

const setSystemConfig = async (patch: Partial<SystemConfig>) => {
  const current = await getSystemConfigDao().get();
  await getSystemConfigDao().update({ ...current, ...patch });
  clearSettingsCache();
};

const readSettingsFile = (): McpSettings => JSON.parse(fs.readFileSync(settingsPath, 'utf8'));

const connect = async (token: string) => {
  const client = new Client({ name: 'admin-mcp-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp-admin`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  clients.push(client);
  return client;
};

const callJson = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
  return {
    isError: result.isError === true,
    text,
    data: result.isError ? undefined : JSON.parse(text),
  };
};

// Raw requests go to the hub's own listener: the OAuth resource binding
// compares the token with the URL the request reached.
const initialize = (token?: string, path = '/mcp-admin') => {
  let req = request(hubUrl)
    .post(path)
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json, text/event-stream');
  if (token) req = req.set('Authorization', `Bearer ${token}`);
  return req.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'raw', version: '1' },
    },
  });
};

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-admin-mcp-'));
  settingsPath = path.join(directory, 'settings.json');
  process.env.MCPHUB_SETTING_PATH = settingsPath;
  process.env.USE_DB = 'false';
  delete process.env[ADMIN_MCP_ENV];
  const settings: McpSettings = {
    users: [
      { username: 'admin', password: 'unused-admin', isAdmin: true },
      { username: 'alice', password: 'unused-alice', isAdmin: false },
    ],
    mcpServers: {
      remote: {
        type: 'streamable-http',
        url: `http://127.0.0.1:9/mcp?api_key=${SECRET_QUERY}`,
        headers: { Authorization: `Bearer ${SECRET_HEADER}` },
        enabled: false,
        owner: 'admin',
      },
    },
    groups: [],
    bearerKeys: [
      {
        id: 'all-key',
        name: 'all-key',
        token: 'all-token',
        kind: 'system',
        enabled: true,
        accessType: 'all',
      },
      {
        id: 'group-key',
        name: 'group-key',
        token: 'group-token',
        kind: 'system',
        enabled: true,
        accessType: 'groups',
        allowedGroups: [],
      },
      {
        id: 'alice-key',
        name: 'alice-key',
        token: 'alice-token',
        kind: 'user',
        owner: 'alice',
        enabled: true,
        accessType: 'all',
      },
    ],
    systemConfig: baseSystemConfig,
  };
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());

  app = express();
  app.use(express.json());
  initMiddlewares(app);
  await initRoutes(app);
  app.post('/mcp-admin', mcpConnectionRateLimiter, handleAdminMcpRequest);
  app.get('/mcp-admin', mcpConnectionRateLimiter, handleAdminMcpRequest);
  app.delete('/mcp-admin', mcpConnectionRateLimiter, handleAdminMcpRequest);

  server = await new Promise<HttpServer>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  hubUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  issuedTokens.set('oauth-admin-bound', { username: 'admin', resourcePath: '/mcp-admin' });
  issuedTokens.set('oauth-admin-case', { username: 'admin', resourcePath: '/MCP-ADMIN' });
  issuedTokens.set('oauth-admin-mcp', { username: 'admin', resourcePath: '/mcp' });
  issuedTokens.set('oauth-alice-bound', { username: 'alice', resourcePath: '/mcp-admin' });
});

afterEach(async () => {
  while (clients.length > 0) await clients.pop()?.close();
  await setSystemConfig(baseSystemConfig);
  delete process.env[ADMIN_MCP_ENV];
});

afterAll(async () => {
  await closeAdminMcpHandler();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  clearSettingsCache();
});

describe('admin MCP endpoint availability', () => {
  it('answers 404 while disabled, and publishes no resource metadata', async () => {
    await setSystemConfig({ adminMcp: { enabled: false } });
    await initialize('all-token').expect(404);
    await request(app).get('/.well-known/oauth-protected-resource/mcp-admin').expect(404);
  });

  it('lets the environment override the stored setting', async () => {
    await setSystemConfig({ adminMcp: { enabled: false } });
    process.env[ADMIN_MCP_ENV] = 'true';
    await initialize('all-token').expect(200);
  });

  it('refuses every request while authentication is skipped', async () => {
    await setSystemConfig({ routing: { ...baseSystemConfig.routing, skipAuth: true } });
    await initialize('all-token').expect(403);
    await initialize().expect(403);
  });

  it('publishes protected resource metadata for its own URL while enabled', async () => {
    const response = await request(app)
      .get('/.well-known/oauth-protected-resource/mcp-admin')
      .expect(200);
    expect(response.body.resource).toMatch(/\/mcp-admin$/);
  });
});

describe('admin MCP endpoint authentication', () => {
  it('challenges a request without credentials', async () => {
    const response = await initialize().expect(401);
    expect(response.headers['www-authenticate']).toMatch(
      /Bearer error="invalid_token".*resource_metadata=".*\/\.well-known\/oauth-protected-resource\/mcp-admin"/,
    );
  });

  it.each([
    ['an unknown token', 'nope'],
    ['a scoped system key', 'group-token'],
    ['a user key', 'alice-token'],
    ['an OAuth token bound to another resource', 'oauth-admin-mcp'],
  ])('rejects %s', async (_label, token) => {
    const response = await initialize(token).expect(401);
    expect(response.headers['www-authenticate']).toContain('Invalid bearer token');
  });

  it('refuses system keys while bearer auth is off', async () => {
    await setSystemConfig({ routing: { ...baseSystemConfig.routing, enableBearerAuth: false } });
    await initialize('all-token').expect(401);
  });

  it('accepts an all-access system key and an OAuth token bound to the endpoint', async () => {
    await initialize('all-token').expect(200);
    await initialize('oauth-admin-bound').expect(200);
  });

  it('labels every resource spelling the endpoint accepts as admin on the consent screen', async () => {
    // Express routes case-insensitively, so this token does reach the endpoint.
    await initialize('oauth-admin-case', '/MCP-ADMIN').expect(200);
    expect(parseResourceTarget(`${hubUrl}/MCP-ADMIN`).kind).toBe('admin');
  });
});

describe('admin MCP tools', () => {
  it('lists read and write tools for an administrator, and no credential minting', async () => {
    const client = await connect('all-token');
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['list_servers', 'add_server', 'update_key']));
    expect(names).not.toContain('create_key');
  });

  it('returns server details without credentials', async () => {
    const client = await connect('all-token');
    const result = await callJson(client, 'get_server', { name: 'remote' });
    expect(result.isError).toBe(false);
    expect(result.data).toMatchObject({ name: 'remote', headerNames: ['Authorization'] });
    expect(result.text).not.toContain(SECRET_QUERY);
    expect(result.text).not.toContain(SECRET_HEADER);
  });

  it('filters get_logs by upstream server and still drops upstream stderr', async () => {
    withServerLogContext('alpha', () => {
      console.info('admin-mcp-log-alpha');
      console.error('Upstream server stderr', 'untrusted alpha stderr');
    });
    withServerLogContext('beta', () => {
      console.info('admin-mcp-log-beta');
    });

    const client = await connect('all-token');
    const alphaLogs = await callJson(client, 'get_logs', { server: 'alpha' });
    expect(alphaLogs.isError).toBe(false);
    expect(alphaLogs.data.entries).toEqual([
      expect.objectContaining({
        level: 'info',
        serverName: 'alpha',
        message: expect.stringContaining('admin-mcp-log-alpha'),
      }),
    ]);
    expect(alphaLogs.text).not.toContain('admin-mcp-log-beta');
    expect(alphaLogs.text).not.toContain('untrusted alpha stderr');

    const emptyServer = await callJson(client, 'get_logs', { server: '' });
    expect(emptyServer.isError).toBe(true);
  });

  it('applies a write through the management API and persists it', async () => {
    const client = await connect('oauth-admin-bound');
    const result = await callJson(client, 'create_group', { name: 'ops', servers: ['remote'] });
    expect(result.data).toMatchObject({ applied: true });
    expect(readSettingsFile().groups?.map((group) => group.name)).toContain('ops');

    const preview = await callJson(client, 'delete_group', { group: 'ops' });
    expect(preview.data).toMatchObject({ applied: false, confirmationRequired: true });
    expect(readSettingsFile().groups?.map((group) => group.name)).toContain('ops');

    await callJson(client, 'delete_group', { group: 'ops', confirm: true });
    expect(readSettingsFile().groups?.map((group) => group.name)).not.toContain('ops');
  });

  it('keeps upstream headers when it changes a server', async () => {
    const client = await connect('all-token');
    const result = await callJson(client, 'update_server', {
      name: 'remote',
      headers: { 'X-Team': 'ops' },
    });
    expect(result.data).toMatchObject({ applied: true });
    expect(readSettingsFile().mcpServers.remote.headers).toEqual({
      Authorization: `Bearer ${SECRET_HEADER}`,
      'X-Team': 'ops',
    });
  });

  it('keeps both edits of concurrent partial server updates', async () => {
    const client = await connect('all-token');
    // A slow stored read lets both calls read the record before either writes,
    // unless the read and the write share the update lock.
    const dao = getServerDao();
    const findById = dao.findById.bind(dao);
    const slowRead = jest.spyOn(dao, 'findById').mockImplementation(async (name: string) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return findById(name);
    });
    const [rotate, retitle] = await Promise.all([
      callJson(client, 'update_server', {
        name: 'remote',
        headers: { Authorization: 'Bearer rotated-secret' },
      }),
      callJson(client, 'update_server', { name: 'remote', description: 'Team server' }),
    ]).finally(() => slowRead.mockRestore());
    expect(rotate.data).toMatchObject({ applied: true });
    expect(retitle.data).toMatchObject({ applied: true });
    const stored = readSettingsFile().mcpServers.remote;
    expect(stored.headers?.Authorization).toBe('Bearer rotated-secret');
    expect(stored.description).toBe('Team server');
  });

  it.each([
    ['an OpenAPI URL on a remote MCP server', { openapi_url: 'http://127.0.0.1:9/spec.json' }],
    ['a server URL on an OpenAPI server', { type: 'openapi', url: 'http://127.0.0.1:9/other' }],
    ['a switch to OpenAPI without a specification URL', { type: 'openapi' }],
  ])('refuses %s and changes nothing', async (_label, change) => {
    const client = await connect('all-token');
    const before = readSettingsFile().mcpServers.remote;
    const result = await callJson(client, 'update_server', { name: 'remote', ...change });
    expect(result.isError).toBe(true);
    expect(readSettingsFile().mcpServers.remote).toEqual(before);
  });

  it('refuses a server URL when it adds an OpenAPI server', async () => {
    const client = await connect('all-token');
    const result = await callJson(client, 'add_server', {
      name: 'spec',
      type: 'openapi',
      openapi_url: 'http://127.0.0.1:9/spec.json',
      url: 'http://127.0.0.1:9/mcp',
    });
    expect(result.isError).toBe(true);
    expect(readSettingsFile().mcpServers.spec).toBeUndefined();
  });

  it('refuses settings outside the allow-list and changes nothing', async () => {
    const client = await connect('all-token');
    const result = await callJson(client, 'update_system_config', {
      changes: { dashboardName: 'Hub', routing: { skipAuth: true } },
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/routing/);
    const stored = readSettingsFile().systemConfig;
    expect(stored?.routing?.skipAuth).toBe(false);
    expect(stored?.dashboardName).toBeUndefined();
  });

  it('refuses to re-enable a key', async () => {
    const client = await connect('all-token');
    const result = await callJson(client, 'update_key', { id: 'group-key', enabled: true });
    expect(result.isError).toBe(true);
  });

  it('hides and refuses write tools in read-only mode', async () => {
    await setSystemConfig({ adminMcp: { enabled: true, readOnly: true } });
    const client = await connect('all-token');
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('list_servers');
    expect(names).not.toContain('create_group');
    const result = await callJson(client, 'create_group', { name: 'blocked' });
    expect(result.isError).toBe(true);
    expect(readSettingsFile().groups?.map((group) => group.name)).not.toContain('blocked');
  });

  it('lists only the tools a regular user may use, and enforces the same gates', async () => {
    const client = await connect('oauth-alice-bound');
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain('update_system_config');
    expect(names).not.toContain('get_logs');
    const servers = await callJson(client, 'list_servers');
    expect(servers.data.servers.map((entry: { name: string }) => entry.name)).not.toContain(
      'remote',
    );
    const denied = await callJson(client, 'update_system_config', {
      changes: { dashboardName: 'Hub' },
    });
    expect(denied.isError).toBe(true);
  });
});
