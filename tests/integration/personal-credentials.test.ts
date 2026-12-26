import { credentialBindingEvents } from '../../src/services/credentialBindingService.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { logger } from '../../src/utils/logger.js';
import {
  getGroups,
  getGroup,
  createNewGroup,
  updateExistingGroup,
  getGroupShareCandidates,
} from '../../src/controllers/groupController.js';
jest.mock('openid-client', () => ({}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { Server as McpServer } from '@modelcontextprotocol/server';
import request from 'supertest';
import {
  getServerDao,
  getUserDao,
  getCredentialBindingDao,
  getSystemConfigDao,
  getGroupDao,
  getBearerKeyDao,
  getBuiltinPromptDao,
  getBuiltinResourceDao,
} from '../../src/dao/DaoFactory.js';
import { auth } from '../../src/middlewares/auth.js';
import {
  sseUserContextMiddleware,
  userContextMiddleware,
} from '../../src/middlewares/userContext.js';
import {
  copyMyCredential,
  copyUserCredential,
  listUserCredentials,
  updateUserCredential,
  listMyCredentials,
  updateMyCredential,
} from '../../src/controllers/credentialBindingController.js';
import { getServerConfig, batchToggleTools } from '../../src/controllers/serverController.js';
import { getPrompt } from '../../src/controllers/promptController.js';
import {
  handleMcpPostRequest,
  handleSseConnection,
  handleMcpOtherRequest,
  transports,
} from '../../src/services/sseService.js';
import {
  createTransportFromConfig,
  initializeClientsFromSettings,
  cleanupAllServers,
  getServersInfo,
  getServerByName,
  updateServerInfoVisibility,
  removeServer,
  getServerConnectionStats,
  handleCallToolRequest,
  handleListToolsRequest,
  handleGetPromptRequest,
  handleReadResourceRequest,
} from '../../src/services/mcpService.js';
import { executeToolViaOpenAPI } from '../../src/controllers/openApiController.js';
import {
  removeServerToolEmbeddings,
  removeToolEmbeddings,
  saveToolsAsVectorEmbeddings,
} from '../../src/services/vectorSearchService.js';
import { PrincipalRuntimeService } from '../../src/services/principalRuntimeService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { createOAuthProvider } from '../../src/services/mcpOAuthProvider.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { clearSettingsCache, getNameSeparator } from '../../src/config/index.js';
import { createUserToken } from '../utils/testHelpers.js';
import {
  authenticatedRouteRateLimiter,
  mcpConnectionRateLimiter,
} from '../../src/utils/rateLimit.js';
import type { McpSettings } from '../../src/types/index.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));
jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  ...jest.requireActual('../../src/services/mcpOAuthProvider.js'),
  createOAuthProvider: jest.fn(),
}));
const mockActivityLogToolCall = jest.fn();
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: () => ({ logToolCall: mockActivityLogToolCall }),
}));
jest.mock('../../src/services/toolResultCompressionService.js', () => ({
  maybeCompressToolResult: (result: unknown) => result,
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: jest.fn(async () => ({ enabled: false })),
}));

const alice = 'alice@example.com';
const bob = 'bob@example.com';
let directory: string;
let server: HttpServer;
let baseUrl: string;
let app: express.Express;
const clients: Client[] = [];
const originalEnv = {
  path: process.env.MCPHUB_SETTING_PATH,
  key: process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY,
  useDb: process.env.USE_DB,
};
const fixture = path.resolve('tests/fixtures/credential-server.mjs');
const parseIdentity = (result: any) => JSON.parse(result.content[0].text);
const apiToken = (username: string) => createUserToken(username, username === 'admin');
const bind = (username: string, value: string) =>
  request(app)
    .put('/api/credentials/shared')
    .set('x-auth-token', apiToken(username))
    .send({ username: bob, values: { 'env.PERSONAL_KEY': value } });

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-personal-e2e-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  process.env.USE_DB = 'false';
  const settings: McpSettings = {
    mcpServers: {
      shared: {
        type: 'stdio',
        command: process.execPath,
        args: [fixture],
        owner: 'admin',
        visibility: 'public',
        startOnDemand: true,
        idleTimeoutMs: 200,
        env: { PERSONAL_KEY: 'org-must-never-be-used' },
        credentialTemplate: [{ target: 'env', name: 'PERSONAL_KEY' }],
      },
    },
    users: [alice, bob, 'admin'].map((username) => ({
      username,
      password: 'unused',
      isAdmin: username === 'admin',
    })),
    groups: [],
    bearerKeys: [alice, bob].map((username, index) => ({
      id: `personal-${index}`,
      name: username,
      token: `${username}-bearer`,
      kind: 'user',
      owner: username,
      enabled: true,
      accessType: 'all',
      createdAt: new Date().toISOString(),
    })),
    systemConfig: {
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
  app = express();
  app.use(express.json());
  app.use('/api', authenticatedRouteRateLimiter, auth, userContextMiddleware);
  app.post('/api/mcp/:serverName/prompts/:promptName', getPrompt);
  app.post('/api/tools/:serverName/:toolName', executeToolViaOpenAPI);
  app.get('/api/users/:username/credentials', listUserCredentials);
  app.put('/api/users/:username/credentials/:name', updateUserCredential);
  app.delete('/api/users/:username/credentials/:name', updateUserCredential);
  app.post('/api/credentials/:name/copy', copyMyCredential);
  app.post('/api/users/:username/credentials/:name/copy', copyUserCredential);
  app.get('/api/credentials', listMyCredentials);
  app.put('/api/credentials/:name', updateMyCredential);
  app.delete('/api/credentials/:name', updateMyCredential);
  app.get('/api/servers/:name', getServerConfig);
  app.post('/api/servers/:serverName/tools/toggle', batchToggleTools);
  app.get('/api/groups', getGroups);
  app.get('/api/groups/:id', getGroup);
  app.post('/api/groups', createNewGroup);
  app.put('/api/groups/:id', updateExistingGroup);
  app.get('/api/groups/:id/share-candidates', getGroupShareCandidates);
  app.get('/sse/:group', mcpConnectionRateLimiter, sseUserContextMiddleware, handleSseConnection);
  app.post('/mcp/:group', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
  app.get('/mcp/:group', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpOtherRequest);
  app.delete(
    '/mcp/:group',
    mcpConnectionRateLimiter,
    sseUserContextMiddleware,
    handleMcpOtherRequest,
  );
  server = await new Promise<HttpServer>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const address = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  for (const client of clients) await client.close();
  for (const entry of Object.values(transports)) await entry.transport.close();
  cleanupAllServers();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise((resolve) => setTimeout(resolve, 100));
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  for (const [name, value] of Object.entries({
    MCPHUB_SETTING_PATH: originalEnv.path,
    MCPHUB_CREDENTIAL_ENCRYPTION_KEY: originalEnv.key,
    USE_DB: originalEnv.useDb,
  })) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
});

const connect = async (username: string, serverName = 'shared') => {
  const client = new Client({ name: 'credential-e2e', version: '1' });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${serverName}`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${username}-bearer`,
          'x-personal-key': 'passthrough-must-not-win',
        },
      },
    }),
  );
  return client;
};

