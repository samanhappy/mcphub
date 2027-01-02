import type { AxiosInstance, InternalAxiosRequestConfig } from 'axios';
import { OpenAPIClient } from '../openapi.js';
import type { ServerConfig } from '../../types/index.js';

async function createClient(
  openapi: Partial<ServerConfig['openapi']> = {},
  headers?: Record<string, string>,
) {
  const client = new OpenAPIClient({
    type: 'openapi',
    headers,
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
                { name: 'cookie', in: 'header', schema: { type: 'string' } },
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
  // An adapter sees the headers as axios sends them, merged with the client's own.
  const adapter = jest.fn(async (config: InternalAxiosRequestConfig) => ({
    data: Buffer.from('{}'),
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  }));
  (client as unknown as { httpClient: AxiosInstance }).httpClient.defaults.adapter = adapter;
  const cookieFor = async (
    args: Record<string, unknown>,
    passthroughHeaders?: Record<string, string>,
  ) => {
    await client.callTool('getProfile', args, passthroughHeaders);
    return adapter.mock.calls[0][0].headers.get('Cookie') ?? undefined;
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
    [
      'adds to a lowercase cookie header parameter',
      { cookie: 'theme=dark', session: 'abc' },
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

  it.each(['Cookie', 'cookie'])('keeps the cookies of a configured %s header', async (name) => {
    const headers = { [name]: 'tenant=t1' };
    const both = await createClient({}, headers);
    expect(await both.cookieFor({ session: 'abc' })).toBe('tenant=t1; session=abc');
    const withoutParameters = await createClient({}, headers);
    expect(await withoutParameters.cookieFor({})).toBe('tenant=t1');
    const withHeaderParameter = await createClient({}, headers);
    expect(await withHeaderParameter.cookieFor({ cookie: 'theme=dark', session: 'abc' })).toBe(
      'tenant=t1; theme=dark; session=abc',
    );
    const withApiKey = await createClient(sessionKey('configured'), headers);
    expect(await withApiKey.cookieFor({ page: 2 })).toBe('tenant=t1; page=2; session=configured');
  });

  it('does not ask for a cookie of the configured Cookie header, which wins', async () => {
    const { schema, cookieFor } = await createClient({}, { Cookie: 'session=configured' });
    expect(schema.properties).not.toHaveProperty('session');
    expect(schema.required).toEqual([]);
    expect(await cookieFor({ session: 'other', page: 2 })).toBe('session=configured; page=2');
  });

  it('merges a passed-through Cookie header, which wins over a parameter', async () => {
    const { cookieFor } = await createClient(
      { passthroughHeaders: ['x-user-cookie->cookie'] },
      { Cookie: 'tenant=t1' },
    );
    expect(
      await cookieFor({ session: 'abc', page: 2 }, { 'x-user-cookie': 'session=caller' }),
    ).toBe('tenant=t1; session=caller; page=2');
  });

  it('makes them optional with cookieSession, as a login call may set the cookie', async () => {
    const { schema } = await createClient({ cookieSession: true });
    expect(schema.properties).toHaveProperty('session');
    expect(schema.required).toEqual([]);
  });
});
