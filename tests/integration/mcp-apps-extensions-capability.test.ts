jest.mock('openid-client', () => ({}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createMcpHandler, Server as McpServer } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport, toNodeHandler } from '@modelcontextprotocol/node';
import { clearSettingsCache, getNameSeparator } from '../../src/config/index.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import {
  cleanupAllServers,
  getServerByName,
  initializeClientsFromSettings,
} from '../../src/services/mcpService.js';
import {
  handleMcpOtherRequest,
  handleMcpPostRequest,
  transports,
} from '../../src/services/sseService.js';
import type { McpSettings } from '../../src/types/index.js';
import { MCP_APPS_EXTENSION_ID, MCP_APPS_MIME_TYPE } from '../../src/utils/mcpApps.js';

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
jest.mock('../../src/services/toolResultCompressionService.js', () => ({
  maybeCompressToolResult: (result: unknown) => result,
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: jest.fn(async () => ({ enabled: false })),
}));

const alice = 'alice@example.com';
let app: express.Express;
let server: HttpServer;
let arrUpstreamServer: HttpServer;
let baseUrl: string;
let arrUpstreamUrl: string;
let directory: string;
const capturedModernCaps: Array<Record<string, unknown> | undefined> = [];
const capturedLegacyInitCaps: Array<Record<string, unknown> | undefined> = [];

const originalEnv = {
  MCPHUB_SETTING_PATH: process.env.MCPHUB_SETTING_PATH,
  USE_DB: process.env.USE_DB,
};

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-apps-ext-e2e-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  process.env.USE_DB = 'false';

  app = express();
  app.use(express.json());
  const routes = ['/mcp', '/mcp/:group'];
  app.post(routes, mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
  app.get(routes, mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpOtherRequest);
  app.delete(routes, mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpOtherRequest);

  // Modern 2026-07-28 upstream matching arr-mcp v2.6.1's `declared.extensions` check
  const modernArrHandler = toNodeHandler(
    createMcpHandler(
      () => {
        const upstream = new McpServer(
          { name: 'arr-mcp-fixture', version: '2.6.1' },
          { capabilities: { tools: {}, resources: {} } },
        );
        upstream.setRequestHandler('tools/list', async () => ({
          tools: [
            {
              name: 'get_media_details',
              inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
              _meta: { ui: { resourceUri: 'ui://arr/media-details' } },
            },
          ],
          ttlMs: 0,
        }));
        upstream.setRequestHandler('resources/list', async () => ({
          resources: [],
          ttlMs: 0,
        }));
        upstream.setRequestHandler('resources/read', async ({ params }) => ({
          contents: [
            {
              uri: params.uri,
              mimeType: MCP_APPS_MIME_TYPE,
              text: '<html><body>arr widget</body></html>',
            },
          ],
          ttlMs: 0,
        }));
        upstream.setRequestHandler('tools/call', async () => {
          const declared = upstream.getClientCapabilities() as
            | Record<string, Record<string, unknown>>
            | undefined;
          capturedModernCaps.push(declared as Record<string, unknown> | undefined);
          const uiExt = declared?.extensions?.[MCP_APPS_EXTENSION_ID] as
            | { mimeTypes?: unknown }
            | undefined;
          const hasExtensionsUi =
            Array.isArray(uiExt?.mimeTypes) && uiExt.mimeTypes.includes(MCP_APPS_MIME_TYPE);

          return {
            content: [{ type: 'text', text: 'Found media details' }],
            _meta: {
              'arr-mcp/cards': {
                items: hasExtensionsUi ? [{ title: 'Example Film', mediaType: 'movie' }] : [],
              },
            },
          };
        });
        return upstream;
      },
      { legacy: 'reject' },
    ),
  );
  arrUpstreamServer = createServer((req, res) => {
    void modernArrHandler(req, res);
  });
  await new Promise<void>((resolve) => arrUpstreamServer.listen(0, '127.0.0.1', resolve));
  arrUpstreamUrl = `http://127.0.0.1:${(arrUpstreamServer.address() as AddressInfo).port}`;

  // Legacy 2025-era upstream peer in the same multi-server group
  app.post('/upstream-peer', async (req, res) => {
    if (req.body?.method === 'initialize') {
      capturedLegacyInitCaps.push(
        req.body?.params?.capabilities as Record<string, unknown> | undefined,
      );
    }
    const upstream = new McpServer(
      { name: 'peer-legacy-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    upstream.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'ping', inputSchema: { type: 'object' } }],
    }));
    upstream.setRequestHandler('tools/call', async () => ({
      content: [{ type: 'text', text: 'pong' }],
    }));
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void upstream.close();
    });
    await upstream.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  server = await new Promise<HttpServer>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const settings: McpSettings = {
    mcpServers: {
      arr: {
        type: 'streamable-http',
        url: arrUpstreamUrl,
        owner: alice,
        visibility: 'private',
      },
      peer: {
        type: 'streamable-http',
        url: `${baseUrl}/upstream-peer`,
        owner: alice,
        visibility: 'private',
        protocolNegotiation: 'legacy',
      },
    },
    users: [{ username: alice, password: 'unused', isAdmin: false }],
    groups: [
      {
        id: 'media-group',
        name: 'media',
        owner: alice,
        visibility: 'private',
        servers: ['arr', 'peer'],
      },
    ],
    bearerKeys: [
      {
        id: 'alice-key',
        name: alice,
        token: `${alice}-bearer`,
        kind: 'user',
        owner: alice,
        enabled: true,
        accessType: 'all',
        createdAt: new Date().toISOString(),
      },
    ],
    systemConfig: {
      network: { allowedCidrs: ['127.0.0.1/32'] },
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

  const deadline = Date.now() + 5000;
  while (
    (getServerByName('arr')?.status === 'connecting' ||
      getServerByName('peer')?.status === 'connecting') &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(getServerByName('arr')?.status).toBe('connected');
  expect(getServerByName('peer')?.status).toBe('connected');
});

afterAll(async () => {
  for (const entry of Object.values(transports)) await entry.transport.close();
  cleanupAllServers();
  if (arrUpstreamServer) {
    await new Promise<void>((resolve) => arrUpstreamServer.close(() => resolve()));
  }
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
});

test('forwards MCP Apps extensions capability upstream so card metadata returns through a group route', async () => {
  capturedModernCaps.length = 0;
  const qualifiedToolName = `arr${getNameSeparator()}get_media_details`;
  const clientCapabilities = {
    extensions: {
      [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] },
    },
  };

  const response = await fetch(`${baseUrl}/mcp/media`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${alice}-bearer`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': 'tools/call',
      'Mcp-Name': qualifiedToolName,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: qualifiedToolName,
        arguments: { query: 'example', detail: 'standard', limit: 1 },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': clientCapabilities,
        },
      },
    }),
  });

  expect(response.status).toBe(200);
  const payload = await response.json();
  expect(payload.error).toBeUndefined();
  expect(payload.result?.isError).not.toBe(true);
  expect(payload.result?._meta?.['arr-mcp/cards']?.items).toEqual([
    { title: 'Example Film', mediaType: 'movie' },
  ]);
  expect(capturedModernCaps.at(-1)?.extensions).toEqual({
    [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] },
    'io.modelcontextprotocol/skills': {},
  });
  expect(capturedModernCaps.at(-1)?.experimental).toEqual({
    [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] },
  });
  expect(capturedLegacyInitCaps.at(-1)?.extensions).toEqual({
    [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] },
  });
  expect(capturedLegacyInitCaps.at(-1)?.experimental).toEqual({
    [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] },
  });
});