test.each([alice, 'admin'])(
  'policy restricts %s user keys before personal OAuth resolution across routes',
  async (username) => {
    const suffix = username === 'admin' ? 'admin' : 'user';
    const name = `policyOAuth-${suffix}`;
    const group = `policy-group-${suffix}`;
    const calls: string[] = [];
    const refreshes: string[] = [];
    app.post(`/policy-token-${suffix}`, express.urlencoded({ extended: false }), (req, res) => {
      refreshes.push(req.body.refresh_token);
      res.json({
        access_token: `fresh-${username}`,
        refresh_token: `refresh-${username}`,
        token_type: 'Bearer',
      });
    });
    app.post(`/policy-upstream-${suffix}`, async (req, res) => {
      if (req.headers.authorization !== `Bearer fresh-${username}`) {
        res.set('WWW-Authenticate', 'Bearer').status(401).end();
        return;
      }
      const upstream = new McpServer({ name, version: '1' }, { capabilities: { tools: {} } });
      upstream.setRequestHandler('tools/list', async () => ({
        tools: [
          'identity',
          'write',
          'new_tool',
          'search_tools',
          `${name}${getNameSeparator()}identity`,
        ].map((tool) => ({
          name: tool,
          inputSchema: { type: 'object' },
        })),
      }));
      upstream.setRequestHandler('tools/call', async (request) => {
        calls.push(request.params.name);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ credential: req.headers.authorization }) },
          ],
        };
      });
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void upstream.close();
      });
      await upstream.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
    const definition = await getServerDao().create({
      name,
      type: 'streamable-http',
      owner: 'admin',
      visibility: 'public',
      url: `${baseUrl}/policy-upstream-${suffix}`,
      oauth: {
        identityMode: 'personal',
        clientId: 'client',
        allowInsecureTokenEndpoint: true,
        authorizationServerMetadata: {
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/policy-token-${suffix}`,
          response_types_supported: ['code'],
          token_endpoint_auth_methods_supported: ['none'],
        },
      },
    });
    await getGroupDao().create({
      id: group,
      name: group,
      owner: 'admin',
      visibility: 'public',
      servers: [{ name, tools: 'all' }],
    });
    const key = await getBearerKeyDao().create({
      name: `policy-${suffix}`,
      token: `policy-${suffix}-bearer`,
      kind: 'user',
      owner: username,
      enabled: true,
      accessType: 'all',
      createdAt: new Date().toISOString(),
    });
    const { PersonalOAuthContext } = await import('../../src/services/personalOAuthService.js');
    const context = await PersonalOAuthContext.load(name, username, definition!);
    await context.persistTokens(name, {
      tokenIssuer: baseUrl,
      accessToken: `expired-${username}`,
      refreshToken: `refresh-${username}`,
    });
    jest.mocked(createOAuthProvider).mockImplementation(async (serverName, config) => {
      if (config.oauth?.identityMode !== 'personal') return undefined;
      return jest
        .requireActual('../../src/services/mcpOAuthProvider.js')
        .createOAuthProvider(serverName, config);
    });
    const rule = {
      id: `read-${suffix}`,
      effect: 'allow' as const,
      keyId: key!.id,
      groupId: group,
      serverId: definition!.id,
      tool: 'identity',
    };
    try {
      await getSystemConfigDao().update({ toolPolicies: [rule] });
      await initializeClientsFromSettings(true);
      const coldAcquire = jest.spyOn(PrincipalRuntimeService.prototype, 'acquire');
      try {
        for (const requested of ['search_tools', `${name}${getNameSeparator()}identity`]) {
          const denied = await UserContextService.getInstance().runWithContext(
            () =>
              RequestContextService.getInstance().runWithCustomRequestContext(
                { headers: {}, group: name, username, keyId: key!.id, keyKind: 'user' },
                () =>
                  handleCallToolRequest(
                    { params: { name: requested, arguments: { query: 'identity' } } },
                    { group: name },
                  ),
              ),
            { username, password: '', isAdmin: username === 'admin' },
          );
          expect(denied.isError).toBe(true);
          expect(coldAcquire).not.toHaveBeenCalled();
        }
        expect(refreshes).toEqual([]);
      } finally {
        coldAcquire.mockRestore();
      }
      const client = await connect(`policy-${suffix}`, group);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
        `${name}${getNameSeparator()}identity`,
      ]);
      expect(
        parseIdentity(await client.callTool({ name: `${name}${getNameSeparator()}identity` }))
          .credential,
      ).toBe(`Bearer fresh-${username}`);
      expect(refreshes).toEqual([`refresh-${username}`]);
      const acquire = jest.spyOn(PrincipalRuntimeService.prototype, 'acquire');
      const run = (route: string, toolName: string, wrapper = false) =>
        UserContextService.getInstance().runWithContext(
          () =>
            RequestContextService.getInstance().runWithCustomRequestContext(
              { headers: {}, group: route, username, keyId: key!.id, keyKind: 'user' },
              () =>
                handleCallToolRequest(
                  {
                    params: wrapper
                      ? { name: 'call_tool', arguments: { toolName } }
                      : { name: toolName, arguments: {} },
                  },
                  { group: route },
                ),
            ),
          { username, password: '', isAdmin: username === 'admin' },
        );
      try {
        for (const route of [name, '', '$smart', group, `$smart/${group}`]) {
          const tool =
            route === name
              ? 'identity'
              : `${name}${getNameSeparator()}${route.includes(group) ? 'write' : 'identity'}`;
          for (const wrapper of [false, true]) {
            acquire.mockClear();
            expect((await run(route, tool, wrapper)).isError).toBe(true);
            expect(acquire).not.toHaveBeenCalled();
          }
        }
        expect(calls).toEqual(['identity']);
        expect(mockActivityLogToolCall).toHaveBeenCalledWith(
          expect.objectContaining({
            server: name,
            keyId: key!.id,
            policy: expect.objectContaining({ decision: 'deny', reason: 'no-matching-allow' }),
          }),
        );
        acquire.mockClear();
        expect(
          parseIdentity(await run(`$smart/${group}`, `${name}${getNameSeparator()}identity`, true))
            .credential,
        ).toBe(`Bearer fresh-${username}`);
        expect(acquire).toHaveBeenCalled();
        await getSystemConfigDao().update({ toolPolicies: [{ ...rule, groupId: undefined }] });
        for (const route of [name, '', '$smart', group, `$smart/${group}`]) {
          const exposed = route === name ? 'identity' : `${name}${getNameSeparator()}identity`;
          expect(parseIdentity(await run(route, exposed)).credential).toBe(
            `Bearer fresh-${username}`,
          );
          expect(parseIdentity(await run(route, exposed, true)).credential).toBe(
            `Bearer fresh-${username}`,
          );
          expect(
            (await run(route, route === name ? 'new_tool' : `${name}${getNameSeparator()}new_tool`))
              .isError,
          ).toBe(true);
        }
        acquire.mockClear();
        expect((await run('$smart', `shared${getNameSeparator()}identity`, true)).isError).toBe(
          true,
        );
        expect(acquire).not.toHaveBeenCalled();
        await getGroupDao().update(group, { servers: [{ name, alias: 'personal', tools: 'all' }] });
        expect(
          parseIdentity(await run(group, `personal${getNameSeparator()}identity`)).credential,
        ).toBe(`Bearer fresh-${username}`);
        expect((await run(group, `personal${getNameSeparator()}write`)).isError).toBe(true);
        await getGroupDao().update(group, {
          servers: [{ name, preserveToolNames: true, tools: 'all' }],
        });
        expect(parseIdentity(await run(group, 'identity')).credential).toBe(
          `Bearer fresh-${username}`,
        );
        expect((await run(group, 'write')).isError).toBe(true);
        await getGroupDao().update(group, { servers: [{ name, tools: [] }] });
        expect((await run(group, `${name}${getNameSeparator()}identity`)).isError).toBe(true);
        await getGroupDao().update(group, { servers: [{ name, tools: 'all' }] });
        await getSystemConfigDao().update({
          toolPolicies: [rule, { id: 'block', effect: 'deny', keyId: key!.id, tool: 'identity' }],
        });
        acquire.mockClear();
        expect((await run(group, `${name}${getNameSeparator()}identity`)).isError).toBe(true);
        expect(acquire).not.toHaveBeenCalled();
        expect(mockActivityLogToolCall).toHaveBeenCalledWith(
          expect.objectContaining({
            policy: expect.objectContaining({ decision: 'deny', policyId: 'block' }),
          }),
        );
      } finally {
        acquire.mockRestore();
      }
    } finally {
      await getSystemConfigDao().update({ toolPolicies: [] });
      await getServerDao().delete(name);
      await getGroupDao().delete(group);
    }
  },
);

test('stdio rejects a positional option before launch but passes fixed option values literally', async () => {
  const { resolveCredentialBinding, saveCredentialBinding } = await import(
    '../../src/services/credentialBindingService.js'
  );
  const name = 'credential-boundary';
  const starts = path.join(directory, 'credential-boundary-starts.log');
  const definition = {
    type: 'stdio' as const,
    command: process.execPath,
    args: [fixture, '{{args.KEY}}'],
    env: { MCPHUB_TEST_START_LOG: starts },
    credentialTemplate: [{ target: 'args' as const, name: 'KEY' }],
  };
  const value = '--test-value';
  await saveCredentialBinding(name, alice, definition, { 'args.KEY': value });
  const positional = await resolveCredentialBinding(name, alice, definition);
  await expect(createTransportFromConfig(name, positional.config, alice)).rejects.toThrow(
    'Personal credentials cannot introduce command options',
  );
  expect(fs.existsSync(starts)).toBe(false);

  const fixed = await resolveCredentialBinding(name, alice, {
    ...definition,
    args: [fixture, '--key={{args.KEY}}'],
  });
  const client = new Client({ name: 'credential-boundary', version: '1' });
  try {
    await client.connect(await createTransportFromConfig(name, fixed.config, alice));
    const result = await client.callTool({ name: 'identity', arguments: {} });
    expect(parseIdentity(result).args).toEqual(['--key=' + value]);
    expect(fs.readFileSync(starts, 'utf8').trim().split('\n')).toHaveLength(1);
  } finally {
    await client.close();
  }
});

test('args credentials reach the child literally, isolate users, and redact failures', async () => {
  const name = 'argsShared';
  await getServerDao().create({
    name,
    type: 'stdio',
    command: process.execPath,
    args: [fixture, '{{args.KEY}}', '--again={{args.KEY}}', '$STATIC_ARG'],
    env: { STATIC_ARG: 'operator-value' },
    owner: 'admin',
    visibility: 'public',
    credentialTemplate: [{ target: 'args', name: 'KEY' }],
  });
  await initializeClientsFromSettings(false);
  const values = ['  alice "quoted" $STATIC_ARG ${HOME} {{args.KEY}} ;&  ', 'bob-secret'];
  const log = jest.spyOn(logger, 'error');
  const warn = jest.spyOn(logger, 'warn');
  const info = jest.spyOn(logger, 'log');
  try {
    for (const [index, username] of [alice, bob].entries()) {
      const saved = await request(app)
        .put(`/api/credentials/${name}`)
        .set('x-auth-token', apiToken(username))
        .send({ values: { 'args.KEY': values[index] } });
      expect(saved.status).toBe(200);
    }
    const [a, b] = await Promise.all([connect(alice, name), connect(bob, name)]);
    const toolName = (await a.listTools()).tools[0].name;
    const results = await Promise.all([a, b].map((client) => client.callTool({ name: toolName })));
    for (const [index, result] of results.entries()) {
      expect(parseIdentity(result).args).toEqual([
        values[index],
        `--again=${values[index]}`,
        'operator-value',
      ]);
    }
    const failure = await a.callTool({ name: toolName, arguments: { fail: true } });
    expect(failure.isError).toBe(true);
    expect(JSON.stringify(failure)).toContain('Unsupported input');
    expect(JSON.stringify(failure)).not.toContain('alice');
    const status = await request(app).get('/api/credentials').set('x-auth-token', apiToken(alice));
    expect(JSON.stringify(status.body)).not.toContain(values[0]);
    const config = await request(app)
      .get(`/api/servers/${name}`)
      .set('x-auth-token', apiToken(alice));
    expect(config.body.data.config).not.toHaveProperty('args');
    expect(JSON.stringify(log.mock.calls)).not.toContain('quoted');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('quoted');
    expect(JSON.stringify(info.mock.calls)).not.toContain('quoted');
    expect((await getServerDao().findById(name))?.args).toEqual([
      fixture,
      '{{args.KEY}}',
      '--again={{args.KEY}}',
      '$STATIC_ARG',
    ]);
    await request(app)
      .put(`/api/credentials/${name}`)
      .set('x-auth-token', apiToken(alice))
      .send({ values: { 'args.KEY': 'rotated-secret' } });
    expect(parseIdentity(await a.callTool({ name: toolName })).credential).toBe('rotated-secret');
    expect(parseIdentity(await b.callTool({ name: toolName })).credential).toBe(values[1]);
    await request(app).delete(`/api/credentials/${name}`).set('x-auth-token', apiToken(alice));
    expect((await a.callTool({ name: toolName })).isError).toBe(true);
    expect(parseIdentity(await b.callTool({ name: toolName })).credential).toBe(values[1]);
  } finally {
    log.mockRestore();
    warn.mockRestore();
    info.mockRestore();
    await getServerDao().delete(name);
    await initializeClientsFromSettings(true);
  }
});

test('dashboard bindings return self-scoped masked previews and preserve the shared safe view', async () => {
  expect(getServerConnectionStats()).toEqual({ total: 0, connected: 0, disconnected: 0 });
  expect((await request(app).get('/api/credentials')).status).toBe(401);
  expect((await bind(alice, 'alice-sentinel')).status).toBe(200);
  const aliceStatus = await request(app)
    .get('/api/credentials')
    .set('x-auth-token', apiToken(alice));
  expect(aliceStatus.body.data[0].configured).toBe(true);
  expect(aliceStatus.body.data[0].valuePreviews).toEqual({ 'env.PERSONAL_KEY': '••••inel' });
  expect(JSON.stringify(aliceStatus.body)).not.toContain('alice-sentinel');
  const bobStatus = await request(app).get('/api/credentials').set('x-auth-token', apiToken(bob));
  expect(bobStatus.body.data[0].configured).toBe(false);
  expect(bobStatus.body.data[0].valuePreviews).toEqual({});
  const config = await request(app).get('/api/servers/shared').set('x-auth-token', apiToken(alice));
  expect(config.body.data.config.configRestricted).toBe(true);
  expect(config.body.data.config.credentialTemplate).toEqual([
    { target: 'env', name: 'PERSONAL_KEY' },
  ]);
  expect(JSON.stringify(config.body)).not.toContain('org-must-never-be-used');
  expect(
    (
      await request(app)
        .put('/api/credentials/shared')
        .set('Authorization', `Bearer ${alice}-bearer`)
        .send({ values: { 'env.PERSONAL_KEY': 'bad' } })
    ).status,
  ).not.toBe(200);
});

test('admins receive masked target previews while preserving isolation and authentication', async () => {
  const endpoint = `/api/users/${encodeURIComponent(alice)}/credentials`;
  const values = { 'env.PERSONAL_KEY': 'admin-provisioned-sentinel' };
  await bind(bob, 'bob-admin-test');
  const a = await connect(alice);
  const b = await connect(bob);
  const toolName = `shared${getNameSeparator()}identity`;
  const update = (token: string, body = { values }) =>
    request(app).put(`${endpoint}/shared`).set('x-auth-token', token).send(body);
  expect((await update(apiToken(bob))).status).toBe(403);
  expect((await request(app).get(endpoint).set('x-auth-token', apiToken(bob))).status).toBe(403);
  expect(
    (await request(app).delete(`${endpoint}/shared`).set('x-auth-token', apiToken(bob))).status,
  ).toBe(403);
  expect((await update(apiToken('admin'))).status).toBe(200);
  expect(parseIdentity(await a.callTool({ name: toolName })).credential).toBe(
    values['env.PERSONAL_KEY'],
  );
  expect(parseIdentity(await b.callTool({ name: toolName })).credential).toBe('bob-admin-test');
  const status = await request(app).get(endpoint).set('x-auth-token', apiToken('admin'));
  expect(status.status).toBe(200);
  expect(status.body.data.find((entry: any) => entry.serverName === 'shared')).toMatchObject({
    configured: true,
    configuredSlots: ['env.PERSONAL_KEY'],
    updatedAt: expect.any(String),
    valuePreviews: { 'env.PERSONAL_KEY': '••••inel' },
  });
  expect(JSON.stringify(status.body)).not.toContain('admin-provisioned-sentinel');
  expect(JSON.stringify(status.body)).not.toContain('encryptedValues');
  expect((await update(apiToken('admin'), { values: { 'env.PERSONAL_KEY': '' } })).status).toBe(
    400,
  );
  for (const method of ['get', 'put', 'delete'] as const) {
    const suffix = method === 'get' ? '' : '/shared';
    expect(
      (
        await request(app)[method](`/api/users/missing/credentials${suffix}`)
          .set('x-auth-token', apiToken('admin'))
          .send({ values })
      ).status,
    ).toBe(404);
  }
  await getServerDao().create({
    name: 'admin-only-template',
    type: 'stdio',
    command: process.execPath,
    owner: 'admin',
    visibility: 'private',
    credentialTemplate: [{ target: 'env', name: 'PERSONAL_KEY' }],
  });
  await getServerDao().create({
    name: 'no-template',
    type: 'stdio',
    command: process.execPath,
    owner: 'admin',
    visibility: 'public',
  });
  try {
    for (const name of ['admin-only-template', 'no-template']) {
      for (const method of ['put', 'delete'] as const) {
        expect(
          (
            await request(app)[method](`${endpoint}/${name}`)
              .set('x-auth-token', apiToken('admin'))
              .send({ values })
          ).status,
        ).toBe(404);
      }
    }
    const list = await request(app).get(endpoint).set('x-auth-token', apiToken('admin'));
    expect(list.body.data.map((entry: any) => entry.serverName)).not.toContain(
      'admin-only-template',
    );
  } finally {
    await getServerDao().delete('admin-only-template');
    await getServerDao().delete('no-template');
  }
  const key = await getBearerKeyDao().create({
    name: 'admin-provisioner',
    token: 'admin-provisioner-test',
    kind: 'system',
    enabled: true,
    accessType: 'all',
    createdAt: new Date().toISOString(),
  });
  const config = await getSystemConfigDao().get();
  try {
    expect(
      (
        await request(app)
          .put(`${endpoint}/shared`)
          .set('Authorization', 'Bearer admin-provisioner-test')
          .send({ values })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .get('/api/credentials')
          .set('Authorization', 'Bearer admin-provisioner-test')
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .put(`${endpoint}/shared`)
          .set('Authorization', `Bearer ${alice}-bearer`)
          .send({ values })
      ).status,
    ).toBe(401);
    await getSystemConfigDao().update({ routing: { ...config!.routing!, skipAuth: true } });
    expect((await request(app).get(endpoint)).status).toBe(403);
    expect((await request(app).put(`${endpoint}/shared`).send({ values })).status).toBe(403);
    expect((await request(app).delete(`${endpoint}/shared`)).status).toBe(403);
  } finally {
    await getSystemConfigDao().update(config!);
    await getBearerKeyDao().delete(key.id);
  }
  expect(
    (await request(app).delete(`${endpoint}/shared`).set('x-auth-token', apiToken('admin'))).status,
  ).toBe(200);
  expect((await a.callTool({ name: toolName })).isError).toBe(true);
  expect(parseIdentity(await b.callTool({ name: toolName })).credential).toBe('bob-admin-test');
  await bind(alice, 'alice-sentinel');
  await a.close();
  await b.close();
});

test('real stdio calls resolve bearer owners, isolate simultaneous users, and reuse a principal across sessions', async () => {
  mockActivityLogToolCall.mockClear();
  await bind(bob, 'bob-sentinel');
  const [aliceClient, bobClient, anotherAliceClient] = await Promise.all([
    connect(alice),
    connect(bob),
    connect(alice),
  ]);
  const toolLists = await Promise.all([aliceClient.listTools(), bobClient.listTools()]);
  const toolName = toolLists[0].tools[0].name;
  expect(toolLists[0].tools.map((tool) => tool.name)).toEqual([toolName]);
  const results = await Promise.all(
    [aliceClient, bobClient, anotherAliceClient].map((client) =>
      client.callTool({ name: toolName, arguments: { delay: 30 } }),
    ),
  );
  const [a, b, a2] = results.map(parseIdentity);
  expect(a.credential).toBe('alice-sentinel');
  expect(b.credential).toBe('bob-sentinel');
  expect(a2.pid).toBe(a.pid);
  expect(b.pid).not.toBe(a.pid);
  expect(a.masterKeyInherited).toBe(false);

  const activity = mockActivityLogToolCall.mock.calls
    .map(([entry]) => entry)
    .find(
      (entry) =>
        entry.server === 'shared' &&
        entry.tool === 'identity' &&
        JSON.stringify(entry.output).includes('alice-sentinel'),
    );
  expect(activity).toEqual(
    expect.objectContaining({
      hasCredentialTemplate: true,
      output: expect.objectContaining({ content: expect.any(Array) }),
    }),
  );
  expect(JSON.stringify(activity?.output)).toContain('alice-sentinel');
  const promptName = (await aliceClient.listPrompts()).prompts[0].name;
  const prompt = await aliceClient.getPrompt({ name: promptName });
  expect(JSON.parse((prompt.messages[0].content as { text: string }).text).credential).toBe(
    'alice-sentinel',
  );
  expect(
    JSON.parse(
      (await bobClient.readResource({ uri: 'personal://identity' })).contents[0].text as string,
    ).credential,
  ).toBe('bob-sentinel');
  expect((await getServersInfo()).map((info) => info.name)).toEqual(['shared']);
  expect(JSON.stringify(await getServersInfo())).not.toContain('sentinel');

  await bind(alice, 'alice-rotated');
  const rotated = parseIdentity(await aliceClient.callTool({ name: toolName }));
  expect(rotated.credential).toBe('alice-rotated');
  expect(rotated.pid).not.toBe(a.pid);
  const bobAfter = parseIdentity(await bobClient.callTool({ name: toolName }));
  expect(bobAfter.credential).toBe('bob-sentinel');
  await request(app).delete('/api/credentials/shared').set('x-auth-token', apiToken(alice));
  const missing = await aliceClient.callTool({ name: toolName });
  expect(missing.isError).toBe(true);
  expect(JSON.stringify(missing)).toContain('Credentials');
  expect(JSON.stringify(missing)).not.toContain('org-must-never-be-used');

  await getBuiltinPromptDao().create({ name: 'builtin-example', template: 'Hello' });
  await getBuiltinResourceDao().create({
    name: 'Example',
    uri: 'builtin://example',
    content: 'Hello',
  });
  const builtinResults = await UserContextService.getInstance().runWithContext(
    () =>
      Promise.all([
        handleGetPromptRequest({ params: { name: 'builtin-example' } }, { group: 'shared' }),
        handleReadResourceRequest({ params: { uri: 'builtin://example' } }, { group: 'shared' }),
      ]),
    { username: alice, password: '', isAdmin: false },
  );
  expect(builtinResults[0].messages[0].content.text).toBe('Hello');
  expect(builtinResults[1].contents[0].text).toBe('Hello');

  // Activity, including a call longer than the idle timeout, keeps a child alive.
  const slow = parseIdentity(
    await bobClient.callTool({ name: toolName, arguments: { delay: 350 } }),
  );
  const beforeIdle = parseIdentity(await bobClient.callTool({ name: toolName }));
  expect(slow.pid).toBe(beforeIdle.pid);
  await new Promise((resolve) => setTimeout(resolve, 350));
  const afterIdle = parseIdentity(await bobClient.callTool({ name: toolName }));
  expect(afterIdle.pid).not.toBe(beforeIdle.pid);
});

test('a session/JWT principal can invoke directly, while an absent principal cannot borrow a binding', async () => {
  await bind(alice, 'literal-${PERSONAL_KEY}');
  const result = await UserContextService.getInstance().runWithContext(
    () =>
      handleCallToolRequest(
        {
          params: {
            name: 'call_tool',
            arguments: { toolName: `shared${getNameSeparator()}identity` },
          },
        },
        { server: 'shared' },
      ),
    { username: alice, password: '', isAdmin: false },
  );
  expect(result.isError).not.toBe(true);
  expect(parseIdentity(result).credential).toBe('literal-${PERSONAL_KEY}');
  const dashboard = await UserContextService.getInstance().runWithContext(
    async () => ({
      servers: await getServersInfo(),
      result: await handleCallToolRequest(
        { params: { name: 'call_tool', arguments: { toolName: 'identity' } } },
        { server: 'shared' },
      ),
    }),
    { username: alice, password: '', isAdmin: false },
  );
  expect(dashboard.servers).toHaveLength(1);
  expect(dashboard.servers[0].tools).toHaveLength(1);
  expect(dashboard.servers[0].config?.credentialTemplate).toEqual([
    { target: 'env', name: 'PERSONAL_KEY' },
  ]);
  expect(JSON.stringify(dashboard.servers)).not.toContain('literal-${PERSONAL_KEY}');
  expect(parseIdentity(dashboard.result).credential).toBe('literal-${PERSONAL_KEY}');
  const anonymous = await UserContextService.getInstance().runWithContext(() =>
    handleCallToolRequest(
      { params: { name: 'call_tool', arguments: { toolName: 'identity' } } },
      { server: 'shared', group: 'shared' },
    ),
  );
  expect(anonymous.isError).toBe(true);
  expect(JSON.stringify(anonymous)).toContain('Credentials');
});

test('HTTP and OpenAPI resolve the latest personal headers without passthrough or parameter overrides', async () => {
  app.post('/upstream', async (req, res) => {
    const upstream = new McpServer(
      { name: 'http-fixture', version: '1' },
      { capabilities: { tools: {} } },
    );
    upstream.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'identity', inputSchema: { type: 'object' } }],
    }));
    upstream.setRequestHandler('tools/call', async () => ({
      content: [
        { type: 'text', text: JSON.stringify({ credential: req.headers['x-personal-key'] }) },
      ],
    }));
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void upstream.close();
    });
    await upstream.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.get('/api-upstream', (req, res) => {
    res.json({ credential: req.headers['x-personal-key'] });
  });
  const credentialTemplate = [{ target: 'headers' as const, name: 'X-Personal-Key' }];
  await getServerDao().create({
    name: 'httpShared',
    type: 'streamable-http',
    oauth: {},
    url: `${baseUrl}/upstream`,
    owner: 'admin',
    visibility: 'public',
    credentialTemplate,
    passthroughHeaders: ['x-personal-key'],
  });
  await getServerDao().create({
    name: 'apiShared',
    type: 'openapi',
    owner: 'admin',
    visibility: 'public',
    credentialTemplate,
    openapi: {
      schema: {
        openapi: '3.0.0',
        info: { title: 'Personal fixture', version: '1' },
        servers: [{ url: baseUrl }],
        paths: {
          '/api-upstream': {
            get: {
              operationId: 'identity',
              parameters: [{ name: 'x-personal-key', in: 'header', schema: { type: 'string' } }],
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      },
      passthroughHeaders: ['x-personal-key'],
    },
  });
  await initializeClientsFromSettings(false);
  for (const serverName of ['httpShared', 'apiShared']) {
    for (const username of [alice, bob]) {
      const saved = await request(app)
        .put(`/api/credentials/${serverName}`)
        .set('x-auth-token', apiToken(username))
        .send({ values: { 'headers.X-Personal-Key': `${username}-http` } });
      expect(saved.status).toBe(200);
    }
    const [a, b] = await Promise.all([connect(alice, serverName), connect(bob, serverName)]);
    const toolName = (await a.listTools()).tools[0].name;
    const results = await Promise.all(
      [a, b].map((client) =>
        client.callTool({
          name: toolName,
          arguments: { 'x-personal-key': 'parameter-must-not-win' },
        }),
      ),
    );
    expect(results.map(parseIdentity).map((item) => item.credential)).toEqual([
      `${alice}-http`,
      `${bob}-http`,
    ]);
    await request(app)
      .put(`/api/credentials/${serverName}`)
      .set('x-auth-token', apiToken(alice))
      .send({ values: { 'headers.X-Personal-Key': 'alice-latest' } });
    expect(parseIdentity(await a.callTool({ name: toolName })).credential).toBe('alice-latest');
  }
  expect(createOAuthProvider).not.toHaveBeenCalled();
});

test('a header slot prefix reaches the upstream once, whether or not users enter it', async () => {
  app.post('/prefix-upstream', async (req, res) => {
    const upstream = new McpServer(
      { name: 'prefix-fixture', version: '1' },
      { capabilities: { tools: {} } },
    );
    upstream.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'identity', inputSchema: { type: 'object' } }],
    }));
    upstream.setRequestHandler('tools/call', async () => ({
      content: [{ type: 'text', text: JSON.stringify({ credential: req.headers.authorization }) }],
    }));
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void upstream.close();
    });
    await upstream.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  await getServerDao().create({
    name: 'prefixShared',
    type: 'streamable-http',
    url: `${baseUrl}/prefix-upstream`,
    owner: 'admin',
    visibility: 'public',
    credentialTemplate: [
      { target: 'headers', name: 'Authorization', label: 'API token', prefix: 'Bearer ' },
    ],
  });
  await initializeClientsFromSettings(false);
  const listed = await request(app).get('/api/credentials').set('x-auth-token', apiToken(alice));
  expect(
    listed.body.data.find((entry: { serverName: string }) => entry.serverName === 'prefixShared')
      .credentialTemplate,
  ).toEqual([{ target: 'headers', name: 'Authorization', label: 'API token', prefix: 'Bearer ' }]);
  for (const [username, value] of [
    [alice, 'alice-token'],
    [bob, 'Bearer bob-token'],
  ]) {
    const saved = await request(app)
      .put('/api/credentials/prefixShared')
      .set('x-auth-token', apiToken(username))
      .send({ values: { 'headers.Authorization': value } });
    expect(saved.status).toBe(200);
  }
  const [a, b] = await Promise.all([connect(alice, 'prefixShared'), connect(bob, 'prefixShared')]);
  const toolName = (await a.listTools()).tools[0].name;
  const results = await Promise.all([a, b].map((client) => client.callTool({ name: toolName })));
  expect(results.map(parseIdentity).map((item) => item.credential)).toEqual([
    'Bearer alice-token',
    'Bearer bob-token',
  ]);
});

test('group visibility composes with personal credentials and revokes existing MCP sessions', async () => {
  const groupDao = getGroupDao();
  const group = await groupDao.create({
    name: 'shared-team',
    owner: 'admin',
    visibility: 'group',
    sharedWithUsers: [alice],
    servers: ['shared'],
  });
  const legacy = await groupDao.create({
    name: 'legacy-team',
    owner: 'admin',
    servers: ['shared'],
  });
  await bind(alice, 'alice-group-sentinel');
  const client = await connect(alice, group.name);
  const toolName = (await client.listTools()).tools[0].name;
  expect(parseIdentity(await client.callTool({ name: toolName, arguments: {} })).credential).toBe(
    'alice-group-sentinel',
  );
  const legacyClient = await connect(bob, legacy.name);
  expect((await legacyClient.listTools()).tools).toHaveLength(1);
  const initialize = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'group-test', version: '1' },
    },
  };
  const denied = await request(app)
    .post('/mcp/shared-team')
    .set('Authorization', `Bearer ${bob}-bearer`)
    .set('Accept', 'application/json, text/event-stream')
    .send(initialize);
  expect(denied.status).toBe(403);
  for (const route of ['/mcp/$smart%2Fshared-team', `/mcp/${group.id}`]) {
    const response = await request(app)
      .post(route)
      .set('Authorization', `Bearer ${bob}-bearer`)
      .set('Accept', 'application/json, text/event-stream')
      .send(initialize);
    expect(response.status).toBe(403);
  }
  const sseDenied = await request(app)
    .get('/sse/shared-team')
    .set('Authorization', `Bearer ${bob}-bearer`);
  expect(sseDenied.status).toBe(403);
  await getBearerKeyDao().create({
    name: 'unrelated-scope',
    token: 'unrelated-scope-token',
    kind: 'system',
    enabled: true,
    accessType: 'groups',
    allowedGroups: ['other-team'],
    createdAt: new Date().toISOString(),
  });
  const scoped = await request(app)
    .post('/mcp/shared-team')
    .set('Authorization', 'Bearer unrelated-scope-token')
    .set('Accept', 'application/json, text/event-stream')
    .send(initialize);
  expect(scoped.status).toBe(401);
  await groupDao.update(group.id, { sharedWithUsers: [] });
  await expect(client.listTools()).rejects.toThrow(/Group access denied/);
  // Restore for SDK session cleanup.
  await groupDao.update(group.id, { sharedWithUsers: [alice] });
});

test('group APIs validate visibility, sanitize nested metadata, and keep sharing read-only', async () => {
  const created = await request(app)
    .post('/api/groups')
    .set('x-auth-token', apiToken(alice))
    .send({ name: 'new-private', servers: ['shared'] });
  expect(created.status).toBe(201);
  expect(created.body.data.visibility).toBe('private');
  const invalid = await request(app)
    .put(`/api/groups/${created.body.data.id}`)
    .set('x-auth-token', apiToken(alice))
    .send({ visibility: 'shared' });
  expect(invalid.status).toBe(400);
  await getServerDao().create({
    name: 'hidden-server',
    owner: 'admin',
    visibility: 'private',
    type: 'stdio',
    command: 'unused',
  });
  const group = await getGroupDao().create({
    name: 'metadata-team',
    owner: 'admin',
    visibility: 'public',
    servers: [
      { name: 'hidden-server', alias: 'secret-alias', tools: ['secret-tool'] },
      { name: 'shared', tools: 'all' },
    ],
  });
  const detail = await request(app)
    .get(`/api/groups/${group.id}`)
    .set('x-auth-token', apiToken(alice));
  expect(detail.body.data.servers.map((s: any) => s.name)).toEqual(['shared']);
  expect(JSON.stringify(detail.body)).not.toContain('secret');
  const listing = await request(app).get('/api/groups').set('x-auth-token', apiToken(alice));
  expect(listing.body.data.some((g: any) => g.name === 'legacy-team')).toBe(false);
  expect(JSON.stringify(listing.body)).not.toContain('secret');
  const edit = await request(app)
    .put(`/api/groups/${group.id}`)
    .set('x-auth-token', apiToken(alice))
    .send({ visibility: 'private' });
  expect(edit.status).toBe(404);
  const candidates = await request(app)
    .get(`/api/groups/${group.id}/share-candidates`)
    .set('x-auth-token', apiToken(alice));
  expect(candidates.status).toBe(404);
});

test.each([false, true])(
  'qualified dashboard calls prefer the explicit server (reverse order: %s)',
  async (reverse) => {
    const names = reverse ? ['demo-cred', 'demo'] : ['demo', 'demo-cred'];
    for (const name of names) {
      await getServerDao().create({
        name,
        type: 'stdio',
        command: process.execPath,
        args: [fixture],
        owner: 'admin',
        visibility: 'public',
        startOnDemand: true,
        ...(name === 'demo-cred'
          ? {
              credentialTemplate: [{ target: 'env' as const, name: 'PERSONAL_KEY' }],
            }
          : {}),
      });
    }
    await initializeClientsFromSettings(true);
    const acquire = jest.spyOn(PrincipalRuntimeService.prototype, 'acquire');
    try {
      const binding = await request(app)
        .put('/api/credentials/demo-cred')
        .set('x-auth-token', apiToken(alice))
        .send({ values: { 'env.PERSONAL_KEY': 'prefix-sentinel' } });
      expect(binding.status).toBe(200);
      for (const toolName of [`demo-cred${getNameSeparator()}identity`, 'identity']) {
        acquire.mockClear();
        const response = await request(app)
          .post(`/api/tools/demo-cred/${toolName}`)
          .set('x-auth-token', apiToken(alice))
          .send({});
        expect(response.status).toBe(200);
        expect(response.body.isError).not.toBe(true);
        expect(parseIdentity(response.body).credential).toBe('prefix-sentinel');
        expect(acquire.mock.calls.map(([name]) => name)).toEqual(['demo-cred']);
      }
      acquire.mockClear();
      const invalid = await request(app)
        .post('/api/tools/missing-server/demo-cred-identity')
        .set('x-auth-token', apiToken(alice))
        .send({});
      expect(invalid.status).toBe(500);
      expect(invalid.body.message).toContain('Tool not available');
      expect(acquire).not.toHaveBeenCalled();
      await request(app).delete('/api/credentials/demo-cred').set('x-auth-token', apiToken(alice));
      const missing = await request(app)
        .post('/api/tools/demo-cred/demo-cred-identity')
        .set('x-auth-token', apiToken(alice))
        .send({});
      expect(missing.body.isError).toBe(true);
      expect(JSON.stringify(missing.body)).toContain('Credentials');
    } finally {
      acquire.mockRestore();
      for (const name of names) await getServerDao().delete(name);
      await initializeClientsFromSettings(true);
    }
  },
);

test('REST prompts bind both URL targets and acquire only the requested personal runtime', async () => {
  const names = ['prompt-target', 'prompt-peer'];
  for (const name of names) {
    await getServerDao().create({
      name,
      type: 'stdio',
      command: process.execPath,
      args: [fixture],
      owner: 'admin',
      visibility: 'public',
      startOnDemand: true,
      credentialTemplate: [{ target: 'env', name: 'PERSONAL_KEY' }],
    });
  }
  await initializeClientsFromSettings(true);
  const builtin = await getBuiltinPromptDao().create({
    name: 'identity',
    template: 'Wrong target',
  });
  const acquire = jest.spyOn(PrincipalRuntimeService.prototype, 'acquire');
  try {
    for (const name of names) {
      const binding = await request(app)
        .put(`/api/credentials/${name}`)
        .set('x-auth-token', apiToken(alice))
        .send({ values: { 'env.PERSONAL_KEY': name } });
      expect(binding.status).toBe(200);
    }
    const invoke = (serverName: string, promptName: string, bodyName: string) =>
      request(app)
        .post(`/api/mcp/${serverName}/prompts/${promptName}`)
        .set('x-auth-token', apiToken(alice))
        .send({ name: bodyName });
    acquire.mockClear();
    const response = await invoke('prompt-target', 'identity', 'prompt-peer-identity');
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body.data.messages[0].content.text).credential).toBe(
      'prompt-target',
    );
    expect(acquire.mock.calls.map(([name]) => name)).toEqual(['prompt-target']);

    acquire.mockClear();
    expect((await invoke('missing-server', 'identity', 'prompt-target-identity')).status).toBe(500);
    expect(acquire).not.toHaveBeenCalled();

    await getServerDao().updatePrompts('prompt-target', {
      [`prompt-target${getNameSeparator()}identity`]: { enabled: false },
    });
    expect((await invoke('prompt-target', 'identity', 'identity')).status).toBe(500);
  } finally {
    acquire.mockRestore();
    await getBuiltinPromptDao().delete(builtin.id);
    for (const name of names) await removeServer(name);
  }
});

test.each(['-', '__'])(
  'group calls select the longest exposed alias with separator %s',
  async (separator) => {
    const previousSeparator = getNameSeparator();
    await getSystemConfigDao().update({ nameSeparator: separator });
    clearSettingsCache();
    await bind(alice, 'alias-sentinel');
    const name = 'x';
    await getServerDao().create({
      name,
      type: 'stdio',
      command: process.execPath,
      args: [fixture],
      owner: 'admin',
      visibility: 'public',
      startOnDemand: true,
      credentialTemplate: [{ target: 'env', name: 'PERSONAL_KEY' }],
    });
    await request(app)
      .put(`/api/credentials/${name}`)
      .set('x-auth-token', apiToken(alice))
      .send({ values: { 'env.PERSONAL_KEY': 'alias-sentinel' } });
    const group = await getGroupDao().create({
      name: 'prefix-alias-team',
      owner: 'admin',
      visibility: 'public',
      servers: [
        { name: 'shared', alias: 'demo', tools: 'all' },
        { name, alias: `demo${separator}cred`, tools: 'all' },
      ],
    });
    await initializeClientsFromSettings(true);
    const acquire = jest.spyOn(PrincipalRuntimeService.prototype, 'acquire');
    try {
      await UserContextService.getInstance().runWithContext(
        () =>
          RequestContextService.getInstance().runWithCustomRequestContext(
            { headers: {}, group: group.name },
            async () => {
              const result = await handleListToolsRequest({}, { group: 'missing-group' });
              expect(result.tools.map((tool) => tool.name).sort()).toEqual(
                [`demo${separator}identity`, `demo${separator}cred${separator}identity`].sort(),
              );
            },
          ),
        { username: alice, password: '', isAdmin: false },
      );
      for (const smart of [false, true]) {
        acquire.mockClear();
        const toolName = `demo${separator}cred${separator}identity`;
        const result = await UserContextService.getInstance().runWithContext(
          () =>
            handleCallToolRequest(
              {
                params: smart ? { name: 'call_tool', arguments: { toolName } } : { name: toolName },
              },
              { group: group.name },
            ),
          { username: alice, password: '', isAdmin: false },
        );
        expect(result.isError).not.toBe(true);
        expect(parseIdentity(result).credential).toBe('alias-sentinel');
        expect(acquire.mock.calls.map(([serverName]) => serverName)).toEqual([name]);
      }
    } finally {
      acquire.mockRestore();
      await getGroupDao().delete(group.id);
      await getServerDao().delete(name);
      await getSystemConfigDao().update({ nameSeparator: previousSeparator });
      clearSettingsCache();
      await initializeClientsFromSettings(true);
    }
  },
);

test('upstream tool errors preserve diagnosis, redact personal values, and keep the runtime reusable', async () => {
  await bind(alice, 'opaque-personal-sentinel');
  const client = await connect(alice);
  const name = `shared${getNameSeparator()}identity`;
  const before = parseIdentity(await client.callTool({ name }));
  const failure = await client.callTool({ name, arguments: { fail: true } });
  expect(failure.isError).toBe(true);
  expect(JSON.stringify(failure)).toContain('Unsupported input');
  expect(JSON.stringify(failure)).toContain('callTool');
  expect(JSON.stringify(failure)).not.toContain('opaque-personal-sentinel');
  expect(JSON.stringify(failure)).not.toContain('Check your binding');
  const after = parseIdentity(await client.callTool({ name }));
  expect(after.pid).toBe(before.pid);
});

test.each(['idle-expiry', 'restart'] as const)(
  'personal OAuth recovers after %s without replaying calls or replacing another user',
  async (scenario) => {
    const name = `sessionRecovery-${scenario}`;
    const endpoint = `/session-recovery-${scenario}`;
    const sessions = new Map<
      string,
      { transport: NodeStreamableHTTPServerTransport; owner: string }
    >();
    const resources: { transport: NodeStreamableHTTPServerTransport; upstream: McpServer }[] = [];
    const handshakes: string[] = [];
    const calls: string[] = [];
    const { PersonalOAuthContext } = await import('../../src/services/personalOAuthService.js');
    app.all(endpoint, async (req, res) => {
      const sid = req.headers['mcp-session-id'] as string | undefined;
      if (sid) {
        const session = sessions.get(sid);
        if (!session) {
          res.status(404).json({
            jsonrpc: '2.0',
            id: req.body?.id ?? null,
            error: {
              code: -32001,
              message:
                'Session not found. Please re-initialize by calling initialize without mcp-session-id header.',
            },
          });
          return;
        }
        expect(req.headers.authorization).toBe(session.owner);
        await session.transport.handleRequest(req, res, req.body);
        return;
      }
      if (req.body?.method !== 'initialize') {
        res.status(400).end();
        return;
      }
      const owner = req.headers.authorization!;
      handshakes.push(owner);
      const upstream = new McpServer({ name, version: '1' }, { capabilities: { tools: {} } });
      upstream.setRequestHandler('tools/list', async () => ({
        tools: [
          {
            name: 'write',
            inputSchema: { type: 'object' },
          },
        ],
      }));
      upstream.setRequestHandler('tools/call', async () => {
        calls.push(owner);
        return { content: [{ type: 'text', text: JSON.stringify({ credential: owner }) }] };
      });
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (sessionId) => {
          sessions.set(sessionId, { transport, owner });
        },
      });
      resources.push({ transport, upstream });
      await upstream.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
    await getServerDao().create({
      name,
      type: 'streamable-http',
      owner: 'admin',
      visibility: 'public',
      url: `${baseUrl}${endpoint}`,
      idleTimeoutMs: 60_000,
      oauth: { identityMode: 'personal', clientId: 'client' },
    });
    const definition = (await getServerDao().findById(name))!;
    for (const username of [alice, bob]) {
      const context = await PersonalOAuthContext.load(name, username, definition);
      await context.persistTokens(name, { accessToken: `session-token-${username}` });
    }
    jest.mocked(createOAuthProvider).mockImplementation(async (serverName, config) => {
      if (config.oauth?.identityMode !== 'personal') return undefined;
      return jest
        .requireActual('../../src/services/mcpOAuthProvider.js')
        .createOAuthProvider(serverName, config);
    });
    await initializeClientsFromSettings(true);
    try {
      const [a, b] = await Promise.all([connect(alice, name), connect(bob, name)]);
      const tool = `${name}${getNameSeparator()}write`;
      const aOwner = `Bearer session-token-${alice}`;
      const bOwner = `Bearer session-token-${bob}`;
      expect(parseIdentity(await a.callTool({ name: tool })).credential).toBe(aOwner);
      expect(parseIdentity(await b.callTool({ name: tool })).credential).toBe(bOwner);
      const savedBindings = await Promise.all(
        [alice, bob].map((username) => getCredentialBindingDao().get(name, username)),
      );
      // Drop only the server-side session registration: the TCP connection and
      // OAuth grant are still valid, as with a real upstream session eviction.
      for (const [sid, session] of sessions) {
        if (scenario === 'restart' || session.owner === aOwner) sessions.delete(sid);
      }
      const before = calls.length;
      const failures = await Promise.all([a.callTool({ name: tool }), a.callTool({ name: tool })]);
      expect(failures.every((result) => result.isError)).toBe(true);
      expect(failures.every((result) => JSON.stringify(result).includes('Session not found'))).toBe(
        true,
      );
      expect(calls).toHaveLength(before); // No automatic write replay.
      const recovered = await Promise.all([a.callTool({ name: tool }), a.callTool({ name: tool })]);
      expect(recovered.map(parseIdentity).map((result) => result.credential)).toEqual([
        aOwner,
        aOwner,
      ]);
      expect(handshakes.filter((owner) => owner === aOwner)).toHaveLength(2);
      if (scenario === 'restart') {
        expect((await b.callTool({ name: tool })).isError).toBe(true);
        expect(parseIdentity(await b.callTool({ name: tool })).credential).toBe(bOwner);
        expect(handshakes.filter((owner) => owner === bOwner)).toHaveLength(2);
      } else {
        expect(parseIdentity(await b.callTool({ name: tool })).credential).toBe(bOwner);
        expect(handshakes.filter((owner) => owner === bOwner)).toHaveLength(1);
      }
      expect(
        await Promise.all(
          [alice, bob].map((username) => getCredentialBindingDao().get(name, username)),
        ),
      ).toEqual(savedBindings);
    } finally {
      jest.mocked(createOAuthProvider).mockReset();
      await getCredentialBindingDao().delete({ serverName: name });
      await getServerDao().delete(name);
      for (const { transport, upstream } of resources) {
        await transport.close();
        await upstream.close();
      }
    }
  },
);

test('HTTP handshake failures survive acquisition wrappers without credential blame or secret logs', async () => {
  app.post('/unavailable-upstream', (_req, res) =>
    res.status(503).send('Temporary upstream outage; opaque-http-sentinel'),
  );
  await getServerDao().create({
    name: 'unavailableHttp',
    type: 'streamable-http',
    oauth: {},
    url: `${baseUrl}/unavailable-upstream`,
    owner: 'admin',
    visibility: 'public',
    credentialTemplate: [{ target: 'headers', name: 'X-Personal-Key' }],
  });
  await initializeClientsFromSettings(false);
  await request(app)
    .put('/api/credentials/unavailableHttp')
    .set('x-auth-token', apiToken(alice))
    .send({ values: { 'headers.X-Personal-Key': 'opaque-http-sentinel' } });
  const log = jest.spyOn(logger, 'error');
  try {
    const failure = await UserContextService.getInstance().runWithContext(
      () =>
        handleCallToolRequest(
          { params: { name: 'identity' } },
          { server: 'unavailableHttp', group: 'unavailableHttp' },
        ),
      { username: alice, password: '', isAdmin: false },
    );
    expect(failure.isError).toBe(true);
    expect(JSON.stringify(failure)).toContain('unavailableHttp');
    expect(JSON.stringify(failure)).toContain('connect');
    expect(JSON.stringify(failure)).toContain('503');
    expect(JSON.stringify(failure)).not.toMatch(
      /opaque-http-sentinel|Check your binding|Unable to resolve personal credentials/,
    );
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('opaque-http-sentinel');
  } finally {
    log.mockRestore();
  }
});

const originalLiteralHeader = process.env.LITERAL_HEADER;
afterAll(() => {
  if (originalLiteralHeader === undefined) delete process.env.LITERAL_HEADER;
  else process.env.LITERAL_HEADER = originalLiteralHeader;
});

const settleUntil = async (done: () => boolean) => {
  for (let attempt = 0; attempt < 100 && !done(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

test('a per-user connect adds the tools it lists, and removes by name only the disabled ones', async () => {
  const save = jest.mocked(saveToolsAsVectorEmbeddings);
  const removeServer = jest.mocked(removeServerToolEmbeddings);
  const removeTools = jest.mocked(removeToolEmbeddings);
  const name = `shared${getNameSeparator()}identity`;
  save.mockClear();
  // A rotated binding forces a fresh per-user runtime on the next request.
  await bind(alice, 'index-sentinel');
  await (await connect(alice)).listTools();
  await settleUntil(() => save.mock.calls.length > 0);
  // One user's list is not the whole server's: add and refresh, never prune
  expect(save).toHaveBeenCalledWith('shared', [expect.objectContaining({ name })], {
    partial: true,
  });
  expect(JSON.stringify(save.mock.calls)).not.toContain('index-sentinel');

  const original = (await getServerDao().findById('shared'))?.tools ?? {};
  await getServerDao().updateTools('shared', { identity: { enabled: false } });
  try {
    save.mockClear();
    removeServer.mockClear();
    removeTools.mockClear();
    // The tools config is part of the runtime revision, so this reconnects.
    await (await connect(alice)).listTools();
    await settleUntil(() => removeTools.mock.calls.length > 0);
    expect(removeTools).toHaveBeenCalledWith('shared', [name]);
    expect(removeServer).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  } finally {
    await getServerDao().updateTools('shared', original);
  }
});

test('a user who sees fewer tools does not remove the others from the shared index', async () => {
  const save = jest.mocked(saveToolsAsVectorEmbeddings);
  const removeServer = jest.mocked(removeServerToolEmbeddings);
  const removeTools = jest.mocked(removeToolEmbeddings);
  const separator = getNameSeparator();
  const listedNames = (call: unknown[]) => (call[1] as Array<{ name: string }>).map((t) => t.name);

  // Alice's credential lists identity and rotate_identity, Bob's only identity
  await bind(alice, 'full-alice');
  save.mockClear();
  await (await connect(alice)).listTools();
  await settleUntil(() => save.mock.calls.length > 0);
  expect(listedNames(save.mock.calls[0])).toEqual([
    `shared${separator}identity`,
    `shared${separator}rotate_identity`,
  ]);

  await bind(bob, 'bob-only');
  save.mockClear();
  removeServer.mockClear();
  removeTools.mockClear();
  await (await connect(bob)).listTools();
  await settleUntil(() => save.mock.calls.length > 0);

  expect(listedNames(save.mock.calls[0])).toEqual([`shared${separator}identity`]);
  // partial: the vector store leaves rotate_identity's row alone
  expect(save.mock.calls[0][2]).toEqual({ partial: true });
  expect(removeServer).not.toHaveBeenCalled();
  expect(removeTools).not.toHaveBeenCalled();
});

test('a runtime keeps active leases and idle catalogs after its own token refresh but rejects external rotation', async () => {
  const { PersonalOAuthContext, personalOAuthContexts } = await import(
    '../../src/services/personalOAuthService.js'
  );
  await getServerDao().create({
    name: 'refreshOAuth',
    type: 'streamable-http',
    owner: 'admin',
    visibility: 'public',
    url: `${baseUrl}/unused`,
    oauth: { identityMode: 'personal' },
    idleTimeoutMs: 20,
  });
  const close = jest.fn();
  let runtimeContext: InstanceType<typeof PersonalOAuthContext> | undefined;
  const connectRuntime = jest.fn(
    async (name: string, config: import('../../src/types/index.js').ServerConfig) => {
      runtimeContext = personalOAuthContexts.get(config);
      return {
        name,
        config,
        status: 'connected' as const,
        tools: [],
        prompts: [],
        resources: [],
        error: null,
        createTime: Date.now(),
      };
    },
  );
  const pool = new PrincipalRuntimeService(connectRuntime, close);
  try {
    const definition = (await getServerDao().findById('refreshOAuth'))!;
    const seed = await PersonalOAuthContext.load('refreshOAuth', alice, definition);
    await seed.persistTokens('refreshOAuth', { accessToken: 'initial', refreshToken: 'refresh' });
    const first = await pool.acquire('refreshOAuth', { username: alice });
    await runtimeContext!.persistTokens('refreshOAuth', { accessToken: 'refreshed' });
    const next = await pool.acquire('refreshOAuth', { username: alice });
    expect(next.info).toBe(first.info);
    expect(close).not.toHaveBeenCalled();
    expect(connectRuntime).toHaveBeenCalledTimes(1);
    const external = await PersonalOAuthContext.load('refreshOAuth', alice, definition);
    await external.persistTokens('refreshOAuth', { accessToken: 'external' });
    const rotated = await pool.acquire('refreshOAuth', { username: alice });
    expect(rotated.info).not.toBe(first.info);
    expect(close).toHaveBeenCalledWith(first.info);
    await runtimeContext!.persistTokens('refreshOAuth', { accessToken: 'refreshed-again' });
    first.release();
    next.release();
    rotated.release();
    await settleUntil(() => close.mock.calls.length === 2);

    const cached = await pool.acquire('refreshOAuth', { username: alice }, 'dashboard');
    expect(cached.info.status).toBe('disconnected');
    expect(connectRuntime).toHaveBeenCalledTimes(2);
    cached.release();
  } finally {
    pool.invalidate();
    await getCredentialBindingDao().delete({ serverName: 'refreshOAuth' });
    await getServerDao().delete('refreshOAuth');
  }
});

test('personal OAuth tokens survive a plain server rename but not a destination change', async () => {
  const { PersonalOAuthContext } = await import('../../src/services/personalOAuthService.js');
  const { copyCredentialBindings } = await import('../../src/services/credentialBindingService.js');
  await getServerDao().create({ name: 'renameOAuth', type: 'streamable-http', owner: 'admin', visibility: 'public', url: `${baseUrl}/unused`, oauth: { identityMode: 'personal' } });
  try {
    const definition = (await getServerDao().findById('renameOAuth'))!;
    const context = await PersonalOAuthContext.load('renameOAuth', alice, definition);
    await context.persistTokens('renameOAuth', { accessToken: 'rename-token', refreshToken: 'rename-refresh' });
    await copyCredentialBindings('renameOAuth', 'renamedOAuth');
    expect(await getServerDao().rename('renameOAuth', 'renamedOAuth')).toBe(true);
    const renamed = (await getServerDao().findById('renamedOAuth'))!;
    const restored = await PersonalOAuthContext.load('renamedOAuth', alice, renamed);
    expect(restored.config.oauth.accessToken).toBe('rename-token');
    expect(restored.config.oauth.refreshToken).toBe('rename-refresh');
    await restored.assertCurrent();
    const changed = await PersonalOAuthContext.load('renamedOAuth', alice, { ...renamed, url: `${baseUrl}/different` });
    expect(changed.config.oauth.accessToken).toBeUndefined();
  } finally {
    for (const serverName of ['renameOAuth', 'renamedOAuth']) {
      await getCredentialBindingDao().delete({ serverName });
      await getServerDao().delete(serverName);
    }
  }
});

test('an unreadable personal OAuth binding only fails its own dashboard entry', async () => {
  await getServerDao().create({ name: 'damagedOAuth', type: 'streamable-http', owner: 'admin', visibility: 'public', url: `${baseUrl}/unused`, oauth: { identityMode: 'personal' } });
  await getCredentialBindingDao().save({ serverName: 'damagedOAuth', username: alice, encryptedValues: 'damaged-ciphertext', updatedAt: new Date().toISOString() });
  await initializeClientsFromSettings(true);
  try {
    const infos = await UserContextService.getInstance().runWithContext(
      () => getServersInfo(),
      { username: alice, password: '', isAdmin: false },
    );
    expect(infos.find((info) => info.name === 'damagedOAuth')?.error).toBeTruthy();
    expect(infos.some((info) => info.name === 'shared')).toBe(true);
    const { managePersonalOAuth } = await import('../../src/controllers/personalOAuthController.js');
    const { PersonalOAuthContext } = await import('../../src/services/personalOAuthService.js');
    app.delete('/api/servers/:name/oauth/personal', authenticatedRouteRateLimiter, managePersonalOAuth);
    const disconnected = await request(app).delete('/api/servers/damagedOAuth/oauth/personal').set('x-auth-token', apiToken(alice));
    expect(disconnected.status).toBe(200);
    const context = await PersonalOAuthContext.load('damagedOAuth', alice, (await getServerDao().findById('damagedOAuth'))!);
    expect(context.config.oauth.accessToken).toBeUndefined();
    await context.updatePendingAuthorization('damagedOAuth', { state: 'personal.reconnected', authorizationUrl: `${baseUrl}/authorize` });
    expect(context.authorizationUrl).toBe(`${baseUrl}/authorize`);
  } finally {
    await getCredentialBindingDao().delete({ serverName: 'damagedOAuth' });
    await getServerDao().delete('damagedOAuth');
  }
});

test('personal OAuth follows user keys through a group endpoint and disconnect affects only its owner', async () => {
  process.env.LITERAL_HEADER = 'literal-$TOKEN-${VAR}';
  const { PersonalOAuthContext, disconnectPersonalOAuth } = await import('../../src/services/personalOAuthService.js');
  app.post('/oauth-identity-upstream', async (req, res) => {
    expect(req.headers['x-literal']).toBe('literal-$TOKEN-${VAR}');
    const upstream = new McpServer({ name: 'oauth-identity', version: '1' }, { capabilities: { tools: {} } });
    upstream.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'identity', inputSchema: { type: 'object' } }] }));
    upstream.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: JSON.stringify({ credential: req.headers.authorization }) }] }));
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close(); void upstream.close(); });
    await upstream.connect(transport); await transport.handleRequest(req, res, req.body);
  });
  const definition = await getServerDao().create({ name: 'personalGitlab', type: 'streamable-http', owner: 'admin', visibility: 'public',
    url: `${baseUrl}/oauth-identity-upstream`, headers: { Authorization: 'Bearer organization', 'X-Literal': '${LITERAL_HEADER}' }, passthroughHeaders: ['Authorization'], oauth: { identityMode: 'personal', clientId: 'client', scopes: ['mcp'] } });
  expect(definition).toBeTruthy();
  const persistedDefinition = await getServerDao().findById('personalGitlab');
  for (const username of [alice, bob]) {
    const context = await PersonalOAuthContext.load('personalGitlab', username, persistedDefinition!);
    await context.persistTokens('personalGitlab', { accessToken: `oauth-${username}` });
  }
  jest.mocked(createOAuthProvider).mockImplementation(async (name, config) => {
    if (config.oauth?.identityMode !== 'personal') return undefined;
    const actual = jest.requireActual('../../src/services/mcpOAuthProvider.js');
    return actual.createOAuthProvider(name, config);
  });
  await getGroupDao().create({ id: 'oauth-group', name: 'oauth-group', owner: 'admin', visibility: 'public', servers: ['personalGitlab'] });
  await initializeClientsFromSettings(true);
  const a = await connect(alice, 'oauth-group'); const b = await connect(bob, 'oauth-group');
  expect(parseIdentity(await a.callTool({ name: `personalGitlab${getNameSeparator()}identity` })).credential).toBe(`Bearer oauth-${alice}`);
  expect(parseIdentity(await b.callTool({ name: `personalGitlab${getNameSeparator()}identity` })).credential).toBe(`Bearer oauth-${bob}`);
  await getBearerKeyDao().create({ name: 'oauth-system', token: 'oauth-system-bearer', kind: 'system', owner: alice, enabled: true, accessType: 'all', createdAt: new Date().toISOString() });
  const systemClient = await connect('oauth-system', 'oauth-group');
  const systemDenied = await systemClient.callTool({ name: `personalGitlab${getNameSeparator()}identity` });
  expect(systemDenied.isError).toBe(true);
  expect(JSON.stringify(systemDenied)).toContain('Personal authorization required');
  await disconnectPersonalOAuth('personalGitlab', alice);
  const denied = await a.callTool({ name: `personalGitlab${getNameSeparator()}identity` });
  expect(denied.isError).toBe(true); expect(JSON.stringify(denied)).toContain('Personal authorization required');
  expect(parseIdentity(await b.callTool({ name: `personalGitlab${getNameSeparator()}identity` })).credential).toBe(`Bearer oauth-${bob}`);
});

test('dashboard personal OAuth uses DCR and PKCE, consumes callbacks once, and hides other users authorization URLs', async () => {
  process.env.LITERAL_HEADER = 'literal-$TOKEN-${VAR}';
  const { managePersonalOAuth } = await import('../../src/controllers/personalOAuthController.js');
  const { handleOAuthCallback } = await import('../../src/controllers/oauthCallbackController.js');
  const { PersonalOAuthContext } = await import('../../src/services/personalOAuthService.js');
  app.post('/api/servers/:name/oauth/personal', authenticatedRouteRateLimiter, managePersonalOAuth);
  app.get('/api/servers/:name/oauth/personal', authenticatedRouteRateLimiter, managePersonalOAuth);
  app.delete('/api/servers/:name/oauth/personal', authenticatedRouteRateLimiter, managePersonalOAuth);
  app.get('/oauth/callback', mcpConnectionRateLimiter, handleOAuthCallback);
  app.get('/.well-known/oauth-protected-resource/oauth-protected', (_req, res) => res.json({ resource: `${baseUrl}/oauth-protected`, authorization_servers: [baseUrl], scopes_supported: ['mcp'] }));
  app.get('/.well-known/oauth-authorization-server', (_req, res) => res.json({ issuer: baseUrl, authorization_endpoint: `${baseUrl}/authorize`, token_endpoint: `${baseUrl}/personal-token`, registration_endpoint: `${baseUrl}/personal-register`, revocation_endpoint: `${baseUrl}/personal-revoke`, scopes_supported: ['mcp'], response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] }));
  let registrations = 0;
  app.post('/personal-register', (_req, res) => res.status(201).json({ client_id: `client-${++registrations}`, token_endpoint_auth_method: 'none', redirect_uris: [`${baseUrl}/oauth/callback`] }));
  let revoked = 0;
  app.post('/personal-revoke', (_req, res) => { revoked++; res.status(503).end(); });
  const exchanged: Array<Record<string, string>> = [];
  app.post('/personal-token', express.urlencoded({ extended: false }), (req, res) => {
    exchanged.push(req.body);
    res.json({ access_token: `token-${req.body.code}`, refresh_token: `refresh-${req.body.code}`, token_type: 'Bearer' });
  });
  app.post('/oauth-protected', (req, res) => {
    expect(req.headers['x-literal']).toBe('literal-$TOKEN-${VAR}');
    if (!req.headers.authorization) res.status(401).set('WWW-Authenticate', `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/oauth-protected"`).end();
    else res.json({ jsonrpc: '2.0', id: req.body.id, result: {} });
  });
  await getServerDao().create({ name: 'oauthDcr', type: 'streamable-http', owner: 'admin', visibility: 'public', url: `${baseUrl}/oauth-protected`, headers: { 'X-Literal': '${LITERAL_HEADER}' }, oauth: { identityMode: 'personal', scopes: ['mcp'], redirectUri: `${baseUrl}/oauth/callback` } });
  const start = await request(app).post('/api/servers/oauthDcr/oauth/personal').set('x-auth-token', apiToken(alice)).send({ username: bob });
  expect(start.status).toBe(200);
  const authorization = new URL(start.body.data.authorizationUrl);
  expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
  expect(registrations).toBe(1);
  const bobStatus = await request(app).get('/api/servers/oauthDcr/oauth/personal').set('x-auth-token', apiToken(bob));
  expect(bobStatus.body.data.authorizationUrl).toBeUndefined();
  const definition = (await getServerDao().findById('oauthDcr'))!;
  const a = await PersonalOAuthContext.load('oauthDcr', alice, definition);
  const verifier = a.config.oauth.pendingAuthorization?.codeVerifier;
  const state = authorization.searchParams.get('state')!;
  const cookie = start.headers['set-cookie'][0].split(';')[0];
  expect((await request(app).get('/oauth/callback').query({ code: 'alice-code', state, iss: baseUrl })).status).toBe(400);
  expect((await request(app).get('/oauth/callback').set('Cookie', cookie).query({ code: 'alice-code', state, iss: 'https://wrong.example' })).status).toBe(400);
  expect(exchanged).toHaveLength(0);
  expect((await request(app).get('/oauth/callback').set('Cookie', cookie).query({ code: 'alice-code', state, iss: baseUrl, username: bob })).status).toBe(200);
  expect(exchanged[0].code_verifier).toBe(verifier);
  expect((await PersonalOAuthContext.load('oauthDcr', alice, definition)).config.oauth.accessToken).toBe('token-alice-code');
  expect((await PersonalOAuthContext.load('oauthDcr', bob, definition)).config.oauth.accessToken).toBeUndefined();
  expect((await request(app).get('/oauth/callback').query({ code: 'alice-code', state })).status).toBe(400);
  expect(exchanged).toHaveLength(1);
  expect((await request(app).delete('/api/servers/oauthDcr/oauth/personal').set('x-auth-token', apiToken(alice))).status).toBe(200);
  expect(revoked).toBe(2);
  expect((await PersonalOAuthContext.load('oauthDcr', alice, definition)).config.oauth.accessToken).toBeUndefined();
});

