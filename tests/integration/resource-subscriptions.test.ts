jest.mock('openid-client', () => ({}));
jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/mcpOAuthProvider.js', () => ({ createOAuthProvider: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: () => ({ logToolCall: jest.fn() }),
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: jest.fn(async () => ({ enabled: false })),
}));

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server as HttpServer } from 'node:http';
import express from 'express';
import {
  InMemoryTransport,
  SUBSCRIPTION_ID_META_KEY,
  Server as UpstreamServer,
} from '@modelcontextprotocol/server';
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernStreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { Client as LegacyV1Client } from '@modelcontextprotocol/sdk-v1/client/index.js';
import { StreamableHTTPClientTransport as LegacyStreamableHTTPClientTransport } from '@modelcontextprotocol/sdk-v1/client/streamableHttp.js';
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk-v1/types.js';
import { clearSettingsCache } from '../../src/config/index.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { getBearerKeyDao } from '../../src/dao/index.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { LegacyMcpClient } from '../../src/clients/legacyMcpClient.js';
import {
  broadcastToolListChanged,
  cleanupAllServers,
  getServerByName,
  initializeClientsFromSettings,
  resourceSubscriptions,
} from '../../src/services/mcpService.js';
import {
  closeModernMcpHandler,
  handleMcpOtherRequest,
  handleMcpPostRequest,
  handleSseConnection,
  handleSseMessage,
  transports,
} from '../../src/services/sseService.js';
import {
  ResourceSubscriptionManager,
  type ResourceUpdateDelivery,
} from '../../src/services/mcpResourceSubscriptions.js';
import { registerInboundIdentityStrategy } from '../../src/services/inboundIdentity.js';
import { LEGACY_PROTOCOL_VERSIONS } from '../../src/utils/mcpProtocol.js';
import type { McpSettings, ServerInfo } from '../../src/types/index.js';

const waitFor = async (predicate: () => boolean, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  if (!predicate()) {
    throw new Error('Timed out waiting for condition');
  }
};

