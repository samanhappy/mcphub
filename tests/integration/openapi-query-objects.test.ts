import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenAPIClient } from '../../src/clients/openapi.js';

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({
    findByUsername: async () => ({ isAdmin: true }),
  }),
}));

test('sends query objects in the style declared by each OpenAPI parameter', async () => {
  const server = createServer((req, res) => res.end(req.url));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const { port } = server.address() as AddressInfo;
    const object = { type: 'object', additionalProperties: true };
    const client = new OpenAPIClient({
      type: 'openapi',
      owner: 'admin',
      openapi: {
        schema: {
          openapi: '3.0.0',
          info: { title: 'Orders', version: '1.0.0' },
          servers: [{ url: `http://127.0.0.1:${port}/api` }],
          paths: {
            '/orders': {
              get: {
                operationId: 'listOrders',
                parameters: [
                  { name: 'pageable', in: 'query', schema: object },
                  { name: 'color', in: 'query', explode: false, schema: object },
                  { name: 'range', in: 'query', style: 'pipeDelimited', schema: object },
                  { name: 'size', in: 'query', style: 'spaceDelimited', schema: object },
                  {
                    name: 'filter',
                    in: 'query',
                    style: 'deepObject',
                    explode: true,
                    schema: object,
                  },
                  { name: 'q', in: 'query', schema: { type: 'string' } },
                ],
                responses: { '200': { description: 'OK' } },
              },
            },
          },
        },
      },
    });
    await client.initialize();

    const url = await client.callTool('listOrders', {
      pageable: { page: 0, size: 20, sort: ['name,asc', 'id,desc'], unpaged: null },
      color: { R: 100, G: 'a,b', B: undefined },
      range: { from: 1, to: 5 },
      size: { w: 10, h: 20 },
      filter: { status: 'open' },
      q: 'a&b',
    });
    const [path, query] = String(url).split('?');
    expect(path).toBe('/api/orders');
    expect(query.split('&').sort()).toEqual([
      'color=R,100,G,a%2Cb',
      'filter%5Bstatus%5D=open',
      'page=0',
      'q=a%26b',
      'range=from%7C1%7Cto%7C5',
      'size=20',
      'size=w%2010%20h%2020',
      'sort=id%2Cdesc',
      'sort=name%2Casc',
    ]);

    await expect(client.callTool('listOrders', { pageable: {}, color: {} })).resolves.toBe(
      '/api/orders',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