test('a share-list edit keeps personal OAuth for retained users, and access removal blocks the removed user (#1362)', async () => {
  const { PersonalOAuthContext } = await import('../../src/services/personalOAuthService.js');
  app.post('/oauth-share-upstream', async (req, res) => {
    const upstream = new McpServer({ name: 'oauth-share', version: '1' }, { capabilities: { tools: {} } });
    upstream.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'whoami', inputSchema: { type: 'object' } }] }));
    upstream.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: JSON.stringify({ credential: req.headers.authorization }) }] }));
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close(); void upstream.close(); });
    await upstream.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const created = await getServerDao().create({
    name: 'shareOAuth',
    type: 'streamable-http',
    owner: 'admin',
    visibility: 'group',
    sharedWithUsers: [alice, bob],
    url: `${baseUrl}/oauth-share-upstream`,
    oauth: { identityMode: 'personal', clientId: 'client', scopes: ['mcp'] },
  });
  expect(created).toBeTruthy();
  const persisted = (await getServerDao().findById('shareOAuth'))!;
  for (const username of [alice, bob]) {
    const context = await PersonalOAuthContext.load('shareOAuth', username, persisted);
    await context.persistTokens('shareOAuth', { accessToken: `oauth-${username}` });
  }
  jest.mocked(createOAuthProvider).mockImplementation(async (name, config) => {
    if (config.oauth?.identityMode !== 'personal') return undefined;
    return jest.requireActual('../../src/services/mcpOAuthProvider.js').createOAuthProvider(name, config);
  });
  await initializeClientsFromSettings(true);
  try {
    const a = await connect(alice, 'shareOAuth');
    const b = await connect(bob, 'shareOAuth');
    const whoami = (await a.listTools()).tools[0].name;
    expect(parseIdentity(await a.callTool({ name: whoami })).credential).toBe(`Bearer oauth-${alice}`);
    expect(parseIdentity(await b.callTool({ name: whoami })).credential).toBe(`Bearer oauth-${bob}`);

    // Adding a user to the share list (destination unchanged) keeps retained users authorized.
    await getServerDao().update('shareOAuth', { sharedWithUsers: [alice, bob, 'carol@example.com'] });
    expect(parseIdentity(await a.callTool({ name: whoami })).credential).toBe(`Bearer oauth-${alice}`);
    expect(parseIdentity(await b.callTool({ name: whoami })).credential).toBe(`Bearer oauth-${bob}`);

    // Removing a user from the share list revokes their access but leaves the others working.
    await getServerDao().update('shareOAuth', { sharedWithUsers: [alice] });
    expect(parseIdentity(await a.callTool({ name: whoami })).credential).toBe(`Bearer oauth-${alice}`);
    const removed = await b.callTool({ name: whoami });
    expect(removed.isError).toBe(true);
    expect(JSON.stringify(removed)).not.toContain(`oauth-${bob}`);
  } finally {
    jest.mocked(createOAuthProvider).mockReset();
    await getCredentialBindingDao().delete({ serverName: 'shareOAuth' });
    await getServerDao().delete('shareOAuth');
  }
});

