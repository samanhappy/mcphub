import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenAPIClient } from '../../src/clients/openapi.js';

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({
    findByUsername: async () => ({ isAdmin: true }),
  }),
}));

test('sends form query arrays with the separators declared by each OpenAPI parameter', async () => {
  const server = createServer((req, res) => res.end(req.url));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const { port } = server.address() as AddressInfo;
    const array = { type: 'array', items: { type: 'string' } };
    const client = new OpenAPIClient({
      type: 'openapi',
      owner: 'admin',
      openapi: {
        schema: {
          openapi: '3.0.0',
          info: { title: 'Search', version: '1.0.0' },
          servers: [{ url: `http://127.0.0.1:${port}/api` }],
          paths: {
            '/search': {
              get: {
                operationId: 'search',
                parameters: [
                  { name: 'color', in: 'query', style: 'form', explode: false, schema: array },
                  { name: 'size', in: 'query', explode: false, schema: array },
                  { name: 'tag', in: 'query', schema: array },
                  { name: 'page', in: 'query', schema: { type: 'integer' } },
                ],
                responses: { '200': { description: 'OK' } },
              },
            },
          },
        },
      },
    });
    await client.initialize();

    const url = await client.callTool('search', {
      color: ['red,blue', 'a&b'],
      size: ['S', 'M'],
      tag: ['one', 'two'],
      page: 2,
    });
    const [path, query] = String(url).split('?');
    expect(path).toBe('/api/search');
    expect(query.split('&').sort()).toEqual([
      'color=red%2Cblue,a%26b',
      'page=2',
      'size=S,M',
      'tag=one',
      'tag=two',
    ]);

    await expect(client.callTool('search', { size: [], color: [''] })).resolves.toBe(
      '/api/search?color=',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
