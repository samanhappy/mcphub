import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenAPIClient } from '../../src/clients/openapi.js';
import type { OpenAPISecurityConfig } from '../../src/types/index.js';

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({
    findByUsername: async () => ({ isAdmin: true }),
  }),
}));

const object = { type: 'object', additionalProperties: true };

const callListOrders = async (
  parameters: Record<string, unknown>[],
  args: Record<string, unknown>,
  security?: OpenAPISecurityConfig,
): Promise<{ path: string; query: string[] }> => {
  const server = createServer((req, res) => res.end(req.url));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const { port } = server.address() as AddressInfo;
    const client = new OpenAPIClient({
      type: 'openapi',
      owner: 'admin',
      openapi: {
        security,
        schema: {
          openapi: '3.0.0',
          info: { title: 'Orders', version: '1.0.0' },
          servers: [{ url: `http://127.0.0.1:${port}/api` }],
          paths: {
            '/orders': {
              get: {
                operationId: 'listOrders',
                parameters: parameters.map((param) => ({ in: 'query', ...param })),
                responses: { '200': { description: 'OK' } },
              },
            },
          },
        },
      },
    });
    await client.initialize();

    const [path, query] = String(await client.callTool('listOrders', args)).split('?');
    return { path, query: query ? query.split('&').sort() : [] };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

test('sends query objects in the style declared by each OpenAPI parameter', async () => {
  const parameters = [
    { name: 'pageable', schema: object },
    { name: 'color', explode: false, schema: object },
    { name: 'range', style: 'pipeDelimited', schema: object },
    { name: 'area', style: 'spaceDelimited', schema: object },
    { name: 'filter', style: 'deepObject', explode: true, schema: object },
    { name: 'q', schema: { type: 'string' } },
  ];

  await expect(
    callListOrders(parameters, {
      pageable: { page: 0, size: 20, sort: ['name,asc', 'id,desc'], unpaged: null },
      color: { R: 100, G: 'a,b', B: undefined },
      range: { from: 1, to: 5 },
      area: { w: 10, h: 20 },
      filter: { status: 'open' },
      q: 'a&b',
    }),
  ).resolves.toEqual({
    path: '/api/orders',
    query: [
      'area=w%2010%20h%2020',
      'color=R,100,G,a%2Cb',
      'filter%5Bstatus%5D=open',
      'page=0',
      'q=a%26b',
      'range=from%7C1%7Cto%7C5',
      'size=20',
      'sort=id%2Cdesc',
      'sort=name%2Casc',
    ],
  });

  await expect(callListOrders(parameters, { pageable: {}, color: {} })).resolves.toEqual({
    path: '/api/orders',
    query: [],
  });
});

test('sends nested objects and arrays in a joined query object as JSON', async () => {
  const city = encodeURIComponent('{"city":"X"}');
  const tags = encodeURIComponent('["a","b"]');

  await expect(
    callListOrders(
      [
        { name: 'color', explode: false, schema: object },
        { name: 'range', style: 'pipeDelimited', schema: object },
        { name: 'area', style: 'spaceDelimited', schema: object },
        { name: 'list', explode: false, schema: { type: 'array', items: object } },
        { name: 'items', schema: { type: 'array', items: object } },
      ],
      {
        color: { addr: { city: 'X' }, tags: ['a', 'b'] },
        range: { addr: { city: 'X' } },
        area: { addr: { city: 'X' } },
        list: [{ city: 'X' }, 1],
        items: [{ city: 'X' }],
      },
    ),
  ).resolves.toMatchObject({
    query: [
      `area=addr%20${city}`,
      `color=addr,${city},tags,${tags}`,
      `items=${city}`,
      `list=${city},1`,
      `range=addr%7C${city}`,
    ],
  });
});

test('does not send object properties that share a name with another parameter or the API key', async () => {
  const parameters = [
    { name: 'pageable', schema: object },
    { name: 'tenantId', schema: { type: 'string' } },
    { name: 'api_key', schema: object },
  ];
  const properties = { page: 0, pageable: 1, tenantId: 'x', api_key: 'y' };
  const security: OpenAPISecurityConfig = {
    type: 'apiKey',
    apiKey: { name: 'api_key', in: 'query', value: 'secret' },
  };

  await expect(
    callListOrders(parameters, { pageable: properties, api_key: properties }, security),
  ).resolves.toMatchObject({ query: ['api_key=secret', 'page=0', 'pageable=1'] });

  // Without a declared parameter of that name, the API key still can't be duplicated.
  await expect(
    callListOrders(parameters.slice(0, 1), { pageable: properties }, security),
  ).resolves.toMatchObject({
    query: ['api_key=secret', 'page=0', 'pageable=1', 'tenantId=x'],
  });
});
