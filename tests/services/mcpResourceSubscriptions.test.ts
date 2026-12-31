import { SUBSCRIPTION_ID_META_KEY } from '@modelcontextprotocol/server';
import type { ServerInfo } from '../../src/types/index.js';

type NotificationHandler = (notification: {
  method: string;
  params: { uri: string; _meta?: Record<string, unknown> };
}) => void;

const createMockClient = (
  options: {
    era?: 'legacy' | 'modern';
    subscribe?: boolean;
  } = {},
) => {
  const era = options.era ?? 'legacy';
  const subscribe = options.subscribe ?? true;
  let notificationHandler: NotificationHandler | undefined;
  let listenSeq = 0;
  const listenClosers = new Map<string, (cause: 'local' | 'graceful' | 'remote') => void>();
  const listenClosedPromises = new Map<string, Promise<'local' | 'graceful' | 'remote'>>();

  const client = {
    registerCapabilities: jest.fn(),
    setRequestHandler: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
    getProtocolEra: jest.fn(() => era),
    getServerCapabilities: jest.fn(() => ({
      tools: {},
      prompts: {},
      resources: subscribe ? { subscribe: true, listChanged: true } : { listChanged: true },
    })),
    getServerVersion: jest.fn(() => ({ name: 'sub-upstream', version: '1.0.0' })),
    getInstructions: jest.fn(),
    listTools: jest.fn().mockResolvedValue({ tools: [] }),
    listPrompts: jest.fn().mockResolvedValue({ prompts: [] }),
    listResources: jest.fn().mockResolvedValue({ resources: [] }),
    listResourceTemplates: jest.fn().mockResolvedValue({ resourceTemplates: [] }),
    readResource: jest.fn(),
    callTool: jest.fn(),
    subscribeResource: jest.fn().mockResolvedValue({}),
    unsubscribeResource: jest.fn().mockResolvedValue({}),
    setNotificationHandler: jest.fn((method: string, handler: NotificationHandler) => {
      if (method === 'notifications/resources/updated') {
        notificationHandler = handler;
      }
    }),
    listen: jest.fn(async (filter: { resourceSubscriptions?: string[] }) => {
      const id = `listen:${listenSeq++}`;
      let resolveClosed!: (cause: 'local' | 'graceful' | 'remote') => void;
      const closed = new Promise<'local' | 'graceful' | 'remote'>((resolve) => {
        resolveClosed = resolve;
      });
      listenClosers.set(id, resolveClosed);
      listenClosedPromises.set(id, closed);
      return {
        honoredFilter: { resourceSubscriptions: filter.resourceSubscriptions ?? [] },
        close: jest.fn(async () => {
          resolveClosed('local');
        }),
        closed,
      };
    }),
    emitUpdate: (uri: string, meta?: Record<string, unknown>) => {
      notificationHandler?.({
        method: 'notifications/resources/updated',
        params: { uri, ...(meta ? { _meta: meta } : {}) },
      });
    },
    endListenStream: (id: string, cause: 'graceful' | 'remote') => {
      listenClosers.get(id)?.(cause);
    },
    getListenClosed: (id: string) => listenClosedPromises.get(id),
  };

  return client;
};

type MockClient = ReturnType<typeof createMockClient>;
const mockClientsByServer = new Map<string, MockClient>();
const mockFallbackClient = createMockClient({ subscribe: false });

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
    if (sessionId.startsWith('alpha')) return 'alpha';
    if (sessionId.startsWith('beta')) return 'beta';
    if (sessionId.startsWith('pair')) return 'pair';
    if (sessionId.startsWith('restricted')) return 'restricted';
    return '';
  }),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn().mockResolvedValue(undefined),
  saveToolsAsVectorEmbeddings: jest.fn().mockResolvedValue(undefined),
}));

const mockFilterData = jest.fn((data: any) => data);
jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({ filterData: mockFilterData })),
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
const mockSetEnabled = jest.fn(async () => true);
const mockDeleteServer = jest.fn(async () => true);
const mockFindBuiltinResourceByUri = jest.fn();
const mockGroupFindByName = jest.fn(async (_name: string) => null as any);
const mockUserFindByUsername = jest.fn(async (_username: string) => null as any);

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: jest.fn(() => ({ findByUsername: mockUserFindByUsername })),
  getBearerKeyDao: jest.fn(() => ({ findById: jest.fn(async () => null) })),
  getServerDao: jest.fn(() => ({
    findAll: mockFindAll,
    findById: mockFindById,
    setEnabled: mockSetEnabled,
    delete: mockDeleteServer,
  })),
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
  getCredentialBindingDao: jest.fn(() => ({
    deleteByServerName: jest.fn(async () => undefined),
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((value: string) => value),
  replaceEnvVars: jest.fn((value: any) => value),
  getNameSeparator: jest.fn(() => '::'),
  getSettingsPath: jest.fn(
    () => `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/mcphub-sub-test-${process.pid}.json`,
  ),
  default: { mcpHubName: 'test-hub', mcpHubVersion: '1.0.0', initTimeout: 60000 },
}));

