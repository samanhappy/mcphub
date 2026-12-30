import { OpenAPIClient } from '../openapi.js';
import type { ServerConfig } from '../../types/index.js';

async function createClient(openapi: Partial<ServerConfig['openapi']> = {}) {
  const client = new OpenAPIClient({
    type: 'openapi',
    openapi: {
      schema: {
        openapi: '3.0.0',
        info: { title: 'Profile API', version: '1.0.0' },
        servers: [{ url: 'https://203.0.113.10' }],
        paths: {
          '/me': {
            get: {
              operationId: 'getProfile',
              parameters: [
                { name: 'session', in: 'cookie', required: true, schema: { type: 'string' } },
                { name: 'page', in: 'cookie', schema: { type: 'integer' } },
                { name: 'Cookie', in: 'header', schema: { type: 'string' } },
              ],
              responses: { '200': { description: 'Success' } },
            },
          },
        },
      },
      ...openapi,
    },
  });
  await client.initialize();
  const request = jest.fn().mockResolvedValue({ data: { ok: true } });
  (client as unknown as { httpClient: { request: jest.Mock } }).httpClient = { request };
  const cookieFor = async (args: Record<string, unknown>) => {
    await client.callTool('getProfile', args);
    return request.mock.calls[0][0].headers?.Cookie;
  };
  return { schema: client.getTools()[0].inputSchema as any, cookieFor };
}

const sessionKey = (value: string): Partial<ServerConfig['openapi']> => ({
  security: { type: 'apiKey', apiKey: { name: 'session', in: 'cookie', value } },
});

describe('OpenAPIClient - cookie parameters', () => {
  it('advertises them in the input schema', async () => {
    const { schema } = await createClient();
    expect(schema.properties.session).toEqual({
      type: 'string',
      description: 'Cookie parameter: session',
    });
    expect(schema.properties.page.type).toBe('integer');
    expect(schema.required).toEqual(['session']);
  });

  it.each([
    ['joins the values given', { session: 'abc', page: 0 }, 'session=abc; page=0'],
    ['leaves out null and missing values', { session: 'abc', page: null }, 'session=abc'],
    ['sends no header without a value', {}, undefined],
    ['keeps a base64 token as it is', { session: 'a+b/c==' }, 'session=a+b/c=='],
    [
      'does not let a value add a cookie or a header',
      { session: 'a; admin=1\r\nX: "é"' },
      'session=a%3B%20admin=1%0D%0AX:%20%22%C3%A9%22',
    ],
    [
      'adds to a Cookie header parameter',
      { Cookie: 'theme=dark', session: 'abc' },
      'theme=dark; session=abc',
    ],
  ])('%s', async (_name, args, expected) => {
    const { cookieFor } = await createClient();
    expect(await cookieFor(args)).toBe(expected);
  });

  it('does not ask for the cookie of the configured API key, which always wins', async () => {
    const { schema, cookieFor } = await createClient(sessionKey('configured'));
    expect(schema.properties).not.toHaveProperty('session');
    expect(schema.required).toEqual([]);
    expect(await cookieFor({ session: 'other', page: 2 })).toBe('session=configured; page=2');
  });

  it('still asks for it while the API key has no value', async () => {
    const { schema } = await createClient(sessionKey(''));
    expect(schema.required).toEqual(['session']);
  });

  it('makes them optional with cookieSession, as a login call may set the cookie', async () => {
    const { schema } = await createClient({ cookieSession: true });
    expect(schema.properties).toHaveProperty('session');
    expect(schema.required).toEqual([]);
  });
});