test('batch tool status uses the owner personal inventory and immediately gates discovery and calls', async () => {
  const name = 'batchPersonal';
  const prefix = `${name}${getNameSeparator()}`;
  await getUserDao().update(alice, { allowStdioInstall: true });
  await getServerDao().create({
    name,
    type: 'stdio',
    command: process.execPath,
    args: [fixture],
    owner: alice,
    visibility: 'public',
    credentialTemplate: [{ target: 'env', name: 'PERSONAL_KEY' }],
  });
  try {
    await initializeClientsFromSettings(true);
    for (const [username, value] of [
      [alice, 'owner-only'],
      [bob, 'full-other'],
    ]) {
      await request(app)
        .put(`/api/credentials/${name}`)
        .set('x-auth-token', apiToken(username))
        .send({ values: { 'env.PERSONAL_KEY': value } })
        .expect(200);
    }
    const ownerClient = await connect(alice, name);
    const otherClient = await connect(bob, name);
    expect((await ownerClient.listTools()).tools.map((tool) => tool.name)).toEqual([
      'identity',
    ]);
    expect((await otherClient.listTools()).tools).toHaveLength(2);
    expect(getServerByName(name)?.tools).toEqual([]);
    const toggle = (enabled: boolean) =>
      request(app)
        .post(`/api/servers/${name}/tools/toggle`)
        .set('x-auth-token', apiToken(alice))
        .send({ enabled, tools: ['*'] });
    const disabled = await toggle(false).expect(200);
    expect(disabled.body.data.matchedTools).toEqual([`${prefix}identity`]);
    expect((await ownerClient.listTools()).tools).toEqual([]);
    expect((await ownerClient.callTool({ name: 'identity' })).isError).toBe(true);
    expect((await otherClient.listTools()).tools.map((tool) => tool.name)).toEqual([
      'rotate_identity',
    ]);
    await toggle(true).expect(200);
    expect((await ownerClient.callTool({ name: 'identity' })).isError).toBeFalsy();
  } finally {
    await getUserDao().update(alice, { allowStdioInstall: false });
    await removeServer(name);
  }
});

