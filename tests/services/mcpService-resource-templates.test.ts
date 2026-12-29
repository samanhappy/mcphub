const createMockClient = () => ({
  registerCapabilities: jest.fn(),
  setRequestHandler: jest.fn(),
  connect: jest.fn().mockResolvedValue(undefined),
  close: jest.fn(),
  getServerCapabilities: jest.fn(() => ({ tools: {}, resources: {}, prompts: {} })),
  getServerVersion: jest.fn(() => ({ name: 'templates-upstream', version: '1.0.0' })),
  getInstructions: jest.fn(),
  listTools: jest.fn().mockResolvedValue({ tools: [] }),
  listPrompts: jest.fn().mockResolvedValue({ prompts: [] }),
  listResources: jest.fn().mockResolvedValue({ resources: [] }),
  listResourceTemplates: jest.fn().mockResolvedValue({ resourceTemplates: [] }),
  readResource: jest.fn(),
  callTool: jest.fn(),
});

type MockClient = ReturnType<typeof createMockClient>;
const mockClientsByServer = new Map<string, MockClient>();
const mockFallbackClient = createMockClient();

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn().mockImplementation((clientInfo: { name: string }) => {
    const serverName = clientInfo.name.replace(/^mcp-client-/, '');
    return mockClientsByServer.get(serverName) ?? mockFallbackClient;
  }),
  SSEClientTransport: jest.fn(),
  StreamableHTTPClientTransport: jest.fn(),
}));

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest.fn().mockImplementation(() => ({ close: jest.fn() })),
}));

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
}));

jest.mock('../../src/services/upstreamOAuthDisconnectService.js', () => ({}));

jest.mock('../../src/services/groupService.js', () => ({
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
  getServerConfigsInGroup: jest.fn().mockResolvedValue([]),
  normalizeGroupServers: (servers: Array<string | { name: string }>) =>
    servers.map((server) =>
      typeof server === 'string'
        ? { name: server, tools: 'all', prompts: 'all', resources: 'all' }
        : { tools: 'all', prompts: 'all', resources: 'all', ...server },
    ),
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: jest.fn((sessionId: string) => {
    if (sessionId === 'alpha-session') return 'alpha';
    if (sessionId === 'pair-session') return 'pair';
    if (sessionId === 'restricted-session') return 'restricted';
    if (sessionId === 'apps-session') return 'alpha';
    return '';
  }),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn().mockResolvedValue(undefined),
  saveToolsAsVectorEmbeddings: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({ filterData: (data: any) => data })),
}));

jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: jest.fn(() => false),
}));

jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({
    logToolCall: jest.fn().mockResolvedValue(undefined),
  })),
}));

jest.mock('../../src/services/hostedAuthService.js', () => ({
  assertHostedToolAllowed: jest.fn(),
  filterHostedTools: jest.fn((_auth, _serverName, tools) => tools),
  reserveHostedToolCall: jest.fn().mockResolvedValue(null),
  settleHostedToolCall: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

const mockFindAll = jest.fn();
const mockFindById = jest.fn();
const mockFindBuiltinResourceByUri = jest.fn();
const mockGroupFindByName = jest.fn(async (_name: string) => null as any);

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: jest.fn(() => ({ findByUsername: jest.fn(async () => null) })),
  getBearerKeyDao: jest.fn(() => ({ findById: jest.fn(async () => null) })),
  getServerDao: jest.fn(() => ({ findAll: mockFindAll, findById: mockFindById })),
  getGroupDao: jest.fn(() => ({
    findByName: mockGroupFindByName,
    findById: jest.fn(async () => null),
  })),
  getSystemConfigDao: jest.fn(() => ({ get: jest.fn(async () => ({})) })),
  getBuiltinPromptDao: jest.fn(() => ({ findEnabled: jest.fn(async () => []) })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
    findByUri: mockFindBuiltinResourceByUri,
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((value: string) => value),
  replaceEnvVars: jest.fn((value: any) => value),
  getNameSeparator: jest.fn(() => '::'),
  getSettingsPath: jest.fn(() => `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/mcphub-test-${process.pid}.json`),
  default: { mcpHubName: 'test-hub', mcpHubVersion: '1.0.0', initTimeout: 60000 },
}));

import express from 'express';
import request from 'supertest';
import { getAllServers } from '../../src/controllers/serverController.js';
import {
  listResourceTemplates,
  readResourceTemplate,
} from '../../src/controllers/resourceTemplateController.js';
import { Client } from '@modelcontextprotocol/client';
import {
  cleanupAllServers,
  getMcpServer,
  getServerByName,
  handleListResourceTemplatesRequest,
  handleReadResourceRequest,
  initUpstreamServers,
} from '../../src/services/mcpService.js';
import { MCP_APPS_CAPABILITIES } from '../../src/utils/mcpApps.js';
import {
  registerAuthorizationEvaluator,
  type AuthorizationDecision,
  type AuthorizationRequest,
} from '../../src/services/authorization/index.js';

const flushPromises = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
};

const makeServerConfig = (name: string, extra: Record<string, unknown> = {}) => ({
  id: `${name}-id`,
  name,
  type: 'stdio' as const,
  command: 'node',
  args: [`${name}.js`],
  enabled: true,
  ...extra,
});

const addUpstream = (name: string, uriTemplates: string[]): MockClient => {
  const client = createMockClient();
  client.listResourceTemplates.mockResolvedValue({
    resourceTemplates: uriTemplates.map((uriTemplate) => ({ uriTemplate, name: uriTemplate })),
  });
  client.readResource.mockImplementation(async ({ uri }: { uri: string }) => ({
    contents: [{ uri, mimeType: 'text/plain', text: `${name}:${uri}` }],
  }));
  mockClientsByServer.set(name, client);
  return client;
};

const read = (uri: string, sessionId: string) =>
  handleReadResourceRequest({ params: { uri } }, { sessionId });

const start = async (...names: string[]) => {
  mockFindAll.mockResolvedValue(names.map((name) => makeServerConfig(name)));
  await initUpstreamServers();
  await flushPromises();
};

