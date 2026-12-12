const mockDynamicClientRegistration = jest.fn();
const mockFindById = jest.fn();
const mockUpdate = jest.fn();

jest.mock('openid-client', () => ({
  customFetch: Symbol('customFetch'),
  dynamicClientRegistration: mockDynamicClientRegistration,
  None: jest.fn(),
}));

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: () => ({ findById: mockFindById, update: mockUpdate }),
  getSystemConfigDao: () => ({
    get: async () => ({ install: { baseUrl: 'http://internal.example.com' } }),
  }),
  getUserDao: () => ({ findByUsername: async () => undefined }),
}));

import {
  getRegisteredClient,
  registerClient,
  removeRegisteredClient,
} from '../../src/services/oauthClientRegistration.js';
import { logger } from '../../src/utils/logger.js';
import { ServerConfig } from '../../src/types/index.js';

describe('OAuth registration persistence', () => {
  const serverName = 'registration-persistence';
  const makeConfig = (): ServerConfig => ({
    url: 'https://mcp.example.com/mcp',
    oauth: { dynamicRegistration: { enabled: true, issuer: 'https://issuer.example.com' } },
  });

  beforeEach(() => {
    jest.resetAllMocks();
    removeRegisteredClient(serverName);
    mockFindById.mockImplementation(async () => ({ name: serverName, ...makeConfig() }));
    mockUpdate.mockImplementation(async (_name, updates) => ({ name: serverName, ...updates }));
    mockDynamicClientRegistration.mockImplementation(async () => ({
      clientMetadata: () => ({
        client_id: `client-${mockDynamicClientRegistration.mock.calls.length}`,
        client_secret: 'secret',
      }),
      serverMetadata: () => ({ token_endpoint: 'https://issuer.example.com/token' }),
    }));
  });

  afterEach(() => {
    removeRegisteredClient(serverName);
    jest.restoreAllMocks();
  });

  it.each([0, Math.floor(Date.now() / 1000) + 3600, undefined])(
    'persists client metadata and honors secret expiry %s',
    async (expiresAt) => {
      mockDynamicClientRegistration.mockResolvedValueOnce({
        clientMetadata: () => ({
          client_id: 'metadata-client',
          client_secret: 'metadata-secret',
          client_secret_expires_at: expiresAt,
        }),
        serverMetadata: () => ({}),
      });
      const config = makeConfig();
      const registered = await registerClient(serverName, config);
      expect(registered.clientId).toBe('metadata-client');
      expect(registered.clientSecret).toBe('metadata-secret');
      expect(registered.expiresAt).toBe(expiresAt ? expiresAt * 1000 : undefined);
      expect(config.oauth).toEqual(
        expect.objectContaining({
          clientId: 'metadata-client',
          clientSecret: 'metadata-secret',
        }),
      );
      expect(getRegisteredClient(serverName)).toBe(registered);
      expect(await registerClient(serverName, config)).toBe(registered);
    },
  );

  it('supports public clients without a secret', async () => {
    mockDynamicClientRegistration.mockResolvedValueOnce({
      clientMetadata: () => ({ client_id: 'public-client' }),
      serverMetadata: () => ({}),
    });
    const config = makeConfig();
    const registered = await registerClient(serverName, config);
    expect(registered.clientId).toBe('public-client');
    expect(registered.clientSecret).toBeUndefined();
    expect(config.oauth?.clientId).toBe('public-client');
  });

  it('rejects missing client IDs before persistence and allows retry', async () => {
    mockDynamicClientRegistration.mockResolvedValueOnce({
      clientMetadata: () => ({}),
      serverMetadata: () => ({}),
    });
    const config = makeConfig();
    await expect(registerClient(serverName, config)).rejects.toThrow('returned no client_id');
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(getRegisteredClient(serverName)).toBeUndefined();
    expect(config.oauth?.clientId).toBeUndefined();
    expect((await registerClient(serverName, config)).clientId).toBe('client-2');
  });

  it.each([false, true])(
    'registers explicit HTTPS callbacks with metadata=%s',
    async (withMetadata) => {
      const config = makeConfig();
      config.oauth!.redirectUri = 'https://public.example.com/oauth/callback?server=test';
      if (withMetadata) {
        config.oauth!.dynamicRegistration!.metadata = {
          redirect_uris: ['https://backup.example.com/oauth/callback'],
        };
      }
      const expectedUris = [
        'https://public.example.com/oauth/callback',
        ...(withMetadata ? ['https://backup.example.com/oauth/callback'] : []),
      ];
      mockDynamicClientRegistration.mockImplementationOnce(async (_issuer, metadata) => {
        expect(metadata.redirect_uris).toEqual(expectedUris);
        return {
          clientMetadata: () => ({ client_id: 'https-client' }),
          serverMetadata: () => ({}),
        };
      });

      const registered = await registerClient(serverName, config);

      expect(registered.clientId).toBe('https-client');
      expect(mockUpdate).toHaveBeenCalledWith(
        serverName,
        { oauth: expect.objectContaining({ clientId: 'https-client' }) },
        { runtimeOAuth: true },
      );
    },
  );

  it('registers a callback with other query values exactly as written', async () => {
    const config = makeConfig();
    config.oauth!.redirectUri =
      'https://public.example.com/oauth/callback?next=/home&scope=a:b&server=test';
    let advertised: string[] | undefined;
    mockDynamicClientRegistration.mockImplementationOnce(async (_issuer, metadata) => {
      advertised = metadata.redirect_uris;
      return {
        clientMetadata: () => ({ client_id: 'query-client' }),
        serverMetadata: () => ({}),
      };
    });

    const registered = await registerClient(serverName, config);

    expect(registered.clientId).toBe('query-client');
    expect(advertised).toEqual(['https://public.example.com/oauth/callback?next=/home&scope=a:b']);
  });

  it.each(['missing record', 'write rejection', 'empty update result'])(
    'leaves registration retryable after %s',
    async (failure) => {
      if (failure === 'missing record') mockFindById.mockResolvedValueOnce(undefined);
      if (failure === 'write rejection')
        mockUpdate.mockRejectedValueOnce(new Error('write failed'));
      if (failure === 'empty update result') mockUpdate.mockResolvedValueOnce(null);
      const log = jest.spyOn(logger, 'log');
      const config = makeConfig();

      await expect(registerClient(serverName, config)).rejects.toThrow();
      expect(getRegisteredClient(serverName)).toBeUndefined();
      expect(config.oauth?.clientId).toBeUndefined();
      expect(log).not.toHaveBeenCalledWith(
        `Persisted OAuth client credentials for server: ${serverName}`,
      );

      const registered = await registerClient(serverName, config);
      expect(registered.clientId).toBe('client-2');
      expect(mockUpdate).toHaveBeenLastCalledWith(
        serverName,
        { oauth: expect.objectContaining({ clientId: 'client-2', clientSecret: 'secret' }) },
        { runtimeOAuth: true },
      );
      expect(config.oauth?.clientId).toBe('client-2');
      expect(getRegisteredClient(serverName)).toBe(registered);
      expect(await registerClient(serverName, config)).toBe(registered);
      expect(mockDynamicClientRegistration).toHaveBeenCalledTimes(2);
    },
  );

  it.each([false, true])(
    'shares pending registration and clears it after failure=%s',
    async (fail) => {
      let finishWrite!: () => void;
      let writeStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        writeStarted = resolve;
      });
      const writeError = new Error('write failed');
      mockUpdate.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishWrite = () => (fail ? reject(writeError) : resolve({ name: serverName }));
            writeStarted();
          }),
      );

      const first = registerClient(serverName, makeConfig());
      const second = registerClient(serverName, makeConfig());
      await started;
      const third = registerClient(serverName, makeConfig());
      const resultsPromise = Promise.allSettled([first, second, third]);
      const cachedDuringWrite = getRegisteredClient(serverName);
      finishWrite();
      const results = await resultsPromise;
      expect(cachedDuringWrite).toBeUndefined();
      expect(mockDynamicClientRegistration).toHaveBeenCalledTimes(1);
      expect(mockUpdate).toHaveBeenCalledTimes(1);

      if (fail) {
        expect(results).toEqual(Array(3).fill({ status: 'rejected', reason: writeError }));
        expect(getRegisteredClient(serverName)).toBeUndefined();
        const retried = await registerClient(serverName, makeConfig());
        expect(retried.clientId).toBe('client-2');
        expect(getRegisteredClient(serverName)).toBe(retried);
        expect(mockDynamicClientRegistration).toHaveBeenCalledTimes(2);
        expect(mockUpdate).toHaveBeenCalledTimes(2);
      } else {
        const registered = getRegisteredClient(serverName);
        expect(registered?.clientId).toBe('client-1');
        expect(results).toEqual(Array(3).fill({ status: 'fulfilled', value: registered }));
        removeRegisteredClient(serverName);
        expect((await registerClient(serverName, makeConfig())).clientId).toBe('client-2');
      }
    },
  );

  it('keeps the client invisible until the write completes', async () => {
    let finishWrite!: () => void;
    let writeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    mockUpdate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve({ name: serverName });
          writeStarted();
        }),
    );
    const registration = registerClient(serverName, makeConfig());
    await started;
    const cachedDuringWrite = getRegisteredClient(serverName);
    finishWrite();
    const registered = await registration;
    expect(cachedDuringWrite).toBeUndefined();
    expect(getRegisteredClient(serverName)).toBe(registered);
  });
});