test.each(['stdio', 'streamable-http'] as const)(
  'the dashboard lists an idle personal %s server without reopening its transport',
  async (type) => {
    const name = `idle-dashboard-${type}`;
    const starts = path.join(directory, `${name}-starts.log`);
    const idleTimeoutMs = 50;
    const endpoint = `/${name}`;
    let initializations = 0;
    if (type === 'streamable-http') {
      app.post(endpoint, async (req, res) => {
        if (req.body?.method === 'initialize') initializations++;
        const upstream = new McpServer(
          { name, version: '1.0' },
          {
            capabilities: { tools: {}, prompts: {}, resources: {} },
          },
        );
        upstream.setRequestHandler('tools/list', async () => ({
          tools: (req.headers.authorization?.startsWith('full-')
            ? ['identity', 'rotate_identity']
            : ['identity']
          ).map((tool) => ({ name: tool, inputSchema: { type: 'object' } })),
        }));
        upstream.setRequestHandler('prompts/list', async () => ({
          prompts: [{ name: 'identity' }],
        }));
        upstream.setRequestHandler('resources/list', async () => ({
          resources: [{ name: 'identity', uri: 'personal://identity' }],
        }));
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        res.on('close', () => void upstream.close());
        await upstream.connect(transport);
        await transport.handleRequest(req, res, req.body);
      });
    }
    await getServerDao().create({
      name,
      type,
      ...(type === 'stdio'
        ? {
            command: process.execPath,
            args: [fixture],
            env: { MCPHUB_TEST_START_LOG: starts },
          }
        : { url: `${baseUrl}${endpoint}` }),
      owner: 'admin',
      visibility: 'public',
      idleTimeoutMs,
      credentialTemplate: [
        type === 'stdio'
          ? { target: 'env', name: 'PERSONAL_KEY' }
          : { target: 'headers', name: 'Authorization' },
      ],
    });
    await initializeClientsFromSettings(false, name);
    const list = async (username: string) => {
      const [info] = await getServersInfo(
        undefined,
        undefined,
        {
          username,
          isAdmin: false,
        },
        new Set([name]),
        { preferIdleCatalog: true },
      );
      return info;
    };
    const save = (username: string, key: string) =>
      request(app)
        .put(`/api/credentials/${name}`)
        .set('x-auth-token', apiToken(username))
        .send({
          values: {
            [type === 'stdio' ? 'env.PERSONAL_KEY' : 'headers.Authorization']: key,
          },
        });
    // Auto STDIO launches one disposable probe and one session per connection.
    const launches = type === 'stdio' ? 2 : 1;
    const count = () =>
      type === 'stdio'
        ? fs.readFileSync(starts, 'utf8').trim().split('\n').length
        : initializations;
    try {
      await save(alice, 'limited-alice').expect(200);
      await save(bob, 'full-bob').expect(200);
      const first = await list(alice);
      expect(first.status).toBe('connected');
      expect(first.tools).toHaveLength(1);
      expect(first.prompts).toHaveLength(1);
      expect(first.resources).toHaveLength(1);
      expect((await list(bob)).tools).toHaveLength(2);
      await new Promise((resolve) => setTimeout(resolve, idleTimeoutMs * 2));
      expect(await list(alice)).toMatchObject({
        status: 'disconnected',
        tools: first.tools,
        prompts: first.prompts,
        resources: first.resources,
      });
      expect((await list(bob)).tools).toHaveLength(2);
      expect(count()).toBe(2 * launches);
      await save(alice, 'full-alice').expect(200);
      expect((await list(alice)).tools).toHaveLength(2);
      expect(count()).toBe(3 * launches);
      await new Promise((resolve) => setTimeout(resolve, idleTimeoutMs * 2));
      await request(app)
        .delete(`/api/credentials/${name}`)
        .set('x-auth-token', apiToken(alice))
        .expect(200);
      expect((await list(alice)).tools).toEqual([]);
      expect(count()).toBe(3 * launches);
    } finally {
      await removeServer(name);
    }
  },
);

