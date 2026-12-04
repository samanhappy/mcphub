/// <reference types="jest" />

// End-to-end coverage for the graphql server type (#1657): connecting a
// configured source through mcpService and calling one of its tools against a
// real GraphQL endpoint that reports errors with HTTP 200.

import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn(),
  SSEClientTransport: jest.fn(),
  StreamableHTTPClientTransport: jest.fn(),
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
    update: jest.fn(async () => undefined),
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

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((value: string) => value),
  replaceEnvVars: jest.fn((value: any) => value),
  getNameSeparator: jest.fn(() => '::'),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

import * as mcpService from '../../src/services/mcpService.js';

const SCHEMA = `
  type Customer { id: ID! name: String! }
  type Query { customer(id: ID!): Customer }
`;

const buildDeclaration = (
  url: string,
  operations: any[],
  schema = SCHEMA,
  extra: Record<string, unknown> = {},
) => ({
  name: 'gql',
  type: 'graphql' as const,
  owner: 'admin',
  visibility: 'public' as const,
  url,
  graphql: { schema, operations },
  ...extra,
});

describe('graphql server type end to end (#1657)', () => {
  let server: Server;
  let origin: string;
  let respond: (body: unknown, status?: number) => void;
  let lastHeaders: Record<string, unknown>;

  beforeEach(async () => {
    let next: { body: unknown; status: number } = { body: { data: {} }, status: 200 };
    respond = (body, status = 200) => {
      next = { body, status };
    };
    lastHeaders = {};
    server = createServer((req, res) => {
      lastHeaders = req.headers as Record<string, unknown>;
      let payload = '';
      req.on('data', (chunk) => (payload += chunk));
      req.on('end', () => {
        res.writeHead(next.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(next.body));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
  });

  afterEach(async () => {
    mcpService.setServerInfosForTest([]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('connects and exposes one prefixed tool per operation', async () => {
    const infos = await mcpService.initializeClientsFromSettings(false, undefined, {
      declarations: [
        buildDeclaration(origin, [
          { document: 'query FindCustomer($id: ID!) { customer(id: $id) { id name } }' },
        ]),
      ],
    });

    const info = infos.find((entry) => entry.name === 'gql');
    expect(info?.status).toBe('connected');
    expect(info?.error).toBeNull();
    expect(info?.tools.map((tool) => tool.name)).toEqual(['gql::FindCustomer']);
    expect(info?.graphqlClient).toBeDefined();
    // No MCP handshake happens, so no transport or client is created.
    expect(info?.transport).toBeUndefined();
    expect(info?.client).toBeUndefined();
  });

  it('marks a partial result as an error even when the endpoint returns HTTP 200', async () => {
    const infos = await mcpService.initializeClientsFromSettings(false, undefined, {
      declarations: [
        buildDeclaration(origin, [
          { document: 'query FindCustomer($id: ID!) { customer(id: $id) { id name } }' },
        ]),
      ],
    });
    mcpService.setServerInfosForTest(infos);

    respond({
      data: { customer: null },
      errors: [{ message: 'Customer not found', path: ['customer'] }],
    });

    const result: any = await mcpService.handleCallToolRequest(
      { params: { name: 'gql::FindCustomer', arguments: { id: 'missing' } } },
      { sessionId: 'session-1' },
    );

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      data: { customer: null },
      errors: [{ message: 'Customer not found', path: ['customer'] }],
    });
  });

  it('returns the response body without isError when there are no GraphQL errors', async () => {
    const infos = await mcpService.initializeClientsFromSettings(false, undefined, {
      declarations: [
        buildDeclaration(origin, [
          { document: 'query FindCustomer($id: ID!) { customer(id: $id) { id name } }' },
        ]),
      ],
    });
    mcpService.setServerInfosForTest(infos);

    respond({ data: { customer: { id: '1', name: 'Ada' } } });

    const result: any = await mcpService.handleCallToolRequest(
      { params: { name: 'gql::FindCustomer', arguments: { id: '1' } } },
      { sessionId: 'session-1' },
    );

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({
      data: { customer: { id: '1', name: 'Ada' } },
    });
  });

  it('leaves the server disconnected when an operation is a mutation', async () => {
    const infos = await mcpService.initializeClientsFromSettings(false, undefined, {
      declarations: [
        buildDeclaration(
          origin,
          [
            {
              document:
                'mutation CreateCustomer($name: String!) { createCustomer(name: $name) { id } }',
            },
          ],
          `${SCHEMA}\ntype Mutation { createCustomer(name: String!): Customer! }`,
        ),
      ],
    });

    const info = infos.find((entry) => entry.name === 'gql');
    expect(info?.status).toBe('disconnected');
    expect(info?.error).toContain('Operation must be a query');
  });

  it('sends the configured static headers with every call', async () => {
    const infos = await mcpService.initializeClientsFromSettings(false, undefined, {
      declarations: [
        buildDeclaration(
          origin,
          [{ document: 'query FindCustomer($id: ID!) { customer(id: $id) { id name } }' }],
          SCHEMA,
          { headers: { 'X-Api-Key': 'secret-key' } },
        ),
      ],
    });
    mcpService.setServerInfosForTest(infos);

    respond({ data: { customer: { id: '1', name: 'Ada' } } });
    await mcpService.handleCallToolRequest(
      { params: { name: 'gql::FindCustomer', arguments: { id: '1' } } },
      { sessionId: 'session-1' },
    );

    expect(lastHeaders['x-api-key']).toBe('secret-key');
  });
});
