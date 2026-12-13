import express from 'express';
import request from 'supertest';
import { MCPHubOAuthProvider } from '../../src/services/mcpOAuthProvider.js';
import { getServerDao } from '../../src/dao/index.js';
import {
  connectClientWithDiagnostics,
  createTransportFromConfig,
  getServerByName,
  getServerByOAuthState,
  getServerByPendingOAuthState,
  reconnectServer,
} from '../../src/services/mcpService.js';
import {
  handleOAuthCallback,
  resetOAuthStateTrackingForTests,
} from '../../src/controllers/oauthCallbackController.js';
import { getOrStartSharedOAuthAuthorization } from '../../src/services/sharedOAuthFlowService.js';
import { OAUTH_STATE_TTL_MS } from '../../src/utils/oauthStateTtl.js';
import type { ServerConfig, ServerInfo } from '../../src/types/index.js';

jest.mock('../../src/dao/index.js', () => ({ getServerDao: jest.fn() }));
jest.mock('../../src/services/mcpService.js', () => ({
  getServerByName: jest.fn(),
  getServerByOAuthState: jest.fn(),
  getServerByPendingOAuthState: jest.fn(),
  connectClientWithDiagnostics: jest.fn(),
  createTransportFromConfig: jest.fn(),
  updateServerToolsCache: jest.fn(),
  reconnectServer: jest.fn(),
}));
jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  getRegisteredClient: jest.fn(),
  removeRegisteredClient: jest.fn(),
}));

const NOW = 1_800_000_000_000;
const LINK_AGE_MS = 5.5 * 60 * 60 * 1000; // the age reported in #1682

/**
 * Stand-in for the transport's half of a shared OAuth flow: a provider that
 * starts an authorization (state + PKCE verifier), and a transport whose
 * finishAuth asks that same provider for the verifier, as the SDK transport does.
 */
const startFlow = async (stored: () => ServerConfig, state: string) => {
  const provider = new MCPHubOAuthProvider('upstream', structuredClone(stored()));
  const verifier = `verifier-for-${state}`;
  await provider.saveCodeVerifier(verifier);
  const url = new URL(`https://as.example.com/authorize?state=${state}`);
  await expect(provider.redirectToAuthorization(url)).rejects.toThrow(
    'OAuth authorization required',
  );
  const exchanged: string[] = [];
  const transport = {
    finishAuth: jest.fn(async () => {
      exchanged.push(await provider.codeVerifier());
    }),
    close: jest.fn().mockResolvedValue(undefined),
  };
  return { provider, transport, verifier, exchanged };
};

beforeEach(() => {
  resetOAuthStateTrackingForTests();
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('replaces an expired stored link with one whose callback exchanges the code (#1682)', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(NOW - LINK_AGE_MS);
  let stored: ServerConfig = {
    url: 'https://upstream.example.com/mcp',
    oauth: { clientId: 'client-id', redirectUri: 'https://hub.example.com/oauth/callback' },
  };
  jest.mocked(getServerDao).mockReturnValue({
    findById: jest.fn(async () => ({ name: 'upstream', ...structuredClone(stored) })),
    update: jest.fn(async (_name, updates) => {
      stored = structuredClone({ ...stored, ...updates });
      return { name: 'upstream', ...structuredClone(stored) };
    }),
  } as unknown as ReturnType<typeof getServerDao>);

  const client = { getServerCapabilities: jest.fn().mockReturnValue({}) };
  const serverInfo = {
    name: 'upstream',
    config: structuredClone(stored),
    status: 'connecting',
    client,
    tools: [],
    prompts: [],
    resources: [],
  } as unknown as ServerInfo;
  const registry = [serverInfo];
  jest
    .mocked(getServerByName)
    .mockImplementation((name) => registry.find((server) => server.name === name));
  jest
    .mocked(getServerByOAuthState)
    .mockImplementation((state) => registry.find((server) => server.oauth?.state === state));
  jest
    .mocked(getServerByPendingOAuthState)
    .mockImplementation((state) =>
      registry.find((server) => server.config?.oauth?.pendingAuthorization?.state === state),
    );
  const refreshedTransport = { close: jest.fn().mockResolvedValue(undefined) };
  jest
    .mocked(createTransportFromConfig)
    .mockResolvedValue(
      refreshedTransport as unknown as Awaited<ReturnType<typeof createTransportFromConfig>>,
    );
  jest.mocked(connectClientWithDiagnostics).mockResolvedValue(undefined);

  // The server connected hours ago and published a link nobody used.
  const oldFlow = await startFlow(() => stored, 'old-state');
  serverInfo.transport = oldFlow.transport as unknown as ServerInfo['transport'];
  expect(serverInfo.oauth?.state).toBe('old-state');

  // Advance the clock on every read so a regression (no fresh URL published)
  // makes waitForFreshAuthorizationUrl reach its deadline instead of hanging.
  let clock = NOW;
  now.mockImplementation(() => (clock += 1000));

  // A targeted reconnect rebuilds the transport and its provider together.
  let newFlow: Awaited<ReturnType<typeof startFlow>> | undefined;
  jest.mocked(reconnectServer).mockImplementation(async () => {
    newFlow = await startFlow(() => stored, 'new-state');
    serverInfo.transport = newFlow.transport as unknown as ServerInfo['transport'];
  });

  const result = await getOrStartSharedOAuthAuthorization('upstream');

  expect(reconnectServer).toHaveBeenCalledWith('upstream');
  expect(result).toMatchObject({
    status: 'authorization_required',
    authorizationUrl: 'https://as.example.com/authorize?state=new-state',
    clientIdConfigured: true,
  });
  // Nearly the full TTL is left on the fresh link (the clock ticks 1s per read).
  const { expiresAt } = result as { expiresAt: number };
  expect(expiresAt).toBeGreaterThan(clock + OAUTH_STATE_TTL_MS - 60_000);
  expect(expiresAt).toBeLessThanOrEqual(clock + OAUTH_STATE_TTL_MS);

  // Refreshing the stored flow without replacing the transport would leave the
  // old provider in charge of the exchange, and it refuses the superseded state.
  await expect(oldFlow.provider.codeVerifier()).rejects.toThrow(/superseded/);

  const app = express();
  app.get('/oauth/callback', (req, res) => {
    void handleOAuthCallback(req, res);
  });
  const response = await request(app)
    .get('/oauth/callback')
    .query({ code: 'auth-code', state: 'new-state', iss: 'https://as.example.com' });

  expect(response.status).toBe(200);
  expect(oldFlow.transport.finishAuth).not.toHaveBeenCalled();
  expect(newFlow!.transport.finishAuth).toHaveBeenCalledWith('auth-code', 'https://as.example.com');
  expect(newFlow!.exchanged).toEqual([newFlow!.verifier]);
  expect(serverInfo.status).toBe('connected');
});