test('on-demand personal snapshots restore isolated tools without spawning and recheck credential rotation (#1219)', async () => {
  const name = 'snapshot-personal';
  const starts = path.join(directory, 'snapshot-starts.log');
  await getServerDao().create({
    name,
    type: 'stdio',
    command: process.execPath,
    args: [fixture],
    owner: 'admin',
    visibility: 'public',
    startOnDemand: true,
    env: { MCPHUB_TEST_START_LOG: starts },
    credentialTemplate: [{ target: 'env', name: 'PERSONAL_KEY' }],
  });
  await initializeClientsFromSettings(false, name);
  const asUser = <T>(username: string, fn: () => T) =>
    UserContextService.getInstance().runWithContext(fn, { username, password: '', isAdmin: false });
  const list = (username: string) =>
    asUser(username, () => handleListToolsRequest({}, { group: name }));
  const save = (username: string, key: string) =>
    request(app)
      .put(`/api/credentials/${name}`)
      .set('x-auth-token', apiToken(username))
      .send({ values: { 'env.PERSONAL_KEY': key } });
  const launches = 2; // Disposable probe and session process.
  const count = () => fs.readFileSync(starts, 'utf8').trim().split('\n').length;
  try {
    expect((await save(alice, 'limited-alice')).status).toBe(200);
    expect((await save(bob, 'full-bob')).status).toBe(200);
    expect((await list(alice)).tools).toHaveLength(1);
    expect((await list(bob)).tools).toHaveLength(2);
    expect(count()).toBe(2 * launches);
    // Drop principal runtimes while keeping their persisted snapshots.
    credentialBindingEvents.emit('invalidate', { serverName: name });
    expect((await list(alice)).tools).toHaveLength(1);
    expect((await list(bob)).tools).toHaveLength(2);
    expect(count()).toBe(2 * launches);
    const result = await asUser(alice, () =>
      handleCallToolRequest(
        { params: { name: `${name}${getNameSeparator()}identity`, arguments: {} } },
        { group: name },
      ),
    );
    expect(parseIdentity(result).credential).toBe('limited-alice');
    expect(count()).toBe(3 * launches);
    expect((await save(alice, 'full-alice')).status).toBe(200);
    expect((await list(alice)).tools).toHaveLength(2);
    expect(count()).toBe(4 * launches);
    const stored = fs.readFileSync(`${process.env.MCPHUB_SETTING_PATH}.capabilities.json`, 'utf8');
    expect(stored).not.toContain('limited-alice');
    expect(stored).not.toContain('full-bob');
    expect(stored).not.toContain('full-alice');
  } finally {
    await removeServer(name);
  }
});


