/// <reference types="jest" />

import { previewGraphQLToolStats } from '../../src/services/graphqlToolStatsService.js';
import type { ServerConfig } from '../../src/types/index.js';
import { UnsafeUrlError } from '../../src/utils/ssrf.js';

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({
    findByUsername: jest.fn().mockResolvedValue({ isAdmin: false }),
  }),
}));

const PUBLIC_URL = 'https://93.184.216.34/graphql';

const SCHEMA = `
  type Customer { id: ID! name: String! }
  type Query {
    customer(id: ID!): Customer
    orders(limit: Int): [String!]!
  }
  type Mutation { createCustomer(name: String!): Customer! }
`;

const buildConfig = (operations: NonNullable<ServerConfig['graphql']>['operations']): ServerConfig => ({
  type: 'graphql',
  url: PUBLIC_URL,
  graphql: { schema: SCHEMA, operations },
});

describe('previewGraphQLToolStats', () => {
  it('counts tools and measures the generated definitions', async () => {
    const stats = await previewGraphQLToolStats(
      buildConfig([
        { document: 'query FindCustomer($id: ID!) { customer(id: $id) { id name } }' },
        { document: 'query ListOrders($limit: Int) { orders(limit: $limit) }' },
      ]),
    );

    expect(stats.toolCount).toBe(2);
    expect(stats.definitionsBytes).toBeGreaterThan(0);
    expect(stats.estimatedTokens).toBeGreaterThan(0);
    expect(stats.warnings).toEqual([]);

    // Deterministic: an identical configuration yields identical numbers.
    const again = await previewGraphQLToolStats(
      buildConfig([
        { document: 'query FindCustomer($id: ID!) { customer(id: $id) { id name } }' },
        { document: 'query ListOrders($limit: Int) { orders(limit: $limit) }' },
      ]),
    );
    expect(again).toEqual(stats);
  });

  it('reports zeros for a configuration without operations', async () => {
    const stats = await previewGraphQLToolStats(buildConfig([]));

    expect(stats.toolCount).toBe(0);
    expect(stats.estimatedTokens).toBe(0);
  });

  it('surfaces custom scalar warnings', async () => {
    const stats = await previewGraphQLToolStats({
      type: 'graphql',
      url: PUBLIC_URL,
      graphql: {
        schema: 'scalar DateTime\ntype Query { orders(since: DateTime): [String!]! }',
        operations: [{ document: 'query ListOrders($since: DateTime) { orders(since: $since) }' }],
      },
    });

    expect(stats.warnings).toEqual([
      "Variable $since uses custom scalar 'DateTime', which has no JSON Schema representation; the generated schema accepts any value.",
    ]);
  });

  it('rejects a mutation operation', async () => {
    await expect(
      previewGraphQLToolStats(
        buildConfig([
          {
            document:
              'mutation CreateCustomer($name: String!) { createCustomer(name: $name) { id } }',
          },
        ]),
      ),
    ).rejects.toThrow(/Operation must be a query; mutation is not supported/);
  });

  it('rejects an endpoint that resolves to an internal address', async () => {
    await expect(
      previewGraphQLToolStats({
        ...buildConfig([{ document: 'query ListOrders { orders }' }]),
        url: 'http://127.0.0.1:4000/graphql',
      }),
    ).rejects.toThrow(UnsafeUrlError);
  });
});
