import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenAPIClient } from '../../src/clients/openapi.js';

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({
    findByUsername: async () => ({ isAdmin: true }),
  }),
}));

test('sends query arrays with the separators declared by each OpenAPI parameter', async () => {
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
                  { name: 'ids', in: 'query', style: 'pipeDelimited', schema: array },
                  { name: 'words', in: 'query', style: 'spaceDelimited', schema: array },
                  {
                    name: 'part',
                    in: 'query',
                    style: 'pipeDelimited',
                    explode: true,
                    schema: array,
                  },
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
      ids: ['1', '2', 'a&b'],
      words: ['x', 'y'],
      part: ['p', 'q'],
      page: 2,
    });
    const [path, query] = String(url).split('?');
    expect(path).toBe('/api/search');
    expect(query.split('&').sort()).toEqual([
      'color=red%2Cblue,a%26b',
      'ids=1%7C2%7Ca%26b',
      'page=2',
      'part=p',
      'part=q',
      'size=S,M',
      'tag=one',
      'tag=two',
      'words=x%20y',
    ]);

    await expect(client.callTool('search', { size: [], color: [''] })).resolves.toBe(
      '/api/search?color=',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
