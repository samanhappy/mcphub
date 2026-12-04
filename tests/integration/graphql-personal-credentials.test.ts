/// <reference types="jest" />

// A graphql server that declares per-user credential slots never connects
// globally (#1657). Its request-owned runtime must still be a GraphQL client
// rather than an SSE MCP dialled at the GraphQL endpoint, and the credential
// the principal bound must reach that endpoint.

import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const mockServerDaoUpdate = jest.fn(async () => undefined);
const mockServerDao = { findById: jest.fn(), update: mockServerDaoUpdate };
const mockCredentialBindingDao = {
  get: jest.fn(),
  hasBindings: jest.fn(async () => true),
};

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  // The current personal-runtime path dials the GraphQL endpoint as an MCP
  // upstream, so the mock has to survive a full connect/list/close cycle for a
  // failing assertion rather than crash the worker.
  Client: class {
    transport: unknown;
    onclose?: () => void;
    constructor(_info?: unknown, _options?: unknown) {}
    async connect(transport?: unknown) {
      this.transport = transport;
    }
    async close() {}
    getServerCapabilities() {
      return { tools: {} };
    }
    getServerVersion() {
      return undefined;
    }
    getProtocolEra() {
      return 'legacy';
    }
    async listTools() {
      return { tools: [] };
    }
    async listPrompts() {
      return { prompts: [] };
    }
    async listResources() {
      return { resources: [] };
    }
    async listResourceTemplates() {
      return { resourceTemplates: [] };
    }
    async callTool() {
      return { content: [{ type: 'text', text: '{}' }] };
    }
    async getPrompt() {
      return { messages: [] };
    }
    async readResource() {
      return { contents: [] };
    }
  },
  SSEClientTransport: class {
    constructor(_url?: unknown, _options?: unknown) {}
    async close() {}
  },
  StreamableHTTPClientTransport: class {
    constructor(_url?: unknown, _options?: unknown) {}
    async close() {}
  },
}));

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest.fn(),
}));

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
}));

jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  registerOAuthClient: jest.fn(),
}));

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
}));

jest.mock('../../src/services/groupService.js', () => ({
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: jest.fn(() => ''),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({
    filterData: (data: any[]) => data,
  })),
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

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(() => jest.fn()),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: jest.fn(() => ({
    findByUsername: jest.fn(async () => ({ isAdmin: true })),
  })),
  getServerDao: jest.fn(() => ({
    findAll: jest.fn(async () => []),
    findById: jest.fn(async () => undefined),
    update: mockServerDaoUpdate,
  })),
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn(async () => ({})),
  })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
    findByName: jest.fn(async () => undefined),
  })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  ...jest.requireActual('../../src/dao/DaoFactory.js'),
  getServerDao: () => mockServerDao,
  getCredentialBindingDao: () => mockCredentialBindingDao,
  getCapabilitySnapshotDao: () => ({ get: jest.fn(async () => null) }),
}));

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((value: string) => value),
  // The real replaceEnvVars rebuilds every object it walks, which is what
  // detaches a resolved configuration from the stored definition. An identity
  // mock would hide a principal's token landing in the shared definition.
  replaceEnvVars: jest.fn((value: any) => (value == null ? [] : structuredClone(value))),
  getNameSeparator: jest.fn(() => '::'),
  getSettingsPath: jest.fn(() => '/tmp/mcphub-graphql-personal-settings.json'),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

import * as mcpService from '../../src/services/mcpService.js';
import { encryptCredentialValues } from '../../src/services/credentialBindingService.js';
import { UserContextService } from '../../src/services/userContextService.js';

const SCHEMA = `
  type Customer { id: ID! name: String! }
  type Query { customer(id: ID!): Customer }
`;

const SERVER_NAME = 'gql';
const USERNAME = 'alice';
const TOOL_NAME = `${SERVER_NAME}::FindCustomer`;
const OPERATION = 'query FindCustomer($id: ID!) { customer(id: $id) { id name } }';