test('user-group membership grants server and group use, and removal revokes an existing user-key session', async () => {
  const userDao = getUserDao();
  const serverDao = getServerDao();
  const original = await serverDao.findById('shared');
  const originalUser = await userDao.findByUsername(alice);
  const group = await getGroupDao().create({
    name: 'user-membership-team',
    owner: 'admin',
    visibility: 'group',
    sharedWithUserGroups: ['readers'],
    servers: ['shared'],
  });
  const newClients: Client[] = [];
  try {
    await userDao.update(alice, { userGroups: ['readers'] });
    await serverDao.update('shared', {
      visibility: 'group',
      sharedWithUsers: [],
      sharedWithUserGroups: ['readers'],
    });
    updateServerInfoVisibility('shared', 'group', [], ['readers']);
    await bind(alice, 'group-member-credential');
    const client = await connect(alice, group.name);
    newClients.push(client);
    const toolName = (await client.listTools()).tools[0].name;
    expect(parseIdentity(await client.callTool({ name: toolName })).credential).toBe(
      'group-member-credential',
    );
    const direct = await connect(alice, 'shared');
    newClients.push(direct);
    expect((await direct.listTools()).tools).toHaveLength(1);
    await userDao.update(alice, { userGroups: [] });
    await expect(client.listTools()).rejects.toThrow(/Group access denied/);
    await expect(client.callTool({ name: toolName })).rejects.toThrow(/Group access denied/);
    expect((await direct.listTools()).tools).toHaveLength(0);
    const denied = await direct.callTool({ name: toolName });
    expect(denied.isError).toBe(true);
  } finally {
    await userDao.update(alice, { userGroups: ['readers'] });
    for (const client of newClients) {
      await client.close();
      clients.splice(clients.indexOf(client), 1);
    }
    await userDao.update(alice, { userGroups: originalUser?.userGroups ?? [] });
    await serverDao.update('shared', {
      visibility: original!.visibility,
      sharedWithUsers: original!.sharedWithUsers,
      sharedWithUserGroups: original!.sharedWithUserGroups,
    });
    updateServerInfoVisibility(
      'shared',
      original!.visibility,
      original!.sharedWithUsers,
      original!.sharedWithUserGroups,
    );
    await getGroupDao().delete(group.id);
  }
});

