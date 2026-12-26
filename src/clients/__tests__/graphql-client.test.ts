import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GraphQLClient } from '../graphql.js';
import type { ServerConfig } from '../../types/index.js';
import { UnsafeUrlError } from '../../utils/ssrf.js';

const isAdminOwner = { value: false };

jest.mock('../../dao/index.js', () => ({
  getUserDao: () => ({
    findByUsername: jest.fn().mockImplementation(async () => ({ isAdmin: isAdminOwner.value })),
  }),
}));

const SCHEMA = `
  type Customer { id: ID! name: String! }
  type Query {
    """Find a customer by id."""
    customer(id: ID!): Customer
    orders(limit: Int): [String!]!
  }
  type Mutation { createCustomer(name: String!): Customer! }
`;

const PUBLIC_URL = 'https://93.184.216.34/graphql';

function buildConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    type: 'graphql',
    url: PUBLIC_URL,
    owner: 'tester',
    graphql: {
      schema: SCHEMA,
      operations: [
        { document: 'query FindCustomer($id: ID!) { customer(id: $id) { id name } }' },
        { document: 'query ListOrders($limit: Int) { orders(limit: $limit) }' },
      ],
    },
    ...overrides,
  };
}

type TestClient = GraphQLClient & {
  httpClient: { request: jest.Mock; defaults: Record<string, any> };
};

function stubHttpClient(client: GraphQLClient, body: unknown, status = 200): jest.Mock {
  const request = jest.fn().mockResolvedValue({
    data: body,
    status,
    statusText: status === 200 ? 'OK' : 'Bad Request',
    headers: {},
  });
  (client as TestClient).httpClient = { request, defaults: { headers: { common: {} } } };
  return request;
}

describe('GraphQLClient - tool generation', () => {
  beforeEach(() => {
    isAdminOwner.value = false;
  });

  it('exposes one tool per configured operation', async () => {
    const client = new GraphQLClient(buildConfig());
    await client.initialize();

    expect(client.getTools().map((tool) => tool.name)).toEqual(['FindCustomer', 'ListOrders']);
    expect(client.getTools()[0].description).toBe('Find a customer by id.');
    expect(client.getTools()[0].inputSchema).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    });
  });

  it('applies a configured description override', async () => {
    const client = new GraphQLClient(
      buildConfig({
        graphql: {
          schema: SCHEMA,
          operations: [
            {
              document: 'query FindCustomer($id: ID!) { customer(id: $id) { id } }',
              description: 'Look up one customer',
            },
          ],
        },
      }),
    );
    await client.initialize();

    expect(client.getTools()[0].description).toBe('Look up one customer');
  });

  it('rejects a mutation operation', async () => {
    const client = new GraphQLClient(
      buildConfig({
        graphql: {
          schema: SCHEMA,
          operations: [
            {
              document:
                'mutation CreateCustomer($name: String!) { createCustomer(name: $name) { id } }',
            },
          ],
        },
      }),
    );

    await expect(client.initialize()).rejects.toThrow(
      /operation 1: Operation must be a query; mutation is not supported/,
    );
  });

  it('rejects duplicate operation names', async () => {
    const client = new GraphQLClient(
      buildConfig({
        graphql: {
          schema: SCHEMA,
          operations: [
            { document: 'query FindCustomer($id: ID!) { customer(id: $id) { id } }' },
            { document: 'query FindCustomer($id: ID!) { customer(id: $id) { name } }' },
          ],
        },
      }),
    );

    await expect(client.initialize()).rejects.toThrow(
      "Duplicate GraphQL operation name 'FindCustomer'",
    );
  });

  it('rejects an invalid schema document', async () => {
    const client = new GraphQLClient(
      buildConfig({ graphql: { schema: 'type Query {', operations: [] } }),
    );

    await expect(client.initialize()).rejects.toThrow(/Failed to load GraphQL schema/);
  });

  it('rejects a missing endpoint URL', async () => {
    const client = new GraphQLClient(buildConfig({ url: undefined }));

    await expect(client.initialize()).rejects.toThrow('GraphQL server requires an endpoint url');
  });

  it('rejects an endpoint that resolves to an internal address for a non-admin owner', async () => {
    const client = new GraphQLClient(buildConfig({ url: 'http://127.0.0.1:4000/graphql' }));

    await expect(client.initialize()).rejects.toThrow(UnsafeUrlError);
  });

  it('allows an internal endpoint for an admin owner', async () => {
    isAdminOwner.value = true;
    const client = new GraphQLClient(buildConfig({ url: 'http://127.0.0.1:4000/graphql' }));

    await expect(client.initialize()).resolves.toBeUndefined();
  });

  it('collects custom scalar warnings', async () => {
    const client = new GraphQLClient(
      buildConfig({
        graphql: {
          schema: 'scalar DateTime\ntype Query { orders(since: DateTime): [String!]! }',
          operations: [{ document: 'query ListOrders($since: DateTime) { orders(since: $since) }' }],
        },
      }),
    );
    await client.initialize();

    expect(client.getWarnings()).toEqual([
      "Variable $since uses custom scalar 'DateTime', which has no JSON Schema representation; the generated schema accepts any value.",
    ]);
  });
});