describe('graphql server with per-user credentials (#1657)', () => {
  let server: Server;
  let origin: string;
  let lastHeaders: Record<string, unknown>;
  let tokenRequests: number;

  beforeAll(() => {
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  });

  afterAll(() => {
    delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  });

  beforeEach(async () => {
    lastHeaders = {};
    tokenRequests = 0;
    server = createServer((req, res) => {
      req.on('data', () => undefined);
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url?.startsWith('/token')) {
          tokenRequests += 1;
          res.end(JSON.stringify({ access_token: 'principal-token', expires_in: 3600 }));
          return;
        }
        lastHeaders = req.headers as Record<string, unknown>;
        res.end(JSON.stringify({ data: { customer: { id: '1', name: 'Ada' } } }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;

    // Each read returns a fresh top-level object, as the real DAO does. Its
    // nested objects still alias the settings cache, which is why a resolved
    // configuration has to be rebuilt before anything mutates it.
    mockServerDao.findById.mockImplementation(async () => ({
      name: SERVER_NAME,
      type: 'graphql',
      owner: 'admin',
      visibility: 'public',
      enabled: true,
      url: origin,
      credentialTemplate: [{ target: 'headers', name: 'X-Api-Key' }],
      graphql: { schema: SCHEMA, operations: [{ document: OPERATION }] },
    }));
    // The revision is the ciphertext, so one stored binding must answer every read.
    mockCredentialBindingDao.get.mockResolvedValue({
      serverName: SERVER_NAME,
      username: USERNAME,
      encryptedValues: await encryptCredentialValues(SERVER_NAME, USERNAME, {
        'headers.X-Api-Key': 'alice-key',
      }),
      updatedAt: new Date().toISOString(),
    });
  });

  afterEach(async () => {
    mcpService.setServerInfosForTest([]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('exposes the predefined operations as tools for the bound principal', async () => {
    const tools = await mcpService.getServerToolsForPrincipal(SERVER_NAME, {
      username: USERNAME,
      userGroups: [],
    });

    expect(tools.map((tool) => tool.name)).toEqual([TOOL_NAME]);
  });

  it('sends the bound credential header with a tool call', async () => {
    mcpService.setServerInfosForTest([
      {
        name: SERVER_NAME,
        owner: 'admin',
        visibility: 'public',
        enabled: true,
        status: 'disconnected',
        error: null,
        tools: [],
        prompts: [],
        resources: [],
        createTime: Date.now(),
        config: await mockServerDao.findById(),
      } as any,
    ]);
    const result: any = await UserContextService.getInstance().runWithContext(
      () =>
        mcpService.handleCallToolRequest(
          { params: { name: TOOL_NAME, arguments: { id: '1' } } },
          { sessionId: 'session-1' },
        ),
      { username: USERNAME, userGroups: [] } as any,
    );

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({
      data: { customer: { id: '1', name: 'Ada' } },
    });
    expect(lastHeaders['x-api-key']).toBe('alice-key');
  });

  it('keeps a refreshed oauth2 token out of the shared server configuration', async () => {
    const tokenUrl = `${origin.replace(/\/graphql$/, '')}/token`;
    // One definition object for every read, so an in-place write into the
    // resolved configuration would be visible on it.
    const definition: any = {
      name: SERVER_NAME,
      type: 'graphql',
      owner: 'admin',
      visibility: 'public',
      enabled: true,
      url: origin,
      credentialTemplate: [{ target: 'headers', name: 'X-Api-Key' }],
      graphql: {
        schema: SCHEMA,
        operations: [{ document: OPERATION }],
        security: { type: 'oauth2', oauth2: { tokenUrl, clientId: 'client' } },
      },
    };
    mockServerDao.findById.mockImplementation(async () => definition);
    mockServerDaoUpdate.mockClear();

    const tools = await mcpService.getServerToolsForPrincipal(SERVER_NAME, {
      username: USERNAME,
      userGroups: [],
    });

    expect(tools.map((tool) => tool.name)).toEqual([TOOL_NAME]);
    // The exchange really happened, so a missing write is a decision rather
    // than an unexercised path.
    expect(tokenRequests).toBe(1);
    expect(mockServerDaoUpdate).not.toHaveBeenCalled();
    // A refresh writes both the token and its expiry, so compare the whole
    // object rather than one field.
    expect(definition.graphql.security.oauth2).toEqual({ tokenUrl, clientId: 'client' });
  });
});