import {
  cleanupAllServers,
  deleteMcpServer,
  getMcpServer,
  getServerByName,
  handleSubscribeResourceRequest,
  handleUnsubscribeResourceRequest,
  initUpstreamServers,
  removeServer,
  resourceSubscriptions,
  subscribeResourceForClient,
  toggleServerStatus,
} from '../../src/services/mcpService.js';
import {
  ResourceSubscriptionManager,
  type ResourceUpdateDelivery,
} from '../../src/services/mcpResourceSubscriptions.js';
import {
  registerAuthorizationEvaluator,
  type AuthorizationDecision,
  type AuthorizationRequest,
} from '../../src/services/authorization/index.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { PrincipalRuntimeService } from '../../src/services/principalRuntimeService.js';

const flushAsync = async () => {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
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

const addUpstream = (
  name: string,
  options: {
    era?: 'legacy' | 'modern';
    subscribe?: boolean;
    resources?: string[];
    templates?: string[];
  } = {},
): MockClient => {
  const client = createMockClient({ era: options.era, subscribe: options.subscribe });
  client.listResources.mockResolvedValue({
    resources: (options.resources ?? []).map((uri) => ({ uri, name: uri })),
  });
  client.listResourceTemplates.mockResolvedValue({
    resourceTemplates: (options.templates ?? []).map((uriTemplate) => ({
      uriTemplate,
      name: uriTemplate,
    })),
  });
  mockClientsByServer.set(name, client);
  return client;
};

const start = async (...names: string[]) => {
  mockFindAll.mockResolvedValue(names.map((name) => makeServerConfig(name)));
  await initUpstreamServers();
  await flushAsync();
};

describe('MCP resource subscriptions', () => {
  let unregisterPolicy: (() => void) | undefined;

  beforeEach(() => {
    jest.clearAllMocks();
    cleanupAllServers();
    mockClientsByServer.clear();
    mockFilterData.mockImplementation((data: any) => data);
    mockFindById.mockImplementation(async (name: string) => makeServerConfig(name));
    mockFindBuiltinResourceByUri.mockResolvedValue(undefined);
    mockGroupFindByName.mockImplementation(async (name: string) => {
      if (name === 'pair') return { name, servers: ['alpha', 'beta'] };
      return null;
    });
    mockUserFindByUsername.mockResolvedValue(null);
  });

  afterEach(async () => {
    unregisterPolicy?.();
    unregisterPolicy = undefined;
    cleanupAllServers();
    await flushAsync();
  });

  describe('capability advertisement', () => {
    it('advertises resources.subscribe only when an authorized upstream supports it', async () => {
      addUpstream('alpha', { subscribe: true, resources: ['doc://a'] });
      addUpstream('beta', { subscribe: false, resources: ['doc://b'] });
      await start('alpha', 'beta');

      const alphaServer = await getMcpServer('alpha-cap-session', 'alpha');
      const betaServer = await getMcpServer('beta-cap-session', 'beta');
      const pairServer = await getMcpServer('pair-cap-session', 'pair');

      expect(alphaServer.getCapabilities().resources).toEqual({
        listChanged: true,
        subscribe: true,
      });
      expect(betaServer.getCapabilities().resources).toEqual({ listChanged: true });
      expect(pairServer.getCapabilities().resources).toEqual({
        listChanged: true,
        subscribe: true,
      });
    });

    it('advertises and authorizes subscriptions through a live group grant', async () => {
      const alpha = addUpstream('alpha', { subscribe: true, resources: ['doc://grant'] });
      const group = {
        id: 'grants-group',
        name: 'grants',
        owner: 'carol',
        visibility: 'public' as const,
        servers: ['alpha'],
      };
      const grantDefinition = (allowGroupGrants = true) =>
        makeServerConfig('alpha', {
          owner: 'admin',
          visibility: 'group',
          sharedWithUsers: ['carol'],
          allowGroupGrants,
        });
      let allowGroupGrants = true;
      mockGroupFindByName.mockImplementation(async (name: string) =>
        name === 'grants' ? group : null,
      );
      mockFilterData.mockImplementation((data: any[], user?: any) => {
        const current = user ?? UserContextService.getInstance().getCurrentUser();
        if (!current || current.isAdmin) return data;
        return data.filter((item) => {
          if (item.name === 'grants') return true;
          if (item.name === 'alpha' || item.id === 'alpha-id') {
            return item.allowGroupGrants === true && current.username === 'carol';
          }
          return true;
        });
      });
      mockFindById.mockImplementation(async (name: string) =>
        name === 'alpha' ? grantDefinition(allowGroupGrants) : null,
      );
      mockUserFindByUsername.mockImplementation(async (username: string) =>
        username === 'carol' ? { username: 'carol', password: '', userGroups: [] } : null,
      );
      await start('alpha');
      mockFindAll.mockImplementation(async () => [grantDefinition(allowGroupGrants)]);

      const alice = { username: 'alice', password: '', userGroups: ['readers'] };

      // Legacy transports create the session server before the MCP route context
      // exists; global middleware may still have created a bare request context.
      const legacy = await RequestContextService.getInstance().runWithCustomRequestContext(
        { headers: {} },
        () => getMcpServer('grant-legacy-session', 'grants'),
      );
      expect(legacy.getCapabilities().resources).toEqual({ listChanged: true, subscribe: true });

      const server = await getMcpServer('grant-sub-session', 'grants');
      const delivered: ResourceUpdateDelivery[] = [];
      await UserContextService.getInstance().runWithContext(async () => {
        await RequestContextService.getInstance().runWithCustomRequestContext(
          { headers: {}, group: 'grants', username: 'alice' },
          async () => {
            const handle = await subscribeResourceForClient({
              uri: 'doc://grant',
              extra: {},
              sessionId: 'grant-modern',
              protocol: 'modern',
              downstreamSubscriptionId: 'listen-grant',
              deliver: (event) => {
                delivered.push(event);
              },
            });
            const duplicate = await subscribeResourceForClient({
              uri: 'doc://grant',
              extra: {},
              sessionId: 'grant-modern',
              protocol: 'modern',
              downstreamSubscriptionId: 'listen-grant',
              deliver: (event) => {
                delivered.push(event);
              },
            });
            expect(duplicate.id).toBe(handle.id);

            alpha.emitUpdate('doc://grant');
            await flushAsync();
            expect(delivered).toEqual([
              {
                downstreamUri: 'doc://grant',
                upstreamUri: 'doc://grant',
                serverName: 'alpha',
                meta: { [SUBSCRIPTION_ID_META_KEY]: 'listen-grant' },
              },
            ]);

            allowGroupGrants = false;
            alpha.emitUpdate('doc://grant');
            await flushAsync();
            expect(delivered).toHaveLength(1);
            expect(alpha.unsubscribeResource).toHaveBeenCalledWith({ uri: 'doc://grant' });
            expect(resourceSubscriptions.getActiveCount()).toBe(0);
          },
        );
      }, alice);
    });

    it('preserves subscribe capability across idle shutdown and wakes on demand', async () => {
      const alpha = addUpstream('alpha', { subscribe: true, resources: ['doc://idle'] });
      await start('alpha');
      const info = getServerByName('alpha')!;
      expect(info.supportsResourceSubscribe).toBe(true);

      const onDemandConfig = makeServerConfig('alpha', { startOnDemand: true });
      mockFindById.mockResolvedValue(onDemandConfig);
      info.config = onDemandConfig as any;
      info.status = 'disconnected';
      info.client = undefined;
      info.transport = undefined;
      alpha.connect.mockClear();

      const server = await getMcpServer('alpha-idle-session', 'alpha');
      expect(server.getCapabilities().resources).toEqual({ listChanged: true, subscribe: true });

      const sendUpdated = jest.spyOn(server, 'sendResourceUpdated').mockResolvedValue(undefined);
      await handleSubscribeResourceRequest(
        { params: { uri: 'doc://idle' } },
        { sessionId: 'alpha-idle-session' },
        server,
      );

      expect(alpha.connect).toHaveBeenCalledTimes(1);
      expect(info.status).toBe('connected');
      expect(info.activeToolCalls).toBe(1);
      expect(alpha.subscribeResource).toHaveBeenCalledWith({ uri: 'doc://idle' }, info.options);

      alpha.emitUpdate('doc://idle');
      await flushAsync();
      expect(sendUpdated).toHaveBeenCalledWith({ uri: 'doc://idle' });

      await handleUnsubscribeResourceRequest(
        { params: { uri: 'doc://idle' } },
        { sessionId: 'alpha-idle-session' },
        server,
      );
      expect(alpha.unsubscribeResource).toHaveBeenCalledWith({ uri: 'doc://idle' });
      expect(info.activeToolCalls).toBe(0);
    });
  });

  describe('routing and authorization on subscribe', () => {
    it('routes subscriptions for resource templates and rejects unknown, built-in, and unsupported URIs', async () => {
      const alpha = addUpstream('alpha', { subscribe: true, templates: ['doc://items/{id}'] });
      const beta = addUpstream('beta', { subscribe: false, resources: ['doc://readonly'] });
      mockFindBuiltinResourceByUri.mockImplementation(async (uri: string) =>
        uri === 'builtin://static' ? { id: 'b1', uri, name: 'builtin' } : undefined,
      );
      await start('alpha', 'beta');

      const server = await getMcpServer('pair-route-session', 'pair');
      const sendUpdated = jest.spyOn(server, 'sendResourceUpdated').mockResolvedValue(undefined);

      await handleSubscribeResourceRequest(
        { params: { uri: 'doc://items/42' } },
        { sessionId: 'pair-route-session' },
        server,
      );
      expect(alpha.subscribeResource).toHaveBeenCalledWith(
        { uri: 'doc://items/42' },
        getServerByName('alpha')!.options,
      );

      alpha.emitUpdate('doc://items/42');
      await flushAsync();
      expect(sendUpdated).toHaveBeenCalledWith({ uri: 'doc://items/42' });

      await expect(
        handleSubscribeResourceRequest(
          { params: { uri: 'doc://missing' } },
          { sessionId: 'pair-route-session' },
          server,
        ),
      ).rejects.toMatchObject({ code: -32002 });

      await expect(
        handleSubscribeResourceRequest(
          { params: { uri: 'doc://readonly' } },
          { sessionId: 'pair-route-session' },
          server,
        ),
      ).rejects.toMatchObject({ code: -32601 });
      expect(beta.subscribeResource).not.toHaveBeenCalled();

      await expect(
        handleSubscribeResourceRequest(
          { params: { uri: 'builtin://static' } },
          { sessionId: 'pair-route-session' },
          server,
        ),
      ).rejects.toMatchObject({ code: -32601 });
    });

    it('rejects subscribing to disabled or group-excluded resources', async () => {
      const alpha = addUpstream('alpha', {
        subscribe: true,
        resources: ['doc://disabled', 'doc://excluded'],
      });
      mockFindById.mockImplementation(async (name: string) =>
        makeServerConfig(name, {
          resources: { 'doc://disabled': { enabled: false } },
        }),
      );
      mockGroupFindByName.mockImplementation(async (name: string) =>
        name === 'restricted'
          ? { name, servers: [{ name: 'alpha', resources: ['doc://allowed'] }] }
          : null,
      );
      await start('alpha');

      const server = await getMcpServer('restricted-sub-session', 'restricted');
      await expect(
        handleSubscribeResourceRequest(
          { params: { uri: 'doc://disabled' } },
          { sessionId: 'restricted-sub-session' },
          server,
        ),
      ).rejects.toMatchObject({ code: -32002 });
      await expect(
        handleSubscribeResourceRequest(
          { params: { uri: 'doc://excluded' } },
          { sessionId: 'restricted-sub-session' },
          server,
        ),
      ).rejects.toMatchObject({ code: -32002 });
      expect(alpha.subscribeResource).not.toHaveBeenCalled();
    });
  });

  describe('multiple clients, refcounting, and final cleanup', () => {
    it('keeps legacy upstream subscribed until final subscriber leaves and is idempotent per session', async () => {
      const alpha = addUpstream('alpha', { subscribe: true, resources: ['doc://shared'] });
      await start('alpha');

      const serverA = await getMcpServer('alpha-a', 'alpha');
      const serverB = await getMcpServer('alpha-b', 'alpha');
      const sendA = jest.spyOn(serverA, 'sendResourceUpdated').mockResolvedValue(undefined);
      const sendB = jest.spyOn(serverB, 'sendResourceUpdated').mockResolvedValue(undefined);

      await handleSubscribeResourceRequest(
        { params: { uri: 'doc://shared' } },
        { sessionId: 'alpha-a' },
        serverA,
      );
      // Duplicate subscribe on same session must not duplicate upstream calls or notifications.
      await handleSubscribeResourceRequest(
        { params: { uri: 'doc://shared' } },
        { sessionId: 'alpha-a' },
        serverA,
      );
      await handleSubscribeResourceRequest(
        { params: { uri: 'doc://shared' } },
        { sessionId: 'alpha-b' },
        serverB,
      );

      expect(alpha.subscribeResource).toHaveBeenCalledTimes(1);

      alpha.emitUpdate('doc://shared');
      await flushAsync();
      expect(sendA).toHaveBeenCalledTimes(1);
      expect(sendB).toHaveBeenCalledTimes(1);

      // First disconnect must NOT unsubscribe upstream.
      deleteMcpServer('alpha-a');
      await flushAsync();
      expect(alpha.unsubscribeResource).not.toHaveBeenCalled();

      alpha.emitUpdate('doc://shared');
      await flushAsync();
      expect(sendA).toHaveBeenCalledTimes(1);
      expect(sendB).toHaveBeenCalledTimes(2);

      // Final subscriber leaving unsubscribes upstream.
      await handleUnsubscribeResourceRequest(
        { params: { uri: 'doc://shared' } },
        { sessionId: 'alpha-b' },
        serverB,
      );
      await flushAsync();
      expect(alpha.unsubscribeResource).toHaveBeenCalledTimes(1);
      expect(alpha.unsubscribeResource).toHaveBeenCalledWith({ uri: 'doc://shared' });
      expect(resourceSubscriptions.getActiveCount()).toBe(0);
    });

    it('cleans up upstream when all concurrent legacy subscribers cancel before in-flight subscribe resolves', async () => {
      let resolveSubscribe!: () => void;
      const client = createMockClient({ era: 'legacy', subscribe: true });
      client.subscribeResource.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveSubscribe = resolve;
          }),
      );
      const info = {
        name: 'slow',
        status: 'connected' as const,
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        client: client as any,
      } satisfies ServerInfo;
      const manager = new ResourceSubscriptionManager(() => info);

      const abort = new AbortController();
      const pendingA = manager.subscribe({
        id: 'a',
        sessionId: 's1',
        serverName: 'slow',
        serverInfo: info,
        downstreamUri: 'doc://slow',
        upstreamUri: 'doc://slow',
        protocol: 'legacy',
        signal: abort.signal,
        authorizeDelivery: async () => true,
        deliver: jest.fn(),
      });
      abort.abort();
      await flushAsync();
      await manager.unsubscribeBySessionAndUri('s1', 'doc://slow');
      resolveSubscribe();

      await expect(pendingA).rejects.toThrow();
      await flushAsync();
      expect(client.unsubscribeResource).toHaveBeenCalledWith({ uri: 'doc://slow' });
      expect(manager.getActiveCount()).toBe(0);
    });
  });

  describe('mixed protocol versions and correlation preservation', () => {
    it('forwards legacy upstream updates to modern downstream with correlation ID preserved', async () => {
      const alpha = addUpstream('alpha', { era: 'legacy', subscribe: true, resources: ['doc://x'] });
      await start('alpha');

      const delivered: ResourceUpdateDelivery[] = [];
      const handle = await subscribeResourceForClient({
        uri: 'doc://x',
        extra: { group: 'alpha' },
        sessionId: 'modern-s1',
        protocol: 'modern',
        downstreamSubscriptionId: 'listen-abc',
        deliver: (event) => {
          delivered.push(event);
        },
      });

      alpha.emitUpdate('doc://x', { traceparent: '00-123' });
      await flushAsync();

      expect(delivered).toEqual([
        {
          downstreamUri: 'doc://x',
          upstreamUri: 'doc://x',
          serverName: 'alpha',
          meta: {
            traceparent: '00-123',
            [SUBSCRIPTION_ID_META_KEY]: 'listen-abc',
          },
        },
      ]);

      await handle.unsubscribe();
      expect(alpha.unsubscribeResource).toHaveBeenCalledWith({ uri: 'doc://x' });
    });

    it('rejects when a modern upstream does not honor the requested URI in its ack', async () => {
      const client = createMockClient({ era: 'modern', subscribe: true });
      const closeSpy = jest.fn().mockResolvedValue(undefined);
      client.listen.mockResolvedValue({
        honoredFilter: { resourceSubscriptions: [] },
        close: closeSpy,
        closed: new Promise<'local' | 'graceful' | 'remote'>(() => undefined),
      });
      const info: ServerInfo = {
        name: 'modern-reject',
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        client: client as any,
      };
      const manager = new ResourceSubscriptionManager(() => info);

      await expect(
        manager.subscribe({
          id: 'rej-1',
          sessionId: 's1',
          serverName: 'modern-reject',
          serverInfo: info,
          downstreamUri: 'doc://denied',
          upstreamUri: 'doc://denied',
          protocol: 'legacy',
          authorizeDelivery: async () => true,
          deliver: jest.fn(),
        }),
      ).rejects.toThrow(/did not honor/);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(manager.getActiveCount()).toBe(0);
    });
  });

  describe('delivery-time authorization recheck and revocation cleanup', () => {
    it('blocks delivery and cleans up only the revoked subscriber when policy changes', async () => {
      const alpha = addUpstream('alpha', { subscribe: true, resources: ['doc://secret'] });
      await start('alpha');

      const allowedUsers = new Set(['alice', 'bob']);
      const evaluate = (request: AuthorizationRequest): AuthorizationDecision => {
        const allowed =
          request.action !== 'resource.read' ||
          allowedUsers.has(request.subject.principal?.username ?? '');
        return {
          allowed,
          effect: allowed ? 'allow' : 'deny',
          reason: 'test-policy',
          mode: 'managed',
        };
      };
      unregisterPolicy = registerAuthorizationEvaluator({
        id: 'sub-delivery-recheck',
        applies: (req) => req.action === 'resource.read',
        appliesSync: (req) => req.action === 'resource.read',
        evaluate: async (req) => evaluate(req),
        evaluateSync: evaluate,
      });

      const aliceDelivered: ResourceUpdateDelivery[] = [];
      const bobDelivered: ResourceUpdateDelivery[] = [];
      const aliceRevoked = jest.fn();
      const bobRevoked = jest.fn();

      await UserContextService.getInstance().runWithContext(
        () =>
          subscribeResourceForClient({
            uri: 'doc://secret',
            extra: { group: 'alpha' },
            sessionId: 'alice-s',
            protocol: 'legacy',
            deliver: (e) => {
              aliceDelivered.push(e);
            },
            onRevoked: aliceRevoked,
          }),
        { username: 'alice', password: '', isAdmin: false },
      );

      await UserContextService.getInstance().runWithContext(
        () =>
          subscribeResourceForClient({
            uri: 'doc://secret',
            extra: { group: 'alpha' },
            sessionId: 'bob-s',
            protocol: 'legacy',
            deliver: (e) => {
              bobDelivered.push(e);
            },
            onRevoked: bobRevoked,
          }),
        { username: 'bob', password: '', isAdmin: false },
      );

      // Both authorized initially.
      alpha.emitUpdate('doc://secret');
      await flushAsync();
      expect(aliceDelivered).toHaveLength(1);
      expect(bobDelivered).toHaveLength(1);

      // Revoke Alice only.
      allowedUsers.delete('alice');
      alpha.emitUpdate('doc://secret');
      await flushAsync();

      expect(aliceDelivered).toHaveLength(1);
      expect(aliceRevoked).toHaveBeenCalledTimes(1);
      expect(bobDelivered).toHaveLength(2);
      expect(bobRevoked).not.toHaveBeenCalled();
      expect(alpha.unsubscribeResource).not.toHaveBeenCalled();

      // Revoke Bob (final subscriber) -> upstream unsubscribed.
      allowedUsers.delete('bob');
      alpha.emitUpdate('doc://secret');
      await flushAsync();
      expect(bobDelivered).toHaveLength(2);
      expect(bobRevoked).toHaveBeenCalledTimes(1);
      expect(alpha.unsubscribeResource).toHaveBeenCalledTimes(1);
      expect(resourceSubscriptions.getActiveCount()).toBe(0);
    });

    it('blocks delivery and cleans up when resource is disabled or user is disabled after subscribe', async () => {
      const alpha = addUpstream('alpha', { subscribe: true, resources: ['doc://cfg'] });
      await start('alpha');

      mockUserFindByUsername.mockResolvedValue({
        username: 'carol',
        password: '',
        isAdmin: false,
        disabled: false,
      });

      const delivered: ResourceUpdateDelivery[] = [];
      const revoked = jest.fn();
      await UserContextService.getInstance().runWithContext(
        () =>
          subscribeResourceForClient({
            uri: 'doc://cfg',
            extra: { group: 'alpha' },
            sessionId: 'carol-s',
            protocol: 'legacy',
            deliver: (e) => {
              delivered.push(e);
            },
            onRevoked: revoked,
          }),
        { username: 'carol', password: '', isAdmin: false },
      );

      mockFindById.mockImplementation(async (name: string) =>
        makeServerConfig(name, { resources: { 'doc://cfg': { enabled: false } } }),
      );
      alpha.emitUpdate('doc://cfg');
      await flushAsync();

      expect(delivered).toHaveLength(0);
      expect(revoked).toHaveBeenCalledTimes(1);
      expect(alpha.unsubscribeResource).toHaveBeenCalledTimes(1);

      // Test user disabled revocation path too.
      mockFindById.mockImplementation(async (name: string) => makeServerConfig(name));
      const revokedUser = jest.fn();
      await UserContextService.getInstance().runWithContext(
        () =>
          subscribeResourceForClient({
            uri: 'doc://cfg',
            extra: { group: 'alpha' },
            sessionId: 'carol-s2',
            protocol: 'legacy',
            deliver: (e) => {
              delivered.push(e);
            },
            onRevoked: revokedUser,
          }),
        { username: 'carol', password: '', isAdmin: false },
      );

      mockUserFindByUsername.mockResolvedValue({
        username: 'carol',
        password: '',
        isAdmin: false,
        disabled: true,
      });
      alpha.emitUpdate('doc://cfg');
      await flushAsync();

      expect(delivered).toHaveLength(0);
      expect(revokedUser).toHaveBeenCalledTimes(1);
    });

    it('revokes subscriptions permanently on disable and remove', async () => {
      addUpstream('alpha', { subscribe: true, resources: ['doc://a'] });
      await start('alpha');

      const revoked = jest.fn();
      await subscribeResourceForClient({
        uri: 'doc://a',
        extra: { group: 'alpha' },
        sessionId: 'perm-1',
        protocol: 'legacy',
        deliver: jest.fn(),
        onRevoked: revoked,
      });
      await toggleServerStatus('alpha', false);
      await flushAsync();
      expect(revoked).toHaveBeenCalledTimes(1);
      expect(resourceSubscriptions.getActiveCount()).toBe(0);

      // Also verify removeServer.
      await toggleServerStatus('alpha', true);
      await flushAsync();
      const revokedOnRemove = jest.fn();
      await subscribeResourceForClient({
        uri: 'doc://a',
        extra: { group: 'alpha' },
        sessionId: 'perm-2',
        protocol: 'legacy',
        deliver: jest.fn(),
        onRevoked: revokedOnRemove,
      });
      await removeServer('alpha');
      await flushAsync();
      expect(revokedOnRemove).toHaveBeenCalledTimes(1);
      expect(resourceSubscriptions.getActiveCount()).toBe(0);
    });
  });

  describe('upstream reconnect without duplicate notifications', () => {
    it('re-subscribes once per shared legacy URI, skips revoked clients, and ignores stale old client updates', async () => {
      const client1 = createMockClient({ era: 'legacy', subscribe: true });
      const client2 = createMockClient({ era: 'legacy', subscribe: true });
      const info: ServerInfo = {
        name: 'flaky',
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [{ uri: 'doc://live', name: 'live' }],
        createTime: Date.now(),
        client: client1 as any,
      };
      const manager = new ResourceSubscriptionManager(() => info);

      let allowB = true;
      const deliveredA: ResourceUpdateDelivery[] = [];
      const deliveredB: ResourceUpdateDelivery[] = [];
      const revokedB = jest.fn();

      await manager.subscribe({
        id: 'a',
        sessionId: 'sA',
        serverName: 'flaky',
        serverInfo: info,
        downstreamUri: 'doc://live',
        upstreamUri: 'doc://live',
        protocol: 'legacy',
        authorizeDelivery: async () => true,
        deliver: (e) => {
          deliveredA.push(e);
        },
      });
      await manager.subscribe({
        id: 'b',
        sessionId: 'sB',
        serverName: 'flaky',
        serverInfo: info,
        downstreamUri: 'doc://live',
        upstreamUri: 'doc://live',
        protocol: 'legacy',
        authorizeDelivery: async () => allowB,
        deliver: (e) => {
          deliveredB.push(e);
        },
        onRevoked: revokedB,
      });

      expect(client1.subscribeResource).toHaveBeenCalledTimes(1);

      // Simulate unexpected disconnect (non-permanent) and revoke B during downtime.
      await manager.handleServerClosed('flaky', { permanent: false });
      allowB = false;

      // Reconnect with client2; call handleServerConnected twice concurrently to verify idempotency.
      info.client = client2 as any;
      info.status = 'connected';
      await Promise.all([
        manager.handleServerConnected(info),
        manager.handleServerConnected(info),
      ]);

      expect(client2.subscribeResource).toHaveBeenCalledTimes(1);
      expect(client2.setNotificationHandler).toHaveBeenCalledTimes(1);
      expect(revokedB).toHaveBeenCalledTimes(1);

      // Late stale event from old client1 must be ignored.
      client1.emitUpdate('doc://live');
      await flushAsync();
      expect(deliveredA).toHaveLength(0);

      // New event from client2 delivers exactly once to A only.
      client2.emitUpdate('doc://live');
      await flushAsync();
      expect(deliveredA).toHaveLength(1);
      expect(deliveredB).toHaveLength(0);
    });

    it('revokes subscribers if a modern upstream listen stream terminates while connected', async () => {
      const client = createMockClient({ era: 'modern', subscribe: true });
      const info: ServerInfo = {
        name: 'modern-end',
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        client: client as any,
      };
      const manager = new ResourceSubscriptionManager(() => info);
      const revoked = jest.fn();

      await manager.subscribe({
        id: 'm1',
        sessionId: 'sm1',
        serverName: 'modern-end',
        serverInfo: info,
        downstreamUri: 'doc://m',
        upstreamUri: 'doc://m',
        protocol: 'modern',
        downstreamSubscriptionId: 'ds-1',
        authorizeDelivery: async () => true,
        deliver: jest.fn(),
        onRevoked: revoked,
      });

      client.endListenStream('listen:0', 'remote');
      await flushAsync();

      expect(revoked).toHaveBeenCalledTimes(1);
      expect(manager.getActiveCount()).toBe(0);
    });

    it('delivers modern fallback notifications even when upstream includes subscriptionId metadata', async () => {
      const client = createMockClient({ era: 'modern', subscribe: true });
      const info: ServerInfo = {
        name: 'modern-fallback',
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        client: client as any,
      };
      const manager = new ResourceSubscriptionManager(() => info);
      const delivered: ResourceUpdateDelivery[] = [];

      await manager.subscribe({
        id: 'fb-1',
        sessionId: 'sfb-1',
        serverName: 'modern-fallback',
        serverInfo: info,
        downstreamUri: 'hub://doc/fallback',
        upstreamUri: 'doc://fallback',
        protocol: 'modern',
        downstreamSubscriptionId: 'client-fb-1',
        authorizeDelivery: async () => true,
        deliver: (event) => {
          delivered.push(event);
        },
      });

      client.emitUpdate('doc://fallback', {
        [SUBSCRIPTION_ID_META_KEY]: 'upstream-untracked-id',
        trace: 't1',
      });
      await flushAsync();

      expect(delivered).toEqual([
        {
          downstreamUri: 'hub://doc/fallback',
          upstreamUri: 'doc://fallback',
          serverName: 'modern-fallback',
          meta: {
            trace: 't1',
            [SUBSCRIPTION_ID_META_KEY]: 'client-fb-1',
          },
        },
      ]);
    });
  });

  describe('event bridge authorization', () => {
    it('pins a refreshed modern URI to its authorized server and closes just that listen stream', async () => {
      const alpha = addUpstream('alpha', { era: 'modern', subscribe: true });
      await start('alpha');
      const uri = 'doc://added';
      alpha.listResources.mockResolvedValue({ resources: [{ uri, name: 'Added' }] });
      const allowed = jest.fn(async () => true);
      const options = {
        uri,
        extra: { group: 'alpha' },
        sessionId: 'event:test',
        protocol: 'modern' as const,
        deliver: jest.fn(),
        onRevoked: jest.fn(),
      };
      const eventTarget = { name: 'alpha', id: 'alpha-id', authorized: allowed };
      for (const wrong of [{ name: 'beta' }, { id: 'replacement' }]) {
        await expect(
          subscribeResourceForClient({
            ...options,
            eventTarget: { ...eventTarget, ...wrong },
          }),
        ).rejects.toThrow('Resource not found');
      }
      expect(allowed).not.toHaveBeenCalled();
      expect(alpha.listen).not.toHaveBeenCalled();
      const handle = await subscribeResourceForClient({ ...options, eventTarget });
      expect(alpha.listen).toHaveBeenCalledTimes(1);
      expect(await handle.isAuthorized()).toBe(true);
      alpha.emitUpdate(uri);
      await flushAsync();
      expect(options.deliver).toHaveBeenCalledTimes(1);
      allowed.mockResolvedValue(false);
      expect(await handle.isAuthorized()).toBe(false);
      alpha.emitUpdate(uri);
      await flushAsync();
      expect(options.deliver).toHaveBeenCalledTimes(1);
      expect(options.onRevoked).toHaveBeenCalledTimes(1);
      expect(resourceSubscriptions.hasSubscription(options.sessionId, uri)).toBe(false);
      const binding = await alpha.listen.mock.results[0].value;
      expect(binding.close).toHaveBeenCalledTimes(1);
    });

    it('does not bind after a pending event authorization is cancelled', async () => {
      const alpha = addUpstream('alpha', { subscribe: true, resources: ['doc://a'] });
      await start('alpha');
      const controller = new AbortController();
      await expect(
        subscribeResourceForClient({
          uri: 'doc://a',
          sessionId: 'event:cancelled',
          protocol: 'modern',
          signal: controller.signal,
          deliver: jest.fn(),
          eventTarget: {
            name: 'alpha',
            id: 'alpha-id',
            authorized: async () => {
              controller.abort();
              return true;
            },
          },
        }),
      ).rejects.toThrow('Resource not found');
      expect(alpha.subscribeResource).not.toHaveBeenCalled();
      expect(resourceSubscriptions.getActiveCount()).toBe(0);
    });
  });

  describe('modern upstream resource cache refresh and personal-credential servers', () => {
    it('refreshes modern upstream resources list before resolving a newly added static URI', async () => {
      const alpha = addUpstream('alpha', { era: 'modern', subscribe: true, resources: [] });
      await start('alpha');
      expect(getServerByName('alpha')!.resources).toEqual([]);

      // Simulate a new static resource published after initial connect.
      alpha.listResources.mockResolvedValue({
        resources: [{ uri: 'doc://added-later', name: 'Added later' }],
      });

      const delivered: ResourceUpdateDelivery[] = [];
      const handle = await subscribeResourceForClient({
        uri: 'doc://added-later',
        extra: { group: 'alpha' },
        sessionId: 'modern-refresh-sub',
        protocol: 'legacy',
        deliver: (event) => {
          delivered.push(event);
        },
      });

      expect(alpha.listResources).toHaveBeenCalledTimes(2);
      expect(alpha.listen).toHaveBeenCalledWith(
        { resourceSubscriptions: ['doc://added-later'] },
        getServerByName('alpha')!.options,
      );
      await handle.unsubscribe();
    });

    it('projects personal-credential runtimes on subscribe and delivery re-authorization while releasing non-matching and temporary leases', async () => {
      const alphaConfig = makeServerConfig('alpha', {
        type: 'streamable-http',
        url: 'https://alpha.example.test/mcp',
        credentialTemplate: [{ target: 'headers', name: 'Authorization' }],
      });
      const betaConfig = makeServerConfig('beta', {
        type: 'streamable-http',
        url: 'https://beta.example.test/mcp',
        credentialTemplate: [{ target: 'headers', name: 'Authorization' }],
      });
      mockFindAll.mockResolvedValue([alphaConfig, betaConfig]);
      mockFindById.mockImplementation(async (name: string) =>
        name === 'alpha' ? alphaConfig : betaConfig,
      );
      await initUpstreamServers();
      await flushAsync();

      const personalAlphaClient = createMockClient({ era: 'legacy', subscribe: true });
      const personalBetaClient = createMockClient({ era: 'legacy', subscribe: true });
      const alphaInfo: ServerInfo = {
        name: 'alpha',
        config: alphaConfig as any,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [{ uri: 'doc://personal', name: 'personal' }],
        createTime: Date.now(),
        client: personalAlphaClient as any,
        principalUsername: 'alice',
      };
      const betaInfo: ServerInfo = {
        name: 'beta',
        config: betaConfig as any,
        status: 'connected',
        error: null,
        tools: [],
        prompts: [],
        resources: [{ uri: 'doc://other', name: 'other' }],
        createTime: Date.now(),
        client: personalBetaClient as any,
        principalUsername: 'alice',
      };

      const alphaReleases: jest.Mock[] = [];
      const betaReleases: jest.Mock[] = [];
      let allowPersonalAcquire = true;
      const acquireSpy = jest
        .spyOn(PrincipalRuntimeService.prototype, 'acquire')
        .mockImplementation(async (serverName) => {
          if (!allowPersonalAcquire) {
            throw new Error('credential revoked');
          }
          const release = jest.fn();
          if (serverName === 'alpha') {
            alphaReleases.push(release);
            return { info: alphaInfo, release };
          }
          betaReleases.push(release);
          return { info: betaInfo, release };
        });

      try {
        const delivered: ResourceUpdateDelivery[] = [];
        const revoked = jest.fn();
        const handle = await UserContextService.getInstance().runWithContext(
          () =>
            subscribeResourceForClient({
              uri: 'doc://personal',
              extra: { group: 'pair' },
              sessionId: 'personal-s1',
              protocol: 'legacy',
              deliver: (event) => {
                delivered.push(event);
              },
              onRevoked: revoked,
            }),
          { username: 'alice', password: '', isAdmin: false },
        );

        // Non-matching beta lease must be released immediately; alpha lease stays held.
        expect(betaReleases).toHaveLength(1);
        expect(betaReleases[0]).toHaveBeenCalledTimes(1);
        expect(alphaReleases).toHaveLength(1);
        expect(alphaReleases[0]).not.toHaveBeenCalled();

        // Delivery re-authorization acquires a temporary lease and releases it afterward.
        personalAlphaClient.emitUpdate('doc://personal');
        await flushAsync();
        expect(delivered).toHaveLength(1);
        expect(alphaReleases).toHaveLength(2);
        expect(alphaReleases[1]).toHaveBeenCalledTimes(1);
        expect(alphaReleases[0]).not.toHaveBeenCalled();
        expect(revoked).not.toHaveBeenCalled();

        // Revoking personal credentials blocks delivery, revokes, and releases held lease.
        allowPersonalAcquire = false;
        personalAlphaClient.emitUpdate('doc://personal');
        await flushAsync();
        expect(delivered).toHaveLength(1);
        expect(revoked).toHaveBeenCalledTimes(1);
        expect(alphaReleases[0]).toHaveBeenCalledTimes(1);

        await handle.unsubscribe();
      } finally {
        acquireSpy.mockRestore();
      }
    });
  });
});