describe('GraphQLClient - local file sources', () => {
  let root: string;

  beforeEach(() => {
    isAdminOwner.value = true;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-graphql-client-'));
    fs.writeFileSync(path.join(root, 'schema.graphql'), SCHEMA);
    fs.mkdirSync(path.join(root, 'ops'));
    fs.writeFileSync(
      path.join(root, 'ops', 'find_customer.graphql'),
      'query FindCustomer($id: ID!) { customer(id: $id) { id name } }',
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('builds tools from schema and operation files inside the root', async () => {
    const client = new GraphQLClient(
      buildConfig({
        graphql: {
          root,
          schemaPath: 'schema.graphql',
          operations: [{ path: 'ops/find_customer.graphql' }],
        },
      }),
    );
    await client.initialize();

    expect(client.getTools().map((tool) => tool.name)).toEqual(['FindCustomer']);
  });

  it('rejects a path that escapes the root', async () => {
    const client = new GraphQLClient(
      buildConfig({
        graphql: {
          root,
          schemaPath: '../schema.graphql',
          operations: [{ path: 'ops/find_customer.graphql' }],
        },
      }),
    );

    await expect(client.initialize()).rejects.toThrow(
      'GraphQL schema path resolves outside graphql.root',
    );
  });

  it('rejects file paths for a non-admin owner', async () => {
    isAdminOwner.value = false;
    const client = new GraphQLClient(
      buildConfig({
        graphql: {
          root,
          schemaPath: 'schema.graphql',
          operations: [{ path: 'ops/find_customer.graphql' }],
        },
      }),
    );

    await expect(client.initialize()).rejects.toThrow(
      'GraphQL schema path requires an admin-owned server',
    );
  });
});

describe('GraphQLClient - execution', () => {
  beforeEach(() => {
    isAdminOwner.value = false;
  });

  it('posts the stored document with the supplied variables', async () => {
    const client = new GraphQLClient(buildConfig());
    await client.initialize();
    const request = stubHttpClient(client, { data: { customer: { id: '1', name: 'Ada' } } });

    const result = await client.callTool('FindCustomer', { id: '1' });

    expect(request).toHaveBeenCalledTimes(1);
    const sent = request.mock.calls[0][0];
    expect(sent.method).toBe('post');
    expect(sent.url).toBe(PUBLIC_URL);
    expect(JSON.parse(sent.data)).toEqual({
      query: 'query FindCustomer($id: ID!) {\n  customer(id: $id) {\n    id\n    name\n  }\n}',
      variables: { id: '1' },
      operationName: 'FindCustomer',
    });
    expect(result).toEqual({
      body: { data: { customer: { id: '1', name: 'Ada' } } },
      hasErrors: false,
    });
  });

  it('keeps 64-bit integers in the response body unchanged', async () => {
    const client = new GraphQLClient(buildConfig());
    await client.initialize();
    const raw = '{"data":{"customer":{"id":"1","accountNumber":1867425398122405890,"visits":3}}}';
    // Swap only the transport so axios still runs its own response transforms.
    (client as TestClient).httpClient.defaults.adapter = async (config: any) => ({
      data: raw,
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      config,
      request: {},
    });

    const result = await client.callTool('FindCustomer', { id: '1' });

    expect(JSON.stringify(result.body)).toBe(raw);
    expect(result.hasErrors).toBe(false);
  });

  it('flags GraphQL errors returned with HTTP 200', async () => {
    const client = new GraphQLClient(buildConfig());
    await client.initialize();
    stubHttpClient(client, {
      data: { customer: null },
      errors: [{ message: 'Customer not found', path: ['customer'] }],
    });

    const result = await client.callTool('FindCustomer', { id: 'missing' });

    expect(result.hasErrors).toBe(true);
    expect(result.body).toEqual({
      data: { customer: null },
      errors: [{ message: 'Customer not found', path: ['customer'] }],
    });
  });

  it('throws when the endpoint returns a non-2xx status', async () => {
    const client = new GraphQLClient(buildConfig());
    await client.initialize();
    stubHttpClient(client, { message: 'nope' }, 400);

    await expect(client.callTool('FindCustomer', { id: '1' })).rejects.toThrow(
      /GraphQL request failed: 400 Bad Request/,
    );
  });

  it('returns GraphQL errors sent with a 4xx status', async () => {
    const client = new GraphQLClient(buildConfig());
    await client.initialize();
    const body = {
      errors: [
        {
          message: 'Variable "$id" got invalid value 1; ID cannot represent value: 1',
          extensions: { code: 'BAD_USER_INPUT' },
        },
      ],
    };
    stubHttpClient(client, body, 400);

    const result = await client.callTool('FindCustomer', { id: '1' });

    expect(result.hasErrors).toBe(true);
    expect(result.body).toEqual(body);
  });

  it('includes the response body when a non-2xx status carries no GraphQL errors', async () => {
    const client = new GraphQLClient(buildConfig());
    await client.initialize();
    stubHttpClient(client, { message: 'nope' }, 400);

    await expect(client.callTool('FindCustomer', { id: '1' })).rejects.toThrow(
      'GraphQL request failed: 400 Bad Request {"message":"nope"}',
    );
  });

  it('rejects an unknown tool name', async () => {
    const client = new GraphQLClient(buildConfig());
    await client.initialize();
    const request = stubHttpClient(client, { data: {} });

    await expect(client.callTool('Nope', {})).rejects.toThrow("Unknown GraphQL tool 'Nope'");
    expect(request).not.toHaveBeenCalled();
  });

  it('omits variables that were not supplied', async () => {
    const client = new GraphQLClient(buildConfig());
    await client.initialize();
    const request = stubHttpClient(client, { data: { orders: [] } });

    await client.callTool('ListOrders', { limit: undefined });

    expect(JSON.parse(request.mock.calls[0][0].data).variables).toEqual({});
  });

  it('forwards only configured passthrough headers that are safe', async () => {
    const client = new GraphQLClient(
      buildConfig({
        graphql: {
          schema: SCHEMA,
          operations: [{ document: 'query ListOrders { orders }' }],
          passthroughHeaders: ['X-Trace-Id', 'Authorization'],
        },
      }),
    );
    await client.initialize();
    const request = stubHttpClient(client, { data: { orders: [] } });

    await client.callTool(
      'ListOrders',
      {},
      { 'X-Trace-Id': 'abc', Authorization: 'Bearer secret', 'X-Other': 'ignored' },
    );

    expect(request.mock.calls[0][0].headers).toEqual({ 'X-Trace-Id': 'abc' });
  });

  it('applies configured bearer credentials', async () => {
    const client = new GraphQLClient(
      buildConfig({
        graphql: {
          schema: SCHEMA,
          operations: [{ document: 'query ListOrders { orders }' }],
          security: { type: 'http', http: { scheme: 'bearer', credentials: 'token-123' } },
        },
      }),
    );
    await client.initialize();

    expect((client as TestClient).httpClient.defaults.headers.common.Authorization).toBe(
      'Bearer token-123',
    );
  });

  it('applies the configured static headers', () => {
    const client = new GraphQLClient(
      buildConfig({ headers: { 'X-Api-Key': 'secret-key', 'X-Tenant': 'acme' } }),
    );

    expect((client as TestClient).httpClient.defaults.headers).toMatchObject({
      'X-Api-Key': 'secret-key',
      'X-Tenant': 'acme',
    });
  });
});