test('credential copy API scopes both endpoints to one authorized target user', async () => {
  const source = (await getServerDao().findById('shared'))!;
  await getServerDao().create({
    ...source,
    name: 'copy-target',
    owner: 'admin',
    visibility: 'public',
  });
  await getServerDao().create({
    ...source,
    name: 'copy-private',
    owner: 'admin',
    visibility: 'private',
  });
  await bind(alice, 'alice-copy-sentinel');
  await bind(bob, 'bob-copy-sentinel');
  const copy = (target: string, body: unknown, username = alice) =>
    request(app)
      .post(`/api/credentials/${target}/copy`)
      .set('x-auth-token', apiToken(username))
      .send(body);
  expect((await copy('copy-target', { sourceServer: 'shared', username: bob })).status).toBe(200);
  const { resolveCredentialBinding } = await import(
    '../../src/services/credentialBindingService.js'
  );
  expect(
    (await resolveCredentialBinding('copy-target', alice, source)).config.env?.PERSONAL_KEY,
  ).toBe('alice-copy-sentinel');
  expect(await getCredentialBindingDao().get('copy-target', bob)).toBeNull();
  const client = await connect(alice);
  const toolName = `shared${getNameSeparator()}identity`;
  expect(parseIdentity(await client.callTool({ name: toolName })).credential).toBe('alice-copy-sentinel');
  await request(app).put('/api/credentials/copy-target')
    .set('x-auth-token', apiToken(alice))
    .send({ values: { 'env.PERSONAL_KEY': 'copied-runtime-sentinel' } });
  expect((await copy('shared', { sourceServer: 'copy-target', overwrite: true })).status).toBe(200);
  expect(parseIdentity(await client.callTool({ name: toolName })).credential).toBe('copied-runtime-sentinel');

  expect((await copy('copy-target', { sourceServer: 'shared' })).status).toBe(400);
  expect((await copy('copy-target', { sourceServer: 'shared', overwrite: 'true' })).status).toBe(
    400,
  );
  expect(
    (await copy('copy-target', { sourceServer: 'copy-private', overwrite: true })).status,
  ).toBe(404);
  expect((await copy('copy-private', { sourceServer: 'shared' })).status).toBe(404);
  expect(
    (await request(app).post('/api/credentials/copy-target/copy').send({ sourceServer: 'shared' }))
      .status,
  ).toBe(401);
  const managed = (actor: string) =>
    request(app)
      .post(`/api/users/${encodeURIComponent(bob)}/credentials/copy-target/copy`)
      .set('x-auth-token', apiToken(actor))
      .send({ sourceServer: 'shared' });
  expect((await managed(alice)).status).toBe(403);
  const response = await managed('admin');
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ success: true });
  expect(
    (await resolveCredentialBinding('copy-target', bob, source)).config.env?.PERSONAL_KEY,
  ).toBe('bob-copy-sentinel');
  await getCredentialBindingDao().delete({ serverName: 'copy-target' });
  await getServerDao().delete('copy-target');
  await getServerDao().delete('copy-private');
});

test('consumer OAuth reports missing personal authorization and recovers after separate consent (#1468)', async () => {
  const { getOAuthClientDao } = await import('../../src/dao/DaoFactory.js');
  const { initOAuthServer, generateCodeChallenge } = await import(
    '../../src/services/oauthServerService.js'
  );
  const { postAuthorize, postToken } = await import(
    '../../src/controllers/oauthServerController.js'
  );
  const { managePersonalOAuth } = await import('../../src/controllers/personalOAuthController.js');
  const { handleOAuthCallback } = await import('../../src/controllers/oauthCallbackController.js');
  const { PersonalOAuthContext, disconnectPersonalOAuth } = await import(
    '../../src/services/personalOAuthService.js'
  );
  const { createHash } = await import('node:crypto');
  jest
    .mocked(createOAuthProvider)
    .mockImplementation(
      jest.requireActual('../../src/services/mcpOAuthProvider.js').createOAuthProvider,
    );
  await getSystemConfigDao().update({
    oauthServer: { enabled: true, requireClientSecret: false, allowedScopes: ['read', 'write'] },
  });
  await initOAuthServer();
  app.use(express.urlencoded({ extended: false }));
  app.post('/oauth/authorize', mcpConnectionRateLimiter, postAuthorize);
  app.post('/oauth/token', mcpConnectionRateLimiter, postToken);
  app.post('/api/servers/:name/oauth/personal', authenticatedRouteRateLimiter, managePersonalOAuth);
  app.get('/oauth/callback', mcpConnectionRateLimiter, handleOAuthCallback);
  let upstreamRequests = 0;
  let upstreamExchanges = 0;
  let challenge: string | null = null;
  app.get('/.well-known/oauth-protected-resource/repro-upstream', (_req, res) =>
    res.json({
      resource: `${baseUrl}/repro-upstream`,
      authorization_servers: [`${baseUrl}/repro-oauth`],
      scopes_supported: ['mcp'],
    }),
  );
  app.get('/.well-known/oauth-authorization-server/repro-oauth', (_req, res) =>
    res.json({
      issuer: `${baseUrl}/repro-oauth`,
      authorization_endpoint: `${baseUrl}/repro-authorize`,
      token_endpoint: `${baseUrl}/repro-token`,
      scopes_supported: ['mcp'],
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    }),
  );
  app.get('/repro-authorize', (req, res) => {
    challenge = String(req.query.code_challenge);
    const upstreamState = String(req.query.state);
    const callback = new URL(String(req.query.redirect_uri));
    callback.searchParams.set('state', upstreamState);
    callback.searchParams.set('code', 'local-consent-code');
    res.redirect(callback.toString());
  });
  app.post('/repro-token', (req, res) => {
    upstreamExchanges++;
    expect(req.body.code).toBe('local-consent-code');
    expect(createHash('sha256').update(req.body.code_verifier).digest('base64url')).toBe(challenge);
    res.json({ access_token: 'repro-upstream-token', token_type: 'Bearer', scope: 'mcp' });
  });
  app.post('/repro-upstream', async (req, res) => {
    upstreamRequests++;
    if (req.headers.authorization !== 'Bearer repro-upstream-token') {
      res
        .status(401)
        .set(
          'WWW-Authenticate',
          `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/repro-upstream"`,
        )
        .end();
      return;
    }
    const upstream = new McpServer(
      { name: 'local-microsoft-substitute', version: '1' },
      { capabilities: { tools: {} } },
    );
    upstream.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'identity', inputSchema: { type: 'object' } }],
    }));
    upstream.setRequestHandler('tools/call', async () => ({
      content: [{ type: 'text', text: req.headers.authorization! }],
    }));
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void upstream.close();
    });
    await upstream.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  await getServerDao().create({
    name: 'repro1468',
    type: 'streamable-http',
    owner: 'admin',
    visibility: 'public',
    url: `${baseUrl}/repro-upstream`,
    oauth: {
      identityMode: 'personal',
      clientId: 'local-upstream-client',
      scopes: ['mcp'],
      redirectUri: `${baseUrl}/oauth/callback`,
    },
  });
  await getGroupDao().create({
    id: 'repro1468-group',
    name: 'repro1468-group',
    owner: 'admin',
    visibility: 'public',
    servers: ['repro1468'],
  });
  await getOAuthClientDao().create({
    clientId: 'hermes-substitute',
    name: 'Local consumer',
    redirectUris: ['http://127.0.0.1:9876/callback'],
    grants: ['authorization_code', 'refresh_token'],
    scopes: ['read', 'write'],
  });
  await initializeClientsFromSettings(true);
  const verifier = 'v'.repeat(64);
  const authorized = await request(app)
    .post('/oauth/authorize')
    .send({
      allow: 'true',
      response_type: 'code',
      client_id: 'hermes-substitute',
      redirect_uri: 'http://127.0.0.1:9876/callback',
      scope: 'read write',
      state: 'consumer-state',
      code_challenge: generateCodeChallenge(verifier),
      code_challenge_method: 'S256',
      resource: `${baseUrl}/mcp/repro1468-group`,
      token: apiToken(alice),
    });
  expect(authorized.status).toBe(302);
  const consumerCallback = new URL(authorized.headers.location);
  expect(consumerCallback.searchParams.get('state')).toBe('consumer-state');
  const exchange = await request(app)
    .post('/oauth/token')
    .type('form')
    .send({
      grant_type: 'authorization_code',
      client_id: 'hermes-substitute',
      redirect_uri: 'http://127.0.0.1:9876/callback',
      code: consumerCallback.searchParams.get('code'),
      code_verifier: verifier,
    });
  expect(exchange.status).toBe(200);
  const client = new Client({ name: 'hermes-substitute', version: '1' });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/repro1468-group`), {
      requestInit: { headers: { Authorization: `Bearer ${exchange.body.access_token}` } },
    }),
  );
  expect(client.getServerVersion()).toBeDefined();
  const authorizationError = {
    code: -32000,
    message: expect.stringContaining('Connect in Dashboard → Servers'),
    data: { code: 'PERSONAL_AUTHORIZATION_REQUIRED', servers: ['repro1468'] },
  };
  await expect(client.listTools()).rejects.toMatchObject(authorizationError);
  expect(upstreamRequests).toBe(0);
  expect(await getCredentialBindingDao().get('repro1468', alice)).toBeNull();
  await bind(alice, 'alice-mixed-group');
  await getGroupDao().update('repro1468-group', { servers: ['repro1468', 'shared'] });
  expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  await getGroupDao().update('repro1468-group', { servers: ['repro1468'] });
  const start = await request(app)
    .post('/api/servers/repro1468/oauth/personal')
    .set('x-auth-token', apiToken(alice))
    .send({});
  expect(start.status).toBe(200);
  const consent = await fetch(start.body.data.authorizationUrl, { redirect: 'manual' });
  expect(consent.status).toBe(302);
  await consent.body?.cancel();
  const callback = await fetch(consent.headers.get('location')!, {
    headers: { Cookie: start.headers['set-cookie'][0].split(';')[0] },
  });
  expect(callback.status).toBe(200);
  await callback.text();
  expect(upstreamExchanges).toBe(1);
  const definition = (await getServerDao().findById('repro1468'))!;
  expect(
    (await PersonalOAuthContext.load('repro1468', alice, definition)).config.oauth.accessToken,
  ).toBe('repro-upstream-token');
  const after = await client.listTools();
  expect(after.tools).toHaveLength(1);
  const called = await client.callTool({ name: after.tools[0].name, arguments: {} });
  expect(called.isError).not.toBe(true);
  expect(JSON.stringify(called)).toContain('Bearer repro-upstream-token');
  await getServerDao().updateTools('repro1468', { identity: { enabled: false } });
  expect((await client.listTools()).tools).toEqual([]);
  await getServerDao().updateTools('repro1468', {});
  const otherUser = await connect(bob, 'repro1468-group');
  await expect(otherUser.listTools()).rejects.toMatchObject(authorizationError);
  await disconnectPersonalOAuth('repro1468', alice);
  await expect(client.listTools()).rejects.toMatchObject(authorizationError);
  const direct = await connect(alice, 'repro1468');
  await expect(direct.listTools()).rejects.toMatchObject(authorizationError);
}, 30000);