describe('Resource Subscription HTTP Integration Tests', () => {
  let httpServer: HttpServer;
  let baseURL: string;
  let tempDir: string;
  const originalSettingsPath = process.env.MCPHUB_SETTING_PATH;
  const originalUseDb = process.env.USE_DB;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-resource-subs-'));
    const settingsPath = path.join(tempDir, 'settings.json');
    process.env.MCPHUB_SETTING_PATH = settingsPath;
    process.env.USE_DB = 'false';

    const settings: McpSettings = {
      mcpServers: {
        'sub-server': {
          id: 'sub-server-id',
          name: 'sub-server',
          type: 'streamable-http',
          url: 'http://127.0.0.1:1/unreachable',
          enabled: true,
          owner: 'admin',
          visibility: 'public',
        } as any,
      },
      groups: [],
      users: [],
      bearerKeys: [
        {
          id: 'sub-admin',
          name: 'sub-admin',
          token: 'sub-admin-token',
          kind: 'system',
          enabled: true,
          accessType: 'all',
        },
        {
          id: 'sub-revocable',
          name: 'sub-revocable',
          token: 'sub-revocable-token',
          kind: 'system',
          enabled: true,
          accessType: 'all',
        },
      ],
      systemConfig: {
        routing: {
          enableGlobalRoute: true,
          enableGroupNameRoute: true,
          enableBearerAuth: true,
          bearerAuthKey: 'sub-admin-token',
        },
      },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    clearSettingsCache();
    setDaoFactory(new JsonFileDaoFactory());
    await initializeClientsFromSettings(true);
    await waitFor(() => Boolean(getServerByName('sub-server')), 5000);

    const app = express();
    app.use(express.json());
    app.use(sseUserContextMiddleware);
    app.post('/mcp', handleMcpPostRequest);
    app.post('/mcp/:group', handleMcpPostRequest);
    app.get('/mcp', handleMcpOtherRequest);
    app.delete('/mcp', handleMcpOtherRequest);
    app.get('/sse', handleSseConnection);
    app.post('/messages', handleSseMessage);

    httpServer = createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const address = httpServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to resolve test HTTP server address');
    }
    baseURL = `http://127.0.0.1:${address.port}`;
  }, 30000);

  afterEach(async () => {
    await closeModernMcpHandler();
    await resourceSubscriptions.reset();
    for (const sessionId of Object.keys(transports)) {
      await transports[sessionId].transport.close().catch(() => undefined);
      delete transports[sessionId];
    }
  });

  afterAll(async () => {
    await closeModernMcpHandler();
    cleanupAllServers();
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
    if (originalSettingsPath === undefined) {
      delete process.env.MCPHUB_SETTING_PATH;
    } else {
      process.env.MCPHUB_SETTING_PATH = originalSettingsPath;
    }
    if (originalUseDb === undefined) {
      delete process.env.USE_DB;
    } else {
      process.env.USE_DB = originalUseDb;
    }
    clearSettingsCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const attachLegacyUpstream = async () => {
    const info = getServerByName('sub-server')!;
    const saved = {
      status: info.status,
      client: info.client,
      resources: info.resources,
      resourceTemplates: info.resourceTemplates,
      supportsResourceSubscribe: info.supportsResourceSubscribe,
    };
    const subscribeCalls: string[] = [];
    const unsubscribeCalls: string[] = [];
    let docVersion = 1;

    const upstream = new UpstreamServer(
      { name: 'legacy-sub-upstream', version: '1.0.0' },
      {
        supportedProtocolVersions: LEGACY_PROTOCOL_VERSIONS,
        capabilities: {
          tools: {},
          resources: { subscribe: true, listChanged: true },
        },
      },
    );
    upstream.setRequestHandler('tools/list', async () => ({ tools: [] }));
    upstream.setRequestHandler('resources/list', async () => ({
      resources: [{ uri: 'doc://shared', name: 'Shared doc', mimeType: 'text/plain' }],
    }));
    upstream.setRequestHandler('resources/templates/list', async () => ({
      resourceTemplates: [],
    }));
    upstream.setRequestHandler('resources/read', async (req) => ({
      contents: [
        { uri: req.params.uri, mimeType: 'text/plain', text: `version-${docVersion}` },
      ],
    }));
    upstream.setRequestHandler('resources/subscribe', async (req) => {
      subscribeCalls.push(req.params.uri);
      return {};
    });
    upstream.setRequestHandler('resources/unsubscribe', async (req) => {
      unsubscribeCalls.push(req.params.uri);
      return {};
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await upstream.connect(serverTransport);
    const hubClient = new LegacyMcpClient({ name: 'hub-legacy-sub', version: '1.0.0' });
    await hubClient.connect(clientTransport);

    info.status = 'connected';
    info.error = null;
    info.client = hubClient;
    info.resources = [{ uri: 'doc://shared', name: 'Shared doc', mimeType: 'text/plain' }];
    info.resourceTemplates = [];
    info.supportsResourceSubscribe = true;

    const restore = async () => {
      await resourceSubscriptions.reset();
      info.status = saved.status;
      info.client = saved.client;
      info.resources = saved.resources;
      info.resourceTemplates = saved.resourceTemplates;
      info.supportsResourceSubscribe = saved.supportsResourceSubscribe;
      await hubClient.close();
      await upstream.close();
    };

    return {
      upstream,
      subscribeCalls,
      unsubscribeCalls,
      bumpVersion: () => {
        docVersion += 1;
      },
      restore,
    };
  };

  const attachModernUpstream = async (info: ServerInfo) => {
    const saved = {
      status: info.status,
      client: info.client,
      resources: info.resources,
      resourceTemplates: info.resourceTemplates,
      supportsResourceSubscribe: info.supportsResourceSubscribe,
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const activeListens = new Map<string, string[]>();
    const cancelledListens: string[] = [];

    serverTransport.onmessage = (message) => {
      if ('method' in message && message.method === 'notifications/cancelled') {
        const requestId = (message.params as { requestId?: string })?.requestId;
        if (requestId) {
          cancelledListens.push(requestId);
          activeListens.delete(requestId);
        }
        return;
      }
      if (!('method' in message) || !('id' in message) || message.id === undefined) return;
      if (message.method === 'server/discover') {
        void serverTransport.send({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            supportedVersions: ['2026-07-28'],
            capabilities: { resources: { subscribe: true, listChanged: true } },
          },
        });
      } else if (message.method === 'resources/list') {
        void serverTransport.send({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            resources: [{ uri: 'doc://modern', name: 'Modern doc', mimeType: 'text/plain' }],
          },
        });
      } else if (message.method === 'resources/templates/list') {
        void serverTransport.send({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            resourceTemplates: [],
          },
        });
      } else if (message.method === 'subscriptions/listen') {
        const uris =
          (message.params as { notifications?: { resourceSubscriptions?: string[] } })
            ?.notifications?.resourceSubscriptions ?? [];
        activeListens.set(String(message.id), uris);
        void serverTransport.send({
          jsonrpc: '2.0',
          method: 'notifications/subscriptions/acknowledged',
          params: {
            _meta: { [SUBSCRIPTION_ID_META_KEY]: message.id },
            notifications: { resourceSubscriptions: uris },
          },
        });
      }
    };
    await serverTransport.start();

    const hubClient = new LegacyMcpClient(
      { name: 'hub-modern-sub', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await hubClient.connect(clientTransport);
    expect(hubClient.getProtocolEra()).toBe('modern');

    info.status = 'connected';
    info.error = null;
    info.client = hubClient;
    info.resources = [{ uri: 'doc://modern', name: 'Modern doc', mimeType: 'text/plain' }];
    info.resourceTemplates = [];
    info.supportsResourceSubscribe = true;

    return {
      activeListens,
      cancelledListens,
      emitToAll: async (uri: string) => {
        for (const [listenId, uris] of activeListens) {
          if (uris.includes(uri)) {
            await serverTransport.send({
              jsonrpc: '2.0',
              method: 'notifications/resources/updated',
              params: {
                uri,
                _meta: { [SUBSCRIPTION_ID_META_KEY]: listenId, origin: 'modern-up' },
              },
            });
          }
        }
      },
      restore: async () => {
        await resourceSubscriptions.reset();
        info.status = saved.status;
        info.client = saved.client;
        info.resources = saved.resources;
        info.resourceTemplates = saved.resourceTemplates;
        info.supportsResourceSubscribe = saved.supportsResourceSubscribe;
        await hubClient.close();
        await serverTransport.close();
      },
    };
  };

  it('forwards updates from a legacy upstream to both modern and legacy clients with final cleanup', async () => {
    const fixture = await attachLegacyUpstream();
    const modernClient = new ModernClient(
      { name: 'modern-downstream', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    const legacyClient = new LegacyV1Client(
      { name: 'legacy-downstream', version: '1.0.0' },
      { capabilities: {} },
    );

    const modernResourceEvents: Array<Record<string, unknown>> = [];
    const modernToolListEvents: unknown[] = [];
    const legacyResourceEvents: Array<Record<string, unknown>> = [];

    modernClient.setNotificationHandler('notifications/resources/updated', (note) => {
      modernResourceEvents.push(note as unknown as Record<string, unknown>);
    });
    modernClient.setNotificationHandler('notifications/tools/list_changed', (note) => {
      modernToolListEvents.push(note);
    });
    legacyClient.setNotificationHandler(ResourceUpdatedNotificationSchema, (note) => {
      legacyResourceEvents.push(note as unknown as Record<string, unknown>);
    });

    try {
      await modernClient.connect(
        new ModernStreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
          requestInit: { headers: { Authorization: 'Bearer sub-admin-token' } },
        }),
      );
      expect(modernClient.getProtocolEra()).toBe('modern');
      expect(modernClient.getServerCapabilities()?.resources?.subscribe).toBe(true);

      await legacyClient.connect(
        new LegacyStreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
          requestInit: { headers: { Authorization: 'Bearer sub-admin-token' } },
        }),
      );
      expect(legacyClient.getServerCapabilities()?.resources?.subscribe).toBe(true);

      const modernSub = await modernClient.listen({
        toolsListChanged: true,
        resourceSubscriptions: ['doc://shared', 'doc://denied'],
      });
      expect(modernSub.honoredFilter).toEqual({
        toolsListChanged: true,
        resourceSubscriptions: ['doc://shared'],
      });

      await legacyClient.subscribeResource({ uri: 'doc://shared' });
      expect(fixture.subscribeCalls).toEqual(['doc://shared']);

      fixture.bumpVersion();
      await fixture.upstream.sendResourceUpdated({ uri: 'doc://shared' });
      broadcastToolListChanged();

      await waitFor(
        () =>
          modernResourceEvents.length === 1 &&
          modernToolListEvents.length === 1 &&
          legacyResourceEvents.length === 1,
      );

      expect(modernResourceEvents[0]).toMatchObject({
        params: {
          uri: 'doc://shared',
          _meta: { [SUBSCRIPTION_ID_META_KEY]: expect.any(String) },
        },
      });
      expect(legacyResourceEvents[0]).toMatchObject({
        params: { uri: 'doc://shared' },
      });
      expect(
        (legacyResourceEvents[0].params as { _meta?: Record<string, unknown> })?._meta?.[
          SUBSCRIPTION_ID_META_KEY
        ],
      ).toBeUndefined();

      const updatedRead = await modernClient.readResource({ uri: 'doc://shared' });
      expect(updatedRead.contents[0]).toMatchObject({ text: 'version-2' });

      await modernSub.close();
      await waitFor(() => resourceSubscriptions.getActiveCount() === 1);
      expect(fixture.unsubscribeCalls).toEqual([]);

      await legacyClient.unsubscribeResource({ uri: 'doc://shared' });
      await waitFor(() => fixture.unsubscribeCalls.length === 1);
      expect(fixture.unsubscribeCalls).toEqual(['doc://shared']);
    } finally {
      await legacyClient.close().catch(() => undefined);
      await modernClient.close().catch(() => undefined);
      await fixture.restore();
    }
  });

  it('forwards modern upstream updates to multiple clients without duplicates and isolates teardown', async () => {
    const info = getServerByName('sub-server')!;
    const fixture = await attachModernUpstream(info);

    const modernA = new ModernClient(
      { name: 'modern-a', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    const modernB = new ModernClient(
      { name: 'modern-b', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );

    const eventsA: Array<Record<string, unknown>> = [];
    const eventsB: Array<Record<string, unknown>> = [];
    modernA.setNotificationHandler('notifications/resources/updated', (n) =>
      eventsA.push(n as unknown as Record<string, unknown>),
    );
    modernB.setNotificationHandler('notifications/resources/updated', (n) =>
      eventsB.push(n as unknown as Record<string, unknown>),
    );

    try {
      await modernA.connect(
        new ModernStreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
          requestInit: { headers: { Authorization: 'Bearer sub-admin-token' } },
        }),
      );
      await modernB.connect(
        new ModernStreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
          requestInit: { headers: { Authorization: 'Bearer sub-admin-token' } },
        }),
      );

      const subA = await modernA.listen({ resourceSubscriptions: ['doc://modern'] });
      const subB = await modernB.listen({ resourceSubscriptions: ['doc://modern'] });
      expect(fixture.activeListens.size).toBe(2);

      await fixture.emitToAll('doc://modern');
      await waitFor(() => eventsA.length === 1 && eventsB.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(eventsA).toHaveLength(1);
      expect(eventsB).toHaveLength(1);
      expect(eventsA[0]).toMatchObject({
        params: {
          uri: 'doc://modern',
          _meta: { origin: 'modern-up', [SUBSCRIPTION_ID_META_KEY]: expect.any(String) },
        },
      });

      await subA.close();
      await waitFor(() => fixture.cancelledListens.length === 1);

      await fixture.emitToAll('doc://modern');
      await waitFor(() => eventsB.length === 2);
      expect(eventsA).toHaveLength(1);

      await subB.close();
      await waitFor(() => fixture.cancelledListens.length === 2);
    } finally {
      await modernA.close().catch(() => undefined);
      await modernB.close().catch(() => undefined);
      await fixture.restore();
    }
  });

  it('correlates independent modern upstream listen streams and rewrites downstream URI and subscriptionId', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const listenRequests: Array<{ id: string | number; uris: string[] }> = [];
    const cancelledIds: Array<string | number> = [];

    serverTransport.onmessage = (message) => {
      if ('method' in message && message.method === 'notifications/cancelled') {
        const requestId = (message.params as { requestId?: string | number })?.requestId;
        if (requestId !== undefined) cancelledIds.push(requestId);
        return;
      }
      if (!('method' in message) || !('id' in message) || message.id === undefined) return;
      if (message.method === 'server/discover') {
        void serverTransport.send({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            supportedVersions: ['2026-07-28'],
            capabilities: { resources: { subscribe: true, listChanged: true } },
          },
        });
        return;
      }
      if (message.method === 'subscriptions/listen') {
        const notifications = (
          message.params as { notifications?: { resourceSubscriptions?: string[] } }
        )?.notifications;
        listenRequests.push({
          id: message.id,
          uris: notifications?.resourceSubscriptions ?? [],
        });
        void serverTransport.send({
          jsonrpc: '2.0',
          method: 'notifications/subscriptions/acknowledged',
          params: {
            _meta: { [SUBSCRIPTION_ID_META_KEY]: message.id },
            notifications: {
              resourceSubscriptions: notifications?.resourceSubscriptions ?? [],
            },
          },
        });
      }
    };
    await serverTransport.start();

    const upstreamClient = new LegacyMcpClient(
      { name: 'hub-modern-correlation', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await upstreamClient.connect(clientTransport);
    expect(upstreamClient.getProtocolEra()).toBe('modern');

    const info: ServerInfo = {
      name: 'modern-up',
      status: 'connected',
      error: null,
      tools: [],
      prompts: [],
      resources: [{ uri: 'up://doc/1', name: 'doc' }],
      createTime: Date.now(),
      client: upstreamClient,
    };
    const manager = new ResourceSubscriptionManager(() => info);
    const legacyReceived: ResourceUpdateDelivery[] = [];
    const modernReceived: ResourceUpdateDelivery[] = [];

    try {
      const subLegacy = await manager.subscribe({
        id: 'sub-legacy',
        sessionId: 'legacy-session',
        serverName: 'modern-up',
        serverInfo: info,
        downstreamUri: 'hub://legacy/doc/1',
        upstreamUri: 'up://doc/1',
        protocol: 'legacy',
        authorizeDelivery: async () => true,
        deliver: (event) => {
          legacyReceived.push(event);
        },
      });
      const subModern = await manager.subscribe({
        id: 'sub-modern',
        sessionId: 'modern-session',
        serverName: 'modern-up',
        serverInfo: info,
        downstreamUri: 'hub://modern/doc/1',
        upstreamUri: 'up://doc/1',
        protocol: 'modern',
        downstreamSubscriptionId: 'client-stream-99',
        authorizeDelivery: async () => true,
        deliver: (event) => {
          modernReceived.push(event);
        },
      });

      expect(listenRequests).toHaveLength(2);

      await serverTransport.send({
        jsonrpc: '2.0',
        method: 'notifications/resources/updated',
        params: {
          uri: 'up://doc/1',
          _meta: {
            [SUBSCRIPTION_ID_META_KEY]: listenRequests[0].id,
            traceId: 'trace-legacy',
          },
        },
      });
      await serverTransport.send({
        jsonrpc: '2.0',
        method: 'notifications/resources/updated',
        params: {
          uri: 'up://doc/1',
          _meta: {
            [SUBSCRIPTION_ID_META_KEY]: listenRequests[1].id,
            traceId: 'trace-modern',
          },
        },
      });
      await waitFor(() => legacyReceived.length === 1 && modernReceived.length === 1);

      expect(legacyReceived).toEqual([
        {
          downstreamUri: 'hub://legacy/doc/1',
          upstreamUri: 'up://doc/1',
          serverName: 'modern-up',
          meta: { traceId: 'trace-legacy' },
        },
      ]);
      expect(modernReceived).toEqual([
        {
          downstreamUri: 'hub://modern/doc/1',
          upstreamUri: 'up://doc/1',
          serverName: 'modern-up',
          meta: {
            traceId: 'trace-modern',
            [SUBSCRIPTION_ID_META_KEY]: 'client-stream-99',
          },
        },
      ]);

      await subLegacy.unsubscribe();
      await subModern.unsubscribe();
      await waitFor(() => cancelledIds.length === 2);
      expect(cancelledIds).toEqual(
        expect.arrayContaining([listenRequests[0].id, listenRequests[1].id]),
      );
    } finally {
      await upstreamClient.close();
      await serverTransport.close();
    }
  });

  it('blocks delivery and closes the modern subscription stream after bearer key revocation', async () => {
    const fixture = await attachLegacyUpstream();
    const bearerKeyDao = getBearerKeyDao();
    const client = new ModernClient(
      { name: 'revocable-modern', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    const events: unknown[] = [];
    client.setNotificationHandler('notifications/resources/updated', (n) => events.push(n));

    try {
      await client.connect(
        new ModernStreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
          requestInit: { headers: { Authorization: 'Bearer sub-revocable-token' } },
        }),
      );
      const sub = await client.listen({ resourceSubscriptions: ['doc://shared'] });
      expect(sub.honoredFilter).toEqual({ resourceSubscriptions: ['doc://shared'] });

      await bearerKeyDao.update('sub-revocable', { enabled: false });
      await fixture.upstream.sendResourceUpdated({ uri: 'doc://shared' });

      await waitFor(() => fixture.unsubscribeCalls.length === 1);
      const closeReason = await sub.closed;
      expect(['graceful', 'remote']).toContain(closeReason);
      expect(events).toHaveLength(0);
    } finally {
      await bearerKeyDao.update('sub-revocable', { enabled: true }).catch(() => undefined);
      await client.close().catch(() => undefined);
      await fixture.restore();
    }
  });

  it('tears down a shared-token modern listen stream immediately on client TCP FIN without affecting the sibling', async () => {
    const info = getServerByName('sub-server')!;
    const fixture = await attachModernUpstream(info);
    const port = Number(new URL(baseURL).port);
    const modernB = new ModernClient(
      { name: 'modern-b-fin', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    const eventsB: unknown[] = [];
    modernB.setNotificationHandler('notifications/resources/updated', (n) => eventsB.push(n));

    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 'listen:0',
      method: 'subscriptions/listen',
      params: {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        notifications: { resourceSubscriptions: ['doc://modern'] },
      },
    });
    const socket = net.connect(port, '127.0.0.1');
    let received = '';
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8');
    });

    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      await modernB.connect(
        new ModernStreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
          requestInit: { headers: { Authorization: 'Bearer sub-admin-token' } },
        }),
      );
      const subB = await modernB.listen({ resourceSubscriptions: ['doc://modern'] });
      expect(subB.honoredFilter).toEqual({ resourceSubscriptions: ['doc://modern'] });

      socket.write(
        [
          'POST /mcp HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Authorization: Bearer sub-admin-token',
          'Content-Type: application/json',
          'Accept: application/json, text/event-stream',
          `Content-Length: ${Buffer.byteLength(body)}`,
          '',
          body,
        ].join('\r\n'),
      );
      await waitFor(() => received.includes('notifications/subscriptions/acknowledged'));
      expect(fixture.activeListens.size).toBe(2);

      // Half-close write side (TCP FIN); allowHalfOpen keeps Node HTTP open unless socket end is watched.
      socket.end();
      await waitFor(() => fixture.cancelledListens.length === 1);

      await fixture.emitToAll('doc://modern');
      await waitFor(() => eventsB.length === 1);

      await subB.close();
      await waitFor(() => fixture.cancelledListens.length === 2);
    } finally {
      socket.destroy();
      await modernB.close().catch(() => undefined);
      await fixture.restore();
    }
  });

  it('captures numeric JSON-RPC listen IDs on LegacyMcpClient and correlates notifications', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.onmessage = (message) => {
      if (!('method' in message) || !('id' in message) || message.id === undefined) return;
      if (message.method === 'server/discover') {
        void serverTransport.send({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            supportedVersions: ['2026-07-28'],
            capabilities: { resources: { subscribe: true } },
          },
        });
      }
    };
    await serverTransport.start();

    const hubClient = new LegacyMcpClient(
      { name: 'hub-numeric-id', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await hubClient.connect(clientTransport);
    const info: ServerInfo = {
      name: 'numeric-id-up',
      status: 'connected',
      error: null,
      tools: [],
      prompts: [],
      resources: [{ uri: 'doc://num', name: 'num' }],
      createTime: Date.now(),
      client: hubClient,
    };
    const manager = new ResourceSubscriptionManager(() => info);
    const delivered: ResourceUpdateDelivery[] = [];
    const closeSpy = jest.fn().mockResolvedValue(undefined);
    try {
      const listenSpy = jest.spyOn(hubClient, 'listen').mockImplementation(async () => {
        await clientTransport.send({
          jsonrpc: '2.0',
          id: 42,
          method: 'subscriptions/listen',
          params: { notifications: { resourceSubscriptions: ['doc://num'] } },
        });
        return {
          honoredFilter: { resourceSubscriptions: ['doc://num'] },
          close: closeSpy,
          closed: new Promise<'local' | 'graceful' | 'remote'>(() => undefined),
        };
      });

      const sub = await manager.subscribe({
        id: 'num-sub',
        sessionId: 'num-session',
        serverName: 'numeric-id-up',
        serverInfo: info,
        downstreamUri: 'hub://num',
        upstreamUri: 'doc://num',
        protocol: 'legacy',
        authorizeDelivery: async () => true,
        deliver: (event) => {
          delivered.push(event);
        },
      });
      listenSpy.mockRestore();

      await serverTransport.send({
        jsonrpc: '2.0',
        method: 'notifications/resources/updated',
        params: {
          uri: 'doc://num',
          _meta: { [SUBSCRIPTION_ID_META_KEY]: 42, trace: 'num' },
        },
      });
      await waitFor(() => delivered.length === 1);
      expect(delivered).toEqual([
        {
          downstreamUri: 'hub://num',
          upstreamUri: 'doc://num',
          serverName: 'numeric-id-up',
          meta: { trace: 'num' },
        },
      ]);

      await sub.unsubscribe();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await hubClient.close();
      await serverTransport.close();
    }
  });

  it('preserves custom headers for pluggable inbound identity strategies during delivery recheck', async () => {
    const fixture = await attachLegacyUpstream();
    let allowAssertion = true;
    const unregister = registerInboundIdentityStrategy({
      id: 'sub-custom-header',
      matches: (req) => typeof req.headers['x-custom-assertion'] === 'string',
      verify: async (req) => {
        if (!allowAssertion || req.headers['x-custom-assertion'] !== 'valid-user') {
          return { status: 'rejected', reason: 'assertion revoked' };
        }
        return {
          status: 'authenticated',
          identity: {
            issuer: 'https://idp.example.test',
            subject: 'sub-user-1',
            username: 'custom-sub-user',
            credentialFingerprint: 'fp-custom-sub-1',
          },
        };
      },
    });

    const client = new ModernClient(
      { name: 'custom-header-modern', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    const events: unknown[] = [];
    client.setNotificationHandler('notifications/resources/updated', (n) => events.push(n));

    try {
      await client.connect(
        new ModernStreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
          requestInit: { headers: { 'x-custom-assertion': 'valid-user' } },
        }),
      );
      const sub = await client.listen({ resourceSubscriptions: ['doc://shared'] });
      expect(sub.honoredFilter).toEqual({ resourceSubscriptions: ['doc://shared'] });

      await fixture.upstream.sendResourceUpdated({ uri: 'doc://shared' });
      await waitFor(() => events.length === 1);

      allowAssertion = false;
      await fixture.upstream.sendResourceUpdated({ uri: 'doc://shared' });
      await waitFor(() => fixture.unsubscribeCalls.length === 1);
      const closeReason = await sub.closed;
      expect(['graceful', 'remote']).toContain(closeReason);
      expect(events).toHaveLength(1);
    } finally {
      unregister();
      await client.close().catch(() => undefined);
      await fixture.restore();
    }
  });

  it('acknowledges remaining URIs when an earlier URI is revoked during multi-URI setup', async () => {
    const info = getServerByName('sub-server')!;
    const saved = {
      status: info.status,
      client: info.client,
      resources: info.resources,
      resourceTemplates: info.resourceTemplates,
      supportsResourceSubscribe: info.supportsResourceSubscribe,
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const upstream = new UpstreamServer(
      { name: 'multi-uri-upstream', version: '1.0.0' },
      {
        supportedProtocolVersions: LEGACY_PROTOCOL_VERSIONS,
        capabilities: {
          tools: {},
          resources: { subscribe: true, listChanged: true },
        },
      },
    );
    upstream.setRequestHandler('tools/list', async () => ({ tools: [] }));
    upstream.setRequestHandler('resources/list', async () => ({
      resources: [
        { uri: 'doc://one', name: 'One', mimeType: 'text/plain' },
        { uri: 'doc://two', name: 'Two', mimeType: 'text/plain' },
      ],
    }));
    upstream.setRequestHandler('resources/templates/list', async () => ({
      resourceTemplates: [],
    }));
    let resolveSecond!: () => void;
    let secondStarted!: () => void;
    const secondStartedPromise = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    upstream.setRequestHandler('resources/subscribe', async (req) => {
      if (req.params.uri === 'doc://two') {
        secondStarted();
        await new Promise<void>((resolve) => {
          resolveSecond = resolve;
        });
      }
      return {};
    });
    upstream.setRequestHandler('resources/unsubscribe', async () => ({}));
    await upstream.connect(serverTransport);
    const hubClient = new LegacyMcpClient({ name: 'hub-multi-uri', version: '1.0.0' });
    await hubClient.connect(clientTransport);

    info.status = 'connected';
    info.error = null;
    info.client = hubClient;
    info.resources = [
      { uri: 'doc://one', name: 'One', mimeType: 'text/plain' },
      { uri: 'doc://two', name: 'Two', mimeType: 'text/plain' },
    ];
    info.resourceTemplates = [];
    info.supportsResourceSubscribe = true;

    const client = new ModernClient(
      { name: 'multi-uri-client', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    const events: Array<{ params?: { uri?: string } }> = [];
    client.setNotificationHandler('notifications/resources/updated', (n) =>
      events.push(n as { params?: { uri?: string } }),
    );

    try {
      await client.connect(
        new ModernStreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
          requestInit: { headers: { Authorization: 'Bearer sub-admin-token' } },
        }),
      );
      const listenPromise = client.listen({
        resourceSubscriptions: ['doc://one', 'doc://two'],
      });
      await secondStartedPromise;

      // Revoke URI #1 by removing it from the server cache and emitting an update while URI #2 awaits.
      // URI #2 is already indexed while its upstream subscribe is in flight, so active count drops 2 -> 1.
      info.resources = [{ uri: 'doc://two', name: 'Two', mimeType: 'text/plain' }];
      await upstream.sendResourceUpdated({ uri: 'doc://one' });
      await waitFor(() => resourceSubscriptions.getActiveCount() === 1);

      resolveSecond();
      const sub = await listenPromise;
      expect(sub.honoredFilter).toEqual({ resourceSubscriptions: ['doc://two'] });

      await upstream.sendResourceUpdated({ uri: 'doc://two' });
      await waitFor(() => events.length === 1);
      expect(events[0].params?.uri).toBe('doc://two');
      await sub.close();
    } finally {
      resolveSecond?.();
      await client.close().catch(() => undefined);
      await resourceSubscriptions.reset();
      info.status = saved.status;
      info.client = saved.client;
      info.resources = saved.resources;
      info.resourceTemplates = saved.resourceTemplates;
      info.supportsResourceSubscribe = saved.supportsResourceSubscribe;
      await hubClient.close();
      await upstream.close();
    }
  });
});
