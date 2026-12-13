import { auth, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { MCPHubOAuthProvider } from '../../src/services/mcpOAuthProvider.js';
import { getServerDao } from '../../src/dao/index.js';
import type { ServerConfig } from '../../src/types/index.js';

jest.mock('../../src/dao/index.js', () => ({ getServerDao: jest.fn() }));
jest.mock('../../src/services/mcpService.js', () => ({ getServerByName: jest.fn() }));
jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  initializeOAuthForServer: jest.fn(),
  getRegisteredClient: jest.fn(),
  removeRegisteredClient: jest.fn(),
  createOAuthFetch: jest.fn(),
  fetchScopesFromServer: jest.fn(),
}));

const issuer = 'https://as.example.com';
const serverUrl = 'https://mcp.example.com/mcp';
const installBaseUrl = 'https://hub.example.com';
const clientMetadataUrl = `${installBaseUrl}/oauth/client-metadata.json`;

let stored: ServerConfig;
let registrationCalls: number;
let tokenBody: URLSearchParams;
let cimdSupported: boolean;
let registrationEndpoint: string | undefined;

const fetchFn: typeof fetch = async (input, init) => {
  const url = String(input);
  if (url === `${issuer}/token`) {
    tokenBody = new URLSearchParams(String(init?.body));
    return Response.json({ access_token: 'access-token', token_type: 'Bearer' });
  }
  if (url === `${issuer}/register`) {
    registrationCalls++;
    const submitted = JSON.parse(String(init?.body));
    return Response.json({ ...submitted, client_id: 'registered-client' }, { status: 201 });
  }
  if (url.includes('oauth-protected-resource')) {
    return Response.json({ resource: serverUrl, authorization_servers: [issuer] });
  }
  return Response.json({
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    ...(registrationEndpoint ? { registration_endpoint: registrationEndpoint } : {}),
    ...(cimdSupported ? { client_id_metadata_document_supported: true } : {}),
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
  });
};

const createProvider = (baseUrl: string | undefined = installBaseUrl) =>
  new MCPHubOAuthProvider('upstream', structuredClone(stored), baseUrl);

const start = (provider: MCPHubOAuthProvider) => auth(provider, { serverUrl, fetchFn });

const startAndExpectAuthorization = async (provider: MCPHubOAuthProvider) => {
  await expect(start(provider)).rejects.toThrow('OAuth authorization required');
  const authorizationUrl = stored.oauth?.pendingAuthorization?.authorizationUrl;
  expect(authorizationUrl).toBeDefined();
  return new URL(authorizationUrl!);
};

const finish = (provider: MCPHubOAuthProvider) =>
  new StreamableHTTPClientTransport(new URL(serverUrl), {
    authProvider: provider,
    fetch: fetchFn,
  }).finishAuth('authorization-code');

beforeEach(() => {
  registrationCalls = 0;
  tokenBody = new URLSearchParams();
  cimdSupported = true;
  registrationEndpoint = undefined;
  stored = { url: serverUrl, oauth: { scopes: [] } };
  jest.mocked(getServerDao).mockReturnValue({
    findById: jest.fn(async () => ({ name: 'upstream', ...structuredClone(stored) })),
    update: jest.fn(async (_name, updates) => {
      stored = structuredClone({ ...stored, ...updates });
      return { name: 'upstream', ...structuredClone(stored) };
    }),
  } as unknown as ReturnType<typeof getServerDao>);
});

it('identifies MCPHub by metadata document URL when the authorization server has no registration endpoint', async () => {
  const provider = createProvider();

  const authorizationUrl = await startAndExpectAuthorization(provider);
  expect(authorizationUrl.searchParams.get('client_id')).toBe(clientMetadataUrl);
  expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');
  expect(registrationCalls).toBe(0);
  expect(stored.oauth?.clientId).toBe(clientMetadataUrl);
  // Marked as the hub's own, so a later installation Base URL change re-derives it
  // instead of presenting a document URL this hub no longer publishes.
  expect(stored.oauth?.clientIdIsMetadataDocument).toBe(true);

  await finish(provider);
  expect(tokenBody.get('client_id')).toBe(clientMetadataUrl);
  expect(tokenBody.get('client_secret')).toBeNull();
  expect(stored.oauth?.accessToken).toBe('access-token');
  expect(registrationCalls).toBe(0);
});

it('still registers dynamically when the authorization server does not advertise CIMD', async () => {
  cimdSupported = false;
  registrationEndpoint = `${issuer}/register`;

  const authorizationUrl = await startAndExpectAuthorization(createProvider());
  expect(registrationCalls).toBe(1);
  expect(authorizationUrl.searchParams.get('client_id')).toBe('registered-client');
});

it('prefers the metadata document over an available registration endpoint', async () => {
  registrationEndpoint = `${issuer}/register`;

  const authorizationUrl = await startAndExpectAuthorization(createProvider());
  expect(registrationCalls).toBe(0);
  expect(authorizationUrl.searchParams.get('client_id')).toBe(clientMetadataUrl);
});

it('reports the incompatibility when no document can be published over HTTPS', async () => {
  await expect(start(createProvider('http://localhost:3000'))).rejects.toThrow(
    'does not support dynamic client registration',
  );
  expect(registrationCalls).toBe(0);
});
