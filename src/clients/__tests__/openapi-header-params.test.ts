import { OpenAPIClient } from '../openapi.js';
import type { ServerConfig } from '../../types/index.js';

const config: ServerConfig = {
  type: 'openapi',
  openapi: {
    schema: {
      openapi: '3.0.0',
      info: { title: 'Payments API', version: '1.0.0' },
      servers: [{ url: 'https://203.0.113.10' }],
      paths: {
        '/payments': {
          post: {
            operationId: 'createPayment',
            parameters: [
              { name: 'Idempotency-Key', in: 'header', schema: { type: 'string' } },
              { name: 'X-Retry', in: 'header', schema: { type: 'integer' } },
            ],
            responses: { '200': { description: 'Success' } },
          },
        },
      },
    },
  },
};

describe('OpenAPIClient - header parameters', () => {
  test.each([
    [
      'sends the values given',
      { 'Idempotency-Key': 'a1', 'X-Retry': 0 },
      { 'Idempotency-Key': 'a1', 'X-Retry': '0' },
    ],
    ['leaves out null and missing values', { 'Idempotency-Key': null }, {}],
  ])('%s', async (_name, args, expected) => {
    const client = new OpenAPIClient(config);
    await client.initialize();
    const request = jest.fn().mockResolvedValue({ data: { ok: true } });
    (client as unknown as { httpClient: { request: jest.Mock } }).httpClient = { request };

    await client.callTool('createPayment', args);

    expect(request.mock.calls[0][0].headers ?? {}).toEqual(expected);
  });
});
