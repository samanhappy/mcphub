import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenAPIClient } from '../../src/clients/openapi.js';

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({
    findByUsername: async () => ({ isAdmin: true }),
  }),
}));

test('downloads a public OpenAPI spec and sends API credentials only to the tool endpoint', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/spec.json') {
      if (req.headers.authorization || req.headers['x-private-key']) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          openapi: '3.0.0',
          info: { title: 'Public spec', version: '1.0.0' },
          paths: {
            '/ping': {
              get: { operationId: 'ping', responses: { '200': { description: 'OK' } } },
            },
          },
        }),
      );
      return;
    }
    if (
      req.url === '/ping' &&
      req.headers.authorization === 'Bearer api-token' &&
      req.headers['x-private-key'] === 'static-token'
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      return;
    }
    res.writeHead(401).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const client = new OpenAPIClient({
      type: 'openapi',
      owner: 'admin',
      headers: { 'X-Private-Key': 'static-token' },
      openapi: {
        url: `${origin}/spec.json`,
        specSecurity: { type: 'none' },
        security: { type: 'http', http: { scheme: 'bearer', credentials: 'api-token' } },
      },
    });
    await client.initialize();
    await expect(client.callTool('ping', {})).resolves.toEqual({ ok: true });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
