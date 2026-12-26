import express from 'express';
import rateLimit from 'express-rate-limit';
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

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(),
  getSystemConfigDao: jest.fn(() => ({ get: jest.fn(async () => ({})) })),
}));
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

const createCallbackApp = () => {
  const app = express();
  app.use(rateLimit({ windowMs: 60_000, max: 100 }));
  app.get('/oauth/callback', (req, res) => {
    void handleOAuthCallback(req, res);
  });
  return app;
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

  const response = await request(createCallbackApp())
    .get('/oauth/callback')
    .query({ code: 'auth-code', state: 'new-state', iss: 'https://as.example.com' });

  expect(response.status).toBe(200);
  expect(oldFlow.transport.finishAuth).not.toHaveBeenCalled();
  expect(newFlow!.transport.finishAuth).toHaveBeenCalledWith('auth-code', 'https://as.example.com');
  expect(newFlow!.exchanged).toEqual([newFlow!.verifier]);
  expect(serverInfo.status).toBe('connected');
});

it('re-authorizes an expired access token without a refresh token and completes callback token exchange', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  let stored: ServerConfig = {
    type: 'streamable-http',
    url: 'https://calendarmcp.googleapis.com/mcp/v1',
    oauth: {
      clientId: 'google-client-id',
      redirectUri: 'https://hub.example.com/oauth/callback',
      accessToken: 'expired-access-token',
      accessTokenExpiresAt: NOW - 60_000,
    },
  };
  jest.mocked(getServerDao).mockReturnValue({
    findById: jest.fn(async () => ({ name: 'calendarmcp', ...structuredClone(stored) })),
    update: jest.fn(async (_name, updates) => {
      stored = structuredClone({ ...stored, ...updates });
      return { name: 'calendarmcp', ...structuredClone(stored) };
    }),
  } as unknown as ReturnType<typeof getServerDao>);

  const client = { getServerCapabilities: jest.fn().mockReturnValue({}) };
  const serverInfo = {
    name: 'calendarmcp',
    config: structuredClone(stored),
    status: 'oauth_required',
    client,
    runtimeGeneration: 1,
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

  // Reconnect builds a live transport whose provider rejects the expired token
  // without starting an authorization flow (leaving status=oauth_required and no URL).
  const exchanged: string[] = [];
  let liveTransport!: { finishAuth: jest.Mock; close: jest.Mock };
  jest.mocked(reconnectServer).mockImplementation(async () => {
    const liveProvider = new MCPHubOAuthProvider('calendarmcp', structuredClone(stored));
    await expect(liveProvider.tokens()).rejects.toThrow('OAuth access token expired; reconnect');
    liveTransport = {
      finishAuth: jest.fn(async () => {
        const verifier = await liveProvider.codeVerifier();
        exchanged.push(verifier);
        await liveProvider.saveTokens({
          access_token: 'fresh-access-token',
          refresh_token: 'fresh-refresh-token',
          token_type: 'Bearer',
          expires_in: 3600,
        });
      }),
      close: jest.fn().mockResolvedValue(undefined),
    };
    serverInfo.transport = liveTransport as unknown as ServerInfo['transport'];
    serverInfo.status = 'oauth_required';
    serverInfo.oauth = undefined;
  });

  // Explicit re-authorization runs on the detached provider created by
  // startExplicitSharedReauthorization, persisting state + PKCE verifier.
  const startSpy = jest
    .spyOn(MCPHubOAuthProvider.prototype, 'startMcpAuthorization')
    .mockImplementation(async function (this: MCPHubOAuthProvider) {
      await expect(this.tokens()).resolves.toBeUndefined();
      await this.saveCodeVerifier('detached-pkce-verifier');
      await this.redirectToAuthorization(
        new URL('https://accounts.google.com/o/oauth2/v2/auth?state=reauth-state'),
      );
    });

  let clock = NOW;
  now.mockImplementation(() => (clock += 1000));

  const result = await getOrStartSharedOAuthAuthorization('calendarmcp');

  expect(reconnectServer).toHaveBeenCalledWith('calendarmcp');
  expect(startSpy).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    status: 'authorization_required',
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=reauth-state',
    clientIdConfigured: true,
  });

  const response = await request(createCallbackApp()).get('/oauth/callback').query({
    code: 'google-auth-code',
    state: 'reauth-state',
    iss: 'https://accounts.google.com',
  });

  expect(response.status).toBe(200);
  expect(liveTransport.finishAuth).toHaveBeenCalledWith(
    'google-auth-code',
    'https://accounts.google.com',
  );
  expect(exchanged).toEqual(['detached-pkce-verifier']);
  expect(stored.oauth?.accessToken).toBe('fresh-access-token');
  expect(stored.oauth?.refreshToken).toBe('fresh-refresh-token');
  expect(serverInfo.status).toBe('connected');
});