describe('resources/read through upstream resource templates', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    cleanupAllServers();
    mockClientsByServer.clear();
    mockFindById.mockImplementation(async (name: string) => makeServerConfig(name));
    mockFindBuiltinResourceByUri.mockResolvedValue(undefined);
    mockGroupFindByName.mockImplementation(async (name: string) =>
      name === 'pair' ? { name, servers: ['alpha', 'beta'] } : null,
    );
  });

  afterEach(() => {
    cleanupAllServers();
  });

  it('routes a URI matching a simple template to its upstream', async () => {
    const alpha = addUpstream('alpha', ['x://items/{id}']);
    await start('alpha');

    const result = await read('x://items/42', 'alpha-session');

    expect(alpha.readResource).toHaveBeenCalledWith({ uri: 'x://items/42' });
    expect(result).toEqual({
      contents: [{ uri: 'x://items/42', mimeType: 'text/plain', text: 'alpha:x://items/42' }],
    });
  });

  it.each(['x://docs/69/download', 'x://docs/69/download?original=true'])(
    'routes %s through a query-expansion template',
    async (uri) => {
      const alpha = addUpstream('alpha', ['x://docs/{id}/download{?original}']);
      await start('alpha');

      const result = await read(uri, 'alpha-session');

      expect(alpha.readResource).toHaveBeenCalledWith({ uri });
      expect(result.contents[0].text).toBe(`alpha:${uri}`);
    },
  );

  it.each(['x://search?fixed=1', 'x://search?fixed=1&limit=5'])(
    'routes %s through a template whose literal part has a query',
    async (uri) => {
      const alpha = addUpstream('alpha', ['x://search?fixed=1{&limit}']);
      await start('alpha');

      const result = await read(uri, 'alpha-session');

      expect(alpha.readResource).toHaveBeenCalledWith({ uri });
      expect(result.contents[0].text).toBe(`alpha:${uri}`);
    },
  );

  it('keeps Resource not found when no template matches', async () => {
    const alpha = addUpstream('alpha', ['x://docs/{id}/download{?original}']);
    await start('alpha');

    for (const uri of ['x://docs/69/thumb', 'x://docs/69/download?unknown=1', 'y://other']) {
      const result = await read(uri, 'alpha-session');
      expect(result.contents[0].text).toBe(`Error: Error | Resource not found: ${uri}`);
    }
    expect(alpha.readResource).not.toHaveBeenCalled();
  });

  it('sends the read only to the upstream whose template matches', async () => {
    const alpha = addUpstream('alpha', ['x://alpha/{id}']);
    const beta = addUpstream('beta', ['x://beta/{id}']);
    await start('alpha', 'beta');

    const result = await read('x://beta/7', 'pair-session');

    expect(result.contents[0].text).toBe('beta:x://beta/7');
    expect(beta.readResource).toHaveBeenCalledWith({ uri: 'x://beta/7' });
    expect(alpha.readResource).not.toHaveBeenCalled();
  });

  it.each([
    ['server outside the group', { name: 'restricted', servers: ['beta'] }],
    [
      'server whose resources the group excludes',
      { name: 'restricted', servers: [{ name: 'alpha', resources: [] }, 'beta'] },
    ],
    [
      'server whose selected resources do not cover the template',
      { name: 'restricted', servers: [{ name: 'alpha', resources: ['x://other/{id}'] }] },
    ],
    [
      'server where the group selects only a sibling resource',
      { name: 'restricted', servers: [{ name: 'alpha', resources: ['x://items/2'] }] },
    ],
  ])('never reads through a template of a %s', async (_label, group) => {
    const alpha = addUpstream('alpha', ['x://items/{id}']);
    const beta = addUpstream('beta', []);
    mockGroupFindByName.mockImplementation(async (name: string) =>
      name === 'restricted' ? group : null,
    );
    await start('alpha', 'beta');

    const result = await read('x://items/1', 'restricted-session');

    expect(result.contents[0].text).toBe('Error: Error | Resource not found: x://items/1');
    expect(alpha.readResource).not.toHaveBeenCalled();
    expect(beta.readResource).not.toHaveBeenCalled();
  });

  it('reads through a template the group explicitly selects', async () => {
    const alpha = addUpstream('alpha', ['x://items/{id}']);
    mockGroupFindByName.mockImplementation(async (name: string) =>
      name === 'restricted'
        ? { name, servers: [{ name: 'alpha', resources: ['x://items/{id}'] }] }
        : null,
    );
    await start('alpha');

    const result = await read('x://items/1', 'restricted-session');

    expect(result.contents[0].text).toBe('alpha:x://items/1');
    expect(alpha.readResource).toHaveBeenCalledWith({ uri: 'x://items/1' });
  });

  it.each(['x://items/{id}', 'x://items/1'])(
    'does not read through a template disabled by server resource config (%s)',
    async (disabledKey) => {
      const alpha = addUpstream('alpha', ['x://items/{id}']);
      mockFindById.mockImplementation(async (name: string) =>
        makeServerConfig(name, { resources: { [disabledKey]: { enabled: false } } }),
      );
      await start('alpha');

      const result = await read('x://items/1', 'alpha-session');

      expect(result.contents[0].text).toBe('Error: Error | Resource not found: x://items/1');
      expect(alpha.readResource).not.toHaveBeenCalled();
    },
  );

  it('reads a concrete URI the group selects through a matching template', async () => {
    const alpha = addUpstream('alpha', ['x://items/{id}']);
    mockGroupFindByName.mockImplementation(async (name: string) =>
      name === 'restricted'
        ? { name, servers: [{ name: 'alpha', resources: ['x://items/2'] }] }
        : null,
    );
    await start('alpha');

    expect((await read('x://items/2', 'restricted-session')).contents[0].text).toBe(
      'alpha:x://items/2',
    );
  });

  it('passes a binary blob response through unchanged', async () => {
    const alpha = addUpstream('alpha', ['x://docs/{id}/download{?original}']);
    const upstream = {
      contents: [
        {
          uri: 'x://docs/69/download',
          mimeType: 'application/pdf',
          blob: Buffer.from('%PDF-1.7 binary\u0000\u00ff').toString('base64'),
        },
      ],
    };
    alpha.readResource.mockResolvedValue(upstream);
    await start('alpha');

    expect(await read('x://docs/69/download', 'alpha-session')).toEqual(upstream);
  });

  it('caches templates at connect time instead of listing them on every read', async () => {
    const alpha = addUpstream('alpha', ['x://items/{id}']);
    await start('alpha');
    expect(alpha.listResourceTemplates).toHaveBeenCalledTimes(1);
    expect(getServerByName('alpha')?.resourceTemplates).toEqual([
      { uriTemplate: 'x://items/{id}', name: 'x://items/{id}' },
    ]);

    await read('x://items/1', 'alpha-session');
    await read('x://items/2', 'alpha-session');
    await read('x://unknown/3', 'alpha-session');

    expect(alpha.listResourceTemplates).toHaveBeenCalledTimes(1);
    expect(alpha.readResource).toHaveBeenCalledTimes(2);
  });

  it('fetches templates live once when the connect-time listing failed', async () => {
    const alpha = addUpstream('alpha', []);
    alpha.listResourceTemplates.mockRejectedValueOnce(new Error('temporarily unavailable'));
    alpha.listResourceTemplates.mockResolvedValue({
      resourceTemplates: [{ uriTemplate: 'x://items/{id}', name: 'item' }],
    });
    await start('alpha');
    expect(getServerByName('alpha')?.resourceTemplates).toBeUndefined();

    expect((await read('x://items/1', 'alpha-session')).contents[0].text).toBe('alpha:x://items/1');
    expect((await read('x://items/2', 'alpha-session')).contents[0].text).toBe('alpha:x://items/2');
    expect(alpha.listResourceTemplates).toHaveBeenCalledTimes(2);
  });

  it('retries a failed live template listing only after a backoff', async () => {
    const alpha = addUpstream('alpha', []);
    alpha.listResourceTemplates.mockRejectedValue(new Error('Method not found'));
    await start('alpha');
    const now = jest.spyOn(Date, 'now');
    try {
      await read('x://items/1', 'alpha-session');
      await read('x://items/2', 'alpha-session');
      expect(alpha.listResourceTemplates).toHaveBeenCalledTimes(2);

      alpha.listResourceTemplates.mockResolvedValue({
        resourceTemplates: [{ uriTemplate: 'x://items/{id}', name: 'item' }],
      });
      now.mockReturnValue(Date.now() + 61_000);
      expect((await read('x://items/3', 'alpha-session')).contents[0].text).toBe(
        'alpha:x://items/3',
      );
      expect(alpha.listResourceTemplates).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
    }
  });

  it('skips the live listing for a group that excludes all resources', async () => {
    const alpha = addUpstream('alpha', []);
    alpha.listResourceTemplates.mockRejectedValueOnce(new Error('temporarily unavailable'));
    mockGroupFindByName.mockImplementation(async (name: string) =>
      name === 'restricted' ? { name, servers: [{ name: 'alpha', resources: [] }] } : null,
    );
    await start('alpha');

    await read('x://items/1', 'restricted-session');

    expect(alpha.listResourceTemplates).toHaveBeenCalledTimes(1);
  });

  it('does not list templates for a server without the resources capability', async () => {
    const alpha = addUpstream('alpha', ['x://items/{id}']);
    alpha.getServerCapabilities.mockReturnValue({ tools: {} } as any);
    await start('alpha');

    const result = await read('x://items/1', 'alpha-session');

    expect(result.contents[0].text).toBe('Error: Error | Resource not found: x://items/1');
    expect(alpha.listResourceTemplates).not.toHaveBeenCalled();
  });

  it('refreshes cached templates when the upstream resource list changes', async () => {
    const alpha = addUpstream('alpha', ['x://old/{id}']);
    await start('alpha');
    alpha.listResourceTemplates.mockResolvedValue({
      resourceTemplates: [{ uriTemplate: 'x://new/{id}', name: 'new' }],
    });
    const [, clientOptions] = (Client as unknown as jest.Mock).mock.calls.find(
      ([info]) => info.name === 'mcp-client-alpha',
    );
    const server = await getMcpServer('alpha-session');
    const sendResourceListChanged = jest
      .spyOn(server, 'sendResourceListChanged')
      .mockResolvedValue(undefined);

    clientOptions.listChanged.resources.onChanged(null, []);
    await flushPromises();

    expect(sendResourceListChanged).toHaveBeenCalledTimes(1);
    expect((await read('x://new/1', 'alpha-session')).contents[0].text).toBe('alpha:x://new/1');
    expect((await read('x://old/1', 'alpha-session')).contents[0].text).toBe(
      'Error: Error | Resource not found: x://old/1',
    );
  });

  it('updates cached templates when resources/templates/list is served', async () => {
    const alpha = addUpstream('alpha', ['x://old/{id}']);
    await start('alpha');
    alpha.listResourceTemplates.mockResolvedValue({
      resourceTemplates: [{ uriTemplate: 'x://new/{id}', name: 'new' }],
    });

    await handleListResourceTemplatesRequest({}, { sessionId: 'alpha-session' });

    expect(getServerByName('alpha')?.resourceTemplates).toEqual([
      { uriTemplate: 'x://new/{id}', name: 'new' },
    ]);
  });

  it('propagates an upstream read error for a matched template', async () => {
    const alpha = addUpstream('alpha', ['x://items/{id}']);
    alpha.readResource.mockRejectedValue(new Error('Document 404 not found'));
    await start('alpha');

    const result = await read('x://items/404', 'alpha-session');

    expect(result.contents[0].text).toContain('Document 404 not found');
  });

  it('wakes an idle on-demand server whose cached template matches', async () => {
    const alpha = addUpstream('alpha', ['x://items/{id}']);
    await start('alpha');
    // Simulate idle shutdown: runtime closed, caches kept.
    const onDemandConfig = makeServerConfig('alpha', { startOnDemand: true });
    mockFindById.mockImplementation(async () => onDemandConfig);
    const info = getServerByName('alpha')!;
    info.config = onDemandConfig as any;
    info.status = 'disconnected';
    info.client = undefined;
    info.transport = undefined;
    alpha.connect.mockClear();

    const result = await read('x://items/9', 'alpha-session');

    expect(alpha.connect).toHaveBeenCalledTimes(1);
    expect(result.contents[0].text).toBe('alpha:x://items/9');
    expect(info.status).toBe('connected');
    expect(info.activeToolCalls).toBe(0);
  });

  it('releases the on-demand guard when waking for a template read fails', async () => {
    const alpha = addUpstream('alpha', ['x://items/{id}']);
    await start('alpha');
    const onDemandConfig = makeServerConfig('alpha', { startOnDemand: true });
    mockFindById.mockImplementation(async () => onDemandConfig);
    const info = getServerByName('alpha')!;
    info.config = onDemandConfig as any;
    info.status = 'disconnected';
    info.client = undefined;
    info.transport = undefined;
    alpha.connect.mockRejectedValueOnce(new Error('spawn failed'));

    const result = await read('x://items/9', 'alpha-session');

    expect(result.contents[0].text).toContain('spawn failed');
    expect(alpha.readResource).not.toHaveBeenCalled();
    expect(info.activeToolCalls).toBe(0);
  });

  it.each(['success', 'wake failure', 'read failure'])(
    'wakes an idle server for a listed static resource (%s)',
    async (outcome) => {
      const alpha = addUpstream('alpha', []);
      alpha.listResources.mockResolvedValue({
        resources: [{ uri: 'x://static', name: 'Static' }],
      });
      await start('alpha');
      const onDemandConfig = makeServerConfig('alpha', { startOnDemand: true });
      mockFindById.mockResolvedValue(onDemandConfig);
      const info = getServerByName('alpha')!;
      info.config = onDemandConfig;
      info.status = 'disconnected';
      info.client = undefined;
      info.transport = undefined;
      alpha.connect.mockClear();
      if (outcome === 'wake failure') alpha.connect.mockRejectedValueOnce(new Error('wake failed'));
      if (outcome === 'read failure')
        alpha.readResource.mockRejectedValueOnce(new Error('read failed'));

      const result = await read('x://static', 'alpha-session');

      expect(result.contents[0].text).toBe(
        outcome === 'success'
          ? 'alpha:x://static'
          : `Error: Error | ${outcome === 'wake failure' ? 'wake failed' : 'read failed'}`,
      );
      expect(alpha.connect).toHaveBeenCalledTimes(1);
      expect(alpha.readResource).toHaveBeenCalledTimes(outcome === 'wake failure' ? 0 : 1);
      expect(info.activeToolCalls).toBe(0);
    },
  );

  it('does not wake an idle server for a disabled static resource', async () => {
    const alpha = addUpstream('alpha', []);
    alpha.listResources.mockResolvedValue({ resources: [{ uri: 'x://static', name: 'Static' }] });
    await start('alpha');
    const conf = makeServerConfig('alpha', {
      startOnDemand: true,
      resources: { 'x://static': { enabled: false } },
    });
    mockFindById.mockResolvedValue(conf);
    const info = getServerByName('alpha')!;
    info.config = conf;
    info.status = 'disconnected';
    info.client = undefined;
    info.transport = undefined;
    alpha.connect.mockClear();

    const result = await read('x://static', 'alpha-session');

    expect(result.contents[0].text).toContain('Resource not found');
    expect(alpha.connect).not.toHaveBeenCalled();
    expect(alpha.readResource).not.toHaveBeenCalled();
  });

  it('omits disabled resource templates while retaining enabled templates', async () => {
    addUpstream('alpha', ['x://disabled/{id}', 'x://enabled/{id}']);
    mockFindById.mockImplementation(async (name: string) =>
      makeServerConfig(name, {
        resources: { 'x://disabled/{id}': { enabled: false } },
      }),
    );
    await start('alpha');

    const result = await handleListResourceTemplatesRequest({}, { sessionId: 'alpha-session' });

    expect(
      result.resourceTemplates.map((template: { uriTemplate: string }) => template.uriTemplate),
    ).toEqual(['x://enabled/{id}']);
  });

  describe('resource action authorization', () => {
    let unregister: (() => void) | undefined;

    const registerResourcePolicy = (allow: (request: AuthorizationRequest) => boolean) => {
      const requests: AuthorizationRequest[] = [];
      const evaluate = (request: AuthorizationRequest): AuthorizationDecision => {
        requests.push(request);
        const allowed = allow(request);
        return {
          allowed,
          effect: allowed ? 'allow' : 'deny',
          reason: 'resource-action-test',
          mode: 'managed',
        };
      };
      unregister = registerAuthorizationEvaluator({
        id: 'resource-template-action-test',
        applies: async (request) => request.action.startsWith('resource.'),
        appliesSync: (request) => request.action.startsWith('resource.'),
        evaluate: async (request) => evaluate(request),
        evaluateSync: evaluate,
      });
      return requests;
    };

    afterEach(() => {
      unregister?.();
      unregister = undefined;
    });

    describe('dashboard resource templates', () => {
      const template = 'x://items/{id}{?q,limit}';
      const uri = 'x://items/a%2Fb?limit=2';
      const params = {
        serverName: 'alpha',
        uriTemplate: template,
        variables: { id: 'a/b', limit: '2' },
      };
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        Object.assign(req, { user: { username: 'alice' }, authVia: 'jwt' });
        next();
      });
      app.get('/resource-templates', listResourceTemplates);
      app.get('/servers', getAllServers);
      app.post('/resource-templates/read', readResourceTemplate);

      it('lists a template-only server with its source and reads it even when resources/list is unsupported', async () => {
        const alpha = addUpstream('alpha', [template]);
        alpha.getServerCapabilities.mockReturnValue({ resources: {} } as ReturnType<
          typeof alpha.getServerCapabilities
        >);
        alpha.listResources.mockRejectedValue(
          Object.assign(new Error('Method not found'), { code: -32601 }),
        );
        const metadata = {
          name: 'items',
          title: 'Items',
          mimeType: 'text/plain',
          description: 'Find items',
          annotations: { priority: 0.5 },
          _meta: { kind: 'item' },
        };
        alpha.listResourceTemplates.mockResolvedValue({
          resourceTemplates: [{ uriTemplate: template, ...metadata }],
        });
        await start('alpha');
        expect(getServerByName('alpha')?.status).toBe('connected');
        const servers = await request(app).get('/servers').expect(200);
        expect(servers.body.data).toMatchObject([{ resources: [], resourceTemplateCount: 1 }]);
        expect(servers.body.data[0]).not.toHaveProperty('resourceTemplates');
        const list = await request(app).get('/resource-templates').expect(200);
        expect(list.body.data).toEqual([
          { serverName: 'alpha', uriTemplate: template, ...metadata },
        ]);
        expect(
          (await request(app).post('/resource-templates/read').send(params).expect(200)).body.data
            .contents[0].text,
        ).toBe('alpha:' + uri);
        expect(alpha.readResource).toHaveBeenCalledWith({ uri });
      });

      it('counts only discoverable, enabled templates without querying upstream again', async () => {
        const hidden = 'x://hidden/{id}';
        const disabled = 'x://disabled/{id}';
        const alpha = addUpstream('alpha', [template, hidden, disabled]);
        await start('alpha');
        const config = makeServerConfig('alpha', { resources: { [disabled]: { enabled: false } } });
        mockFindAll.mockResolvedValue([config]);
        mockFindById.mockResolvedValue(config);
        alpha.listResourceTemplates.mockClear();
        const calls = registerResourcePolicy(({ resource }) => resource.name !== hidden);

        const servers = await request(app).get('/servers').expect(200);
        expect(servers.body.data[0].resourceTemplateCount).toBe(1);
        expect(servers.body.data[0]).not.toHaveProperty('resourceTemplates');
        expect(alpha.listResourceTemplates).not.toHaveBeenCalled();
        expect(calls).toContainEqual(
          expect.objectContaining({
            action: 'resource.discover',
            context: expect.objectContaining({ routeKind: 'dashboard_api' }),
            resource: expect.objectContaining({ name: hidden }),
          }),
        );
        const list = await request(app).get('/resource-templates?serverName=alpha').expect(200);
        expect(list.body.data.map((item: { uriTemplate: string }) => item.uriTemplate)).toEqual([
          template,
        ]);
      });

      it.each(['resource.list', 'resource.discover'])(
        'withholds counts without %s',
        async (denied) => {
          addUpstream('alpha', [template]);
          await start('alpha');
          registerResourcePolicy(({ action }) => action !== denied);
          const servers = await request(app).get('/servers').expect(200);
          expect(servers.body.data[0]).not.toHaveProperty('resourceTemplateCount');
        },
      );

      it('updates the card snapshot only after a successful server refresh', async () => {
        const alpha = addUpstream('alpha', [template]);
        await start('alpha');
        const path = '/resource-templates?serverName=alpha';
        alpha.listResourceTemplates.mockRejectedValueOnce(new Error('timeout'));
        await request(app).get(path).expect(502);
        expect(
          (await request(app).get('/servers').expect(200)).body.data[0].resourceTemplateCount,
        ).toBe(1);
        alpha.listResourceTemplates.mockResolvedValueOnce({ resourceTemplates: [] });
        await request(app).get(path).expect(200);
        expect(
          (await request(app).get('/servers').expect(200)).body.data[0].resourceTemplateCount,
        ).toBe(0);
      });

      it('returns 502 when the selected server times out and allows a retry', async () => {
        const alpha = addUpstream('alpha', [template]);
        await start('alpha');
        alpha.listResourceTemplates.mockRejectedValueOnce(new Error('private timeout details'));

        const path = '/resource-templates?serverName=alpha';
        const failed = await request(app).get(path).expect(502);
        expect(failed.body).toEqual({
          success: false,
          message: 'Could not list resource templates',
        });
        const retry = await request(app).get(path).expect(200);
        expect(retry.body.data).toMatchObject([{ serverName: 'alpha', uriTemplate: template }]);
      });

      it('keeps templates from other servers when one listing fails', async () => {
        const alpha = addUpstream('alpha', [template]);
        addUpstream('beta', [template]);
        await start('alpha', 'beta');
        alpha.listResourceTemplates.mockRejectedValueOnce(new Error('timeout'));

        const list = await request(app).get('/resource-templates').expect(200);
        expect(list.body.data).toMatchObject([{ serverName: 'beta', uriTemplate: template }]);
      });

      it('pins both discovery and reads despite identical templates, static resources and a built-in', async () => {
        const beta = addUpstream('beta', [template]);
        beta.listResources.mockResolvedValue({ resources: [{ uri, name: 'same' }] });
        const alpha = addUpstream('alpha', [template]);
        await start('beta', 'alpha');
        mockFindBuiltinResourceByUri.mockResolvedValue({ uri, content: 'builtin' });
        beta.listResourceTemplates.mockClear();
        const list = await request(app).get('/resource-templates?serverName=alpha').expect(200);
        expect(list.body.data.map((item: { serverName: string }) => item.serverName)).toEqual([
          'alpha',
        ]);
        expect(beta.listResourceTemplates).not.toHaveBeenCalled();
        await request(app).post('/resource-templates/read').send(params).expect(200);
        expect(alpha.readResource).toHaveBeenCalledWith({ uri });
        expect(beta.readResource).not.toHaveBeenCalled();
      });

      it.each([
        ['server', ['beta']],
        ['resource', [{ name: 'alpha', resources: [] }]],
      ])('enforces group %s selection for list and read', async (_label, servers) => {
        const alpha = addUpstream('alpha', [template]);
        mockGroupFindByName.mockResolvedValue({ name: 'team', servers });
        await start('alpha');
        expect(
          (await request(app).get('/resource-templates?group=team').expect(200)).body.data,
        ).toEqual([]);
        await request(app)
          .post('/resource-templates/read')
          .send({ ...params, group: 'team' })
          .expect(404);
        expect(alpha.readResource).not.toHaveBeenCalled();
      });

      it('allows a selected concrete URI but no sibling in that group', async () => {
        const alpha = addUpstream('alpha', [template]);
        mockGroupFindByName.mockResolvedValue({
          name: 'team',
          servers: [{ name: 'alpha', resources: [uri] }],
        });
        await start('alpha');
        expect(
          (await request(app).get('/resource-templates?group=team').expect(200)).body.data,
        ).toHaveLength(1);
        await request(app)
          .post('/resource-templates/read')
          .send({ ...params, group: 'team' })
          .expect(200);
        await request(app)
          .post('/resource-templates/read')
          .send({ ...params, group: 'team', variables: { id: '2' } })
          .expect(404);
        expect(alpha.readResource).toHaveBeenCalledTimes(1);
      });

      it.each(['server', 'discovery', 'template', 'expanded URI'])(
        'checks %s authorization before dispatch',
        async (denied) => {
          const alpha = addUpstream('alpha', [template]);
          await start('alpha');
          alpha.listResourceTemplates.mockClear();
          const calls = registerResourcePolicy(
            ({ action, resource, context }) =>
              denied !== 'server' &&
              !(denied === 'discovery' && context.potential) &&
              !(denied === 'template' && resource.name === template) &&
              !(denied === 'expanded URI' && action === 'resource.read' && resource.name === uri),
          );
          const list = await request(app).get('/resource-templates').expect(200);
          expect(list.body.data).toHaveLength(denied === 'expanded URI' ? 1 : 0);
          await request(app).post('/resource-templates/read').send(params).expect(404);
          expect(calls).toContainEqual(
            expect.objectContaining({
              context: expect.objectContaining({ routeKind: 'dashboard_api' }),
            }),
          );
          expect(alpha.readResource).not.toHaveBeenCalled();
          if (denied === 'server') expect(alpha.listResourceTemplates).not.toHaveBeenCalled();
        },
      );

      it('rejects disabled, unknown and malformed targets, without falling back to a matching template', async () => {
        const alpha = addUpstream('alpha', [template, 'x://items/{+path}']);
        await start('alpha');
        mockFindById.mockResolvedValue(
          makeServerConfig('alpha', { resources: { [template]: { enabled: false } } }),
        );
        expect((await request(app).get('/resource-templates')).body.data).toHaveLength(1);
        for (const change of [
          {},
          { serverName: 'absent' },
          { uriTemplate: 'https://other/{id}{?limit}' },
        ]) {
          await request(app)
            .post('/resource-templates/read')
            .send({ ...params, ...change })
            .expect(404);
        }
        for (const change of [
          { variables: {} },
          { uriTemplate: '{?' },
          { uri: 'x://other' },
          { serverName: [] },
        ]) {
          await request(app)
            .post('/resource-templates/read')
            .send({ ...params, ...change })
            .expect(400);
        }
        expect(alpha.readResource).not.toHaveBeenCalled();
      });

      it('rejects unknown groups and reserved routes instead of widening to all servers', async () => {
        const alpha = addUpstream('alpha', [template]);
        await start('alpha');
        alpha.listResourceTemplates.mockClear();
        for (const group of ['alpha', '$smart', 'unknown']) {
          await request(app).get('/resource-templates').query({ group }).expect(400);
          await request(app)
            .post('/resource-templates/read')
            .send({ ...params, group })
            .expect(400);
        }
        expect(alpha.listResourceTemplates).not.toHaveBeenCalled();
        expect(alpha.readResource).not.toHaveBeenCalled();
      });

      it('rechecks the concrete URI when resource configuration changes after discovery', async () => {
        const alpha = addUpstream('alpha', [template]);
        await start('alpha');
        expect((await request(app).get('/resource-templates')).body.data).toHaveLength(1);
        mockFindById.mockResolvedValue(
          makeServerConfig('alpha', { resources: { [uri]: { enabled: false } } }),
        );
        await request(app).post('/resource-templates/read').send(params).expect(404);
        expect(alpha.readResource).not.toHaveBeenCalled();
      });

      it('does not return missing personal credentials as successful resource content', async () => {
        const alpha = addUpstream('alpha', [template]);
        await start('alpha');
        const info = getServerByName('alpha')!;
        info.config = { ...info.config, oauth: { enabled: true, identityMode: 'personal' } };
        await request(app).post('/resource-templates/read').send(params).expect(404);
        expect(alpha.readResource).not.toHaveBeenCalled();
      });

      it('fails closed on an expired template list if modern refresh fails', async () => {
        const alpha = addUpstream('alpha', [template]);
        await start('alpha');
        Object.assign(alpha, { getProtocolEra: () => 'modern' });
        alpha.listResourceTemplates.mockRejectedValue(new Error('refresh unavailable'));
        await request(app).post('/resource-templates/read').send(params).expect(404);
        await request(app).post('/resource-templates/read').send(params).expect(404);
        expect(alpha.readResource).not.toHaveBeenCalled();
        alpha.listResourceTemplates.mockResolvedValue({
          resourceTemplates: [{ uriTemplate: template, name: 'item' }],
        });
        await request(app).get('/resource-templates').expect(200);
        await request(app).post('/resource-templates/read').send(params).expect(200);
      });

      it('reads multi-segment expansions without refreshing an unsupported static list', async () => {
        const uriTemplate = 'x://files{/path*}{?q}';
        const alpha = addUpstream('alpha', [uriTemplate]);
        await start('alpha');
        Object.assign(alpha, { getProtocolEra: () => 'modern' });
        alpha.listResources.mockClear().mockRejectedValue(new Error('not supported'));
        await request(app)
          .post('/resource-templates/read')
          .send({ serverName: 'alpha', uriTemplate, variables: { path: '["a b","c"]' } })
          .expect(200);
        expect(alpha.readResource).toHaveBeenCalledWith({ uri: 'x://files/a%20b/c' });
        expect(alpha.listResources).not.toHaveBeenCalled();
      });

      it('distinguishes a failed read from a successful text resource beginning with Error:', async () => {
        const alpha = addUpstream('alpha', [template]);
        await start('alpha');
        alpha.readResource
          .mockRejectedValueOnce(new Error('private details'))
          .mockResolvedValueOnce({ contents: [{ uri, text: 'Error: valid content' }] });
        const failed = await request(app).post('/resource-templates/read').send(params).expect(502);
        expect(failed.body.success).toBe(false);
        expect(failed.text).not.toContain('private details');
        expect(
          (await request(app).post('/resource-templates/read').send(params).expect(200)).body.data
            .contents[0].text,
        ).toBe('Error: valid content');
      });
    });

    it('filters discovered templates by canonical URI and immutable server id, not display name', async () => {
      const visible = { uriTemplate: 'x://shared/{id}', name: 'Friendly visible name' };
      const hidden = { uriTemplate: 'x://private/{id}', name: 'Friendly hidden name' };
      const alpha = addUpstream('alpha', []);
      alpha.listResourceTemplates.mockResolvedValue({ resourceTemplates: [visible, hidden] });
      const beta = addUpstream('beta', [visible.uriTemplate]);
      await start('alpha', 'beta');
      alpha.listResourceTemplates.mockClear();
      beta.listResourceTemplates.mockClear();
      const requests = registerResourcePolicy(
        ({ action, resource, context }) =>
          action === 'resource.discover' &&
          (context.potential === true ||
            (resource.serverId === 'alpha-id' && resource.name === visible.uriTemplate)),
      );

      const result = await handleListResourceTemplatesRequest({}, { sessionId: 'pair-session' });

      expect(result.resourceTemplates).toEqual([visible]);
      expect(alpha.listResourceTemplates).toHaveBeenCalledTimes(1);
      expect(beta.listResourceTemplates).toHaveBeenCalledTimes(1);
      expect(
        requests.filter(({ context }) => !context.potential).map(({ resource }) => resource),
      ).toEqual(
        expect.arrayContaining([
          {
            type: 'resource',
            serverName: 'alpha',
            serverId: 'alpha-id',
            name: visible.uriTemplate,
          },
          { type: 'resource', serverName: 'alpha', serverId: 'alpha-id', name: hidden.uriTemplate },
          { type: 'resource', serverName: 'beta', serverId: 'beta-id', name: visible.uriTemplate },
        ]),
      );
    });

    it('does not list templates from a discovery-denied server while listing an allowed server', async () => {
      const alpha = addUpstream('alpha', ['x://alpha/{id}']);
      const beta = addUpstream('beta', ['x://beta/{id}']);
      await start('alpha', 'beta');
      alpha.listResourceTemplates.mockClear();
      beta.listResourceTemplates.mockClear();
      const requests = registerResourcePolicy(
        ({ action, resource }) => action === 'resource.discover' && resource.serverId === 'beta-id',
      );

      const result = await handleListResourceTemplatesRequest({}, { sessionId: 'pair-session' });

      expect(result.resourceTemplates).toEqual([
        { uriTemplate: 'x://beta/{id}', name: 'x://beta/{id}' },
      ]);
      expect(alpha.listResourceTemplates).not.toHaveBeenCalled();
      expect(beta.listResourceTemplates).toHaveBeenCalledTimes(1);
      expect(requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: 'resource.discover',
            resource: expect.objectContaining({ serverName: 'alpha', serverId: 'alpha-id' }),
            context: expect.objectContaining({ potential: true }),
          }),
        ]),
      );
    });

    it.each(['legacy cache miss', 'modern refresh'])(
      'authorizes the concrete read URI before template and resource refresh (%s)',
      async (mode) => {
        const alpha = addUpstream('alpha', ['x://items/{id}']);
        if (mode === 'legacy cache miss') {
          alpha.listResourceTemplates.mockRejectedValueOnce(new Error('temporarily unavailable'));
        } else {
          (alpha as any).getProtocolEra = jest.fn(() => 'modern');
        }
        await start('alpha');
        alpha.listResourceTemplates.mockClear();
        alpha.listResources.mockClear();
        alpha.connect.mockClear();
        const requests = registerResourcePolicy(
          ({ action, resource }) =>
            action === 'resource.discover' ||
            (action === 'resource.read' &&
              resource.serverId === 'alpha-id' &&
              resource.name === 'x://items/42'),
        );

        expect((await read('x://items/41', 'alpha-session')).contents[0].text).toBe(
          'Error: Error | Resource not found: x://items/41',
        );
        expect(alpha.listResourceTemplates).not.toHaveBeenCalled();
        expect(alpha.listResources).not.toHaveBeenCalled();
        expect(alpha.connect).not.toHaveBeenCalled();
        expect(alpha.readResource).not.toHaveBeenCalled();

        expect((await read('x://items/42', 'alpha-session')).contents[0].text).toBe(
          'alpha:x://items/42',
        );
        expect(alpha.listResourceTemplates).toHaveBeenCalledTimes(1);
        expect(alpha.listResources).toHaveBeenCalledTimes(mode === 'modern refresh' ? 1 : 0);
        expect(alpha.readResource).toHaveBeenCalledTimes(1);
        expect(alpha.readResource).toHaveBeenCalledWith({ uri: 'x://items/42' });
        for (const uri of ['x://items/41', 'x://items/42']) {
          expect(requests).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                action: 'resource.read',
                resource: {
                  type: 'resource',
                  serverName: 'alpha',
                  serverId: 'alpha-id',
                  name: uri,
                },
                context: expect.objectContaining({ potential: false }),
              }),
            ]),
          );
        }
      },
    );

    it('skips a denied matching template server and reads the same URI from an allowed server', async () => {
      const alpha = addUpstream('alpha', ['x://items/{id}']);
      const beta = addUpstream('beta', ['x://items/{id}']);
      for (const client of [alpha, beta]) {
        (client as any).getProtocolEra = jest.fn(() => 'modern');
      }
      await start('alpha', 'beta');
      for (const client of [alpha, beta]) {
        client.listResourceTemplates.mockClear();
        client.listResources.mockClear();
      }
      registerResourcePolicy(
        ({ action, resource }) =>
          action === 'resource.read' &&
          resource.serverId === 'beta-id' &&
          resource.name === 'x://items/42',
      );

      const result = await read('x://items/42', 'pair-session');

      expect(result.contents[0].text).toBe('beta:x://items/42');
      expect(alpha.readResource).not.toHaveBeenCalled();
      expect(alpha.listResourceTemplates).not.toHaveBeenCalled();
      expect(alpha.listResources).not.toHaveBeenCalled();
      expect(beta.readResource).toHaveBeenCalledWith({ uri: 'x://items/42' });
      expect(beta.listResourceTemplates).toHaveBeenCalledTimes(1);
      expect(beta.listResources).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])(
      'enforces resource.read on dynamic ui:// fallback (allowed=%s)',
      async (allowed) => {
        const uri = 'ui://widget.html';
        const alpha = addUpstream('alpha', []);
        await start('alpha');
        const server = await getMcpServer('apps-session', 'alpha');
        (server as any)._clientCapabilities = MCP_APPS_CAPABILITIES;
        alpha.listResourceTemplates.mockClear();
        alpha.listResources.mockClear();
        const requests = registerResourcePolicy(
          ({ action, resource }) =>
            allowed &&
            action === 'resource.read' &&
            resource.serverId === 'alpha-id' &&
            resource.name === uri,
        );

        const result = await read(uri, 'apps-session');

        expect(result.contents[0].text).toBe(
          allowed ? `alpha:${uri}` : `Error: Error | Resource not found: ${uri}`,
        );
        expect(alpha.readResource).toHaveBeenCalledTimes(allowed ? 1 : 0);
        if (allowed) expect(alpha.readResource).toHaveBeenCalledWith({ uri });
        expect(alpha.listResourceTemplates).not.toHaveBeenCalled();
        expect(alpha.listResources).not.toHaveBeenCalled();
        expect(requests).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              action: 'resource.read',
              resource: { type: 'resource', serverName: 'alpha', serverId: 'alpha-id', name: uri },
            }),
          ]),
        );
      },
    );

    it('probes only authorized dynamic ui:// candidates on a multi-server Apps route', async () => {
      const uri = 'ui://widget.html';
      const alpha = addUpstream('alpha', []);
      const beta = addUpstream('beta', []);
      await start('alpha', 'beta');
      const server = await getMcpServer('pair-session', 'pair');
      (server as any)._clientCapabilities = MCP_APPS_CAPABILITIES;
      registerResourcePolicy(
        ({ action, resource }) =>
          action === 'resource.read' && resource.serverId === 'beta-id' && resource.name === uri,
      );

      const result = await read(uri, 'pair-session');

      expect(result.contents[0].text).toBe(`beta:${uri}`);
      expect(alpha.readResource).not.toHaveBeenCalled();
      expect(beta.readResource).toHaveBeenCalledTimes(1);
      expect(beta.readResource).toHaveBeenCalledWith({ uri });
    });

    it.each([
      { kind: 'listed', allowed: false },
      { kind: 'listed', allowed: true },
      { kind: 'template', allowed: false },
      { kind: 'template', allowed: true },
    ])(
      'authorizes $kind on-demand reads before waking the client (allowed=$allowed)',
      async ({ kind, allowed }) => {
        const uri = kind === 'listed' ? 'x://static' : 'x://items/42';
        const alpha = addUpstream('alpha', kind === 'template' ? ['x://items/{id}'] : []);
        if (kind === 'listed') {
          alpha.listResources.mockResolvedValue({ resources: [{ uri, name: 'Static' }] });
        }
        await start('alpha');
        const onDemandConfig = makeServerConfig('alpha', { startOnDemand: true });
        mockFindById.mockResolvedValue(onDemandConfig);
        const info = getServerByName('alpha')!;
        info.config = onDemandConfig;
        info.status = 'disconnected';
        info.client = undefined;
        info.transport = undefined;
        const activeCallsBefore = info.activeToolCalls;
        const lastUsedBefore = info.lastUsedAt;
        alpha.connect.mockClear();
        alpha.listResourceTemplates.mockClear();
        alpha.listResources.mockClear();
        registerResourcePolicy(
          ({ action, resource }) =>
            allowed &&
            action === 'resource.read' &&
            resource.serverId === 'alpha-id' &&
            resource.name === uri,
        );

        const result = await read(uri, 'alpha-session');

        expect(result.contents[0].text).toBe(
          allowed ? `alpha:${uri}` : `Error: Error | Resource not found: ${uri}`,
        );
        expect(alpha.connect).toHaveBeenCalledTimes(allowed ? 1 : 0);
        expect(alpha.readResource).toHaveBeenCalledTimes(allowed ? 1 : 0);
        expect(info.status).toBe(allowed ? 'connected' : 'disconnected');
        if (allowed) {
          expect(alpha.readResource).toHaveBeenCalledWith({ uri });
          expect(info.activeToolCalls).toBe(0);
        } else {
          expect(alpha.listResourceTemplates).not.toHaveBeenCalled();
          expect(alpha.listResources).not.toHaveBeenCalled();
          expect(info.client).toBeUndefined();
          expect(info.activeToolCalls).toBe(activeCallsBefore);
          expect(info.lastUsedAt).toBe(lastUsedBefore);
        }
      },
    );
  });

  describe('modern upstreams', () => {
    const addModernUpstream = (name: string, uriTemplates: string[]) => {
      const client = addUpstream(name, uriTemplates);
      (client as any).getProtocolEra = jest.fn(() => 'modern');
      return client;
    };

    it('revalidates templates on a template read instead of trusting the cache', async () => {
      const alpha = addModernUpstream('alpha', ['x://old/{id}']);
      await start('alpha');
      alpha.listResourceTemplates.mockResolvedValue({
        resourceTemplates: [{ uriTemplate: 'x://new/{id}', name: 'new' }],
      });

      expect((await read('x://new/1', 'alpha-session')).contents[0].text).toBe('alpha:x://new/1');
    });

    it('does not list templates for static reads or retry a failed listing on every read', async () => {
      const alpha = addModernUpstream('alpha', []);
      alpha.listResources.mockResolvedValue({
        resources: [{ uri: 'x://static', name: 'Static' }],
      });
      alpha.listResourceTemplates.mockRejectedValue(new Error('Method not found'));
      await start('alpha');
      alpha.listResourceTemplates.mockClear();

      expect((await read('x://static', 'alpha-session')).contents[0].text).toBe('alpha:x://static');
      await read('x://items/1', 'alpha-session');
      await read('x://items/2', 'alpha-session');
      await read('x://items/3', 'alpha-session');

      expect(alpha.listResourceTemplates).toHaveBeenCalledTimes(1);
    });
  });

  describe('regressions', () => {
    it('reads a static resource from the server that lists it, before templates', async () => {
      const alpha = addUpstream('alpha', ['x://items/{id}']);
      const beta = addUpstream('beta', []);
      beta.listResources.mockResolvedValue({
        resources: [{ uri: 'x://items/static', name: 'Static' }],
      });
      await start('alpha', 'beta');

      const result = await read('x://items/static', 'pair-session');

      expect(result.contents[0].text).toBe('beta:x://items/static');
      expect(alpha.readResource).not.toHaveBeenCalled();
    });

    it('still probes ui:// resources on an Apps route and does not fall back to templates', async () => {
      const alpha = addUpstream('alpha', ['ui://{name}']);
      alpha.readResource.mockRejectedValue(new Error('unknown widget'));
      await start('alpha');
      const server = await getMcpServer('apps-session', 'alpha');
      (server as any)._clientCapabilities = MCP_APPS_CAPABILITIES;

      const result = await read('ui://missing.html', 'apps-session');

      expect(alpha.readResource).toHaveBeenCalledTimes(1);
      expect(result.contents[0].text).toBe('Error: Error | Resource not found: ui://missing.html');
    });

    it('serves a dynamic ui:// resource on an Apps route as before', async () => {
      const alpha = addUpstream('alpha', []);
      await start('alpha');
      const server = await getMcpServer('apps-session', 'alpha');
      (server as any)._clientCapabilities = MCP_APPS_CAPABILITIES;

      const result = await read('ui://widget.html', 'apps-session');

      expect(result.contents[0].text).toBe('alpha:ui://widget.html');
      expect(alpha.readResource).toHaveBeenCalledWith({ uri: 'ui://widget.html' });
    });
  });
});
