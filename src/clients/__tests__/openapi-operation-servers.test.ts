import { OpenAPIV3 } from 'openapi-types';
import { OpenAPIClient } from '../openapi.js';

type TestClient = OpenAPIClient & {
  allowInternalNetworks: boolean;
  httpClient: { request: jest.Mock };
};

const responses = { '200': { description: 'ok' } };

const createClient = async (
  servers: OpenAPIV3.ServerObject[] | undefined,
  options?: ConstructorParameters<typeof OpenAPIClient>[1],
): Promise<TestClient> => {
  const client = new OpenAPIClient(
    {
      type: 'openapi',
      openapi: {
        schema: {
          openapi: '3.0.3',
          info: { title: 'Servers API', version: '1.0.0' },
          servers,
          paths: {
            '/plain': { get: { operationId: 'plain', responses } },
            '/files': {
              servers: [{ url: 'http://127.0.0.1:9002/path' }],
              get: { operationId: 'listFiles', responses },
              post: {
                operationId: 'uploadFile',
                servers: [
                  {
                    url: 'http://127.0.0.1:9003/{stage}/',
                    variables: { stage: { default: 'operation' } },
                  },
                ],
                responses,
              },
            },
            '/empty': { get: { operationId: 'empty', servers: [], responses } },
          },
        } as OpenAPIV3.Document,
      },
    },
    options,
  ) as TestClient;
  await client.initialize();
  client.allowInternalNetworks = true;
  client.httpClient = {
    ...client.httpClient,
    request: jest.fn().mockResolvedValue({ data: 'ok', headers: {} }),
  };
  return client;
};

const documentServers = [{ url: 'http://127.0.0.1:9001/v1' }];

const requestedUrl = async (client: TestClient, tool: string): Promise<string> => {
  await client.callTool(tool, {});
  const { baseURL, url } = client.httpClient.request.mock.calls[0][0];
  return `${baseURL}${url}`;
};

describe('OpenAPIClient - servers declared by an operation or its path', () => {
  test.each([
    ['plain', 'http://127.0.0.1:9001/v1/plain'],
    ['listFiles', 'http://127.0.0.1:9002/path/files'],
    ['uploadFile', 'http://127.0.0.1:9003/operation/files'],
    ['empty', 'http://127.0.0.1:9001/v1/empty'],
  ])('%s goes to the servers closest to the operation', async (tool, expected) => {
    const client = await createClient(documentServers);
    expect(await requestedUrl(client, tool)).toBe(expected);
  });

  test('the document needs no servers for an operation that has its own', async () => {
    const client = await createClient(undefined);
    expect(await requestedUrl(client, 'uploadFile')).toBe('http://127.0.0.1:9003/operation/files');
  });

  test('a personal token is not sent to an operation server on another origin', async () => {
    const client = await createClient(documentServers, {
      getPersonalAccessToken: async () => 'personal-token',
    });
    await expect(client.callTool('listFiles', {})).rejects.toThrow(
      'outside the personal OAuth API origin',
    );
    expect(client.httpClient.request).not.toHaveBeenCalled();
  });
});
