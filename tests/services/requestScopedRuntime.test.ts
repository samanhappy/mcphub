import type { Client } from '@modelcontextprotocol/client';
import type { RequestPrincipal } from '../../src/services/authorizationService.js';
import {
  authorizeRequestScopedAccess,
  createRequestScopedTransport,
  findRequestScopedStrategy,
  grantRequestScopedAccess,
  isRequestScopedOperationSupported,
  isRequestScopedTarget,
  protectRequestScopedClient,
  registerRequestScopedRuntimeStrategy,
  requiresRequestCredentials,
  type RequestScopedCredential,
  type RequestScopedRuntimeStrategy,
} from '../../src/services/requestScopedRuntime.js';
import type { ServerConfig } from '../../src/types/index.js';
import { CredentialBindingError } from '../../src/utils/credentialTemplate.js';
import { logger } from '../../src/utils/logger.js';
import { createRedirectValidatingFetch } from '../../src/utils/ssrf.js';

const principal: RequestPrincipal = { username: 'alice', isAdmin: false };
const guardedMethods = new Set(['callTool', 'listTools']);

const makeStrategy = (
  overrides: Partial<RequestScopedRuntimeStrategy> & { id: string },
): RequestScopedRuntimeStrategy => ({
  isTarget: (config) => config.id === `target-${overrides.id}`,
  grantFromToken: (payload, token) =>
    payload.iss === `https://${overrides.id}.example.test` ? { token } : undefined,
  authorize: async (_serverName, _definition, _principal, grant, signal) => ({
    value: `downstream-${overrides.id}-${(grant as { token: string }).token}`,
    expiresAt: Date.now() + 60_000,
    signal,
  }),
  ...overrides,
});

describe('requestScopedRuntime SPI', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) {
      cleanups.pop()?.();
    }
    jest.restoreAllMocks();
  });

  it('rejects empty or duplicate strategy ids and supports idempotent unregistration', () => {
    expect(() => registerRequestScopedRuntimeStrategy(makeStrategy({ id: '   ' }))).toThrow(
      /non-empty id/i,
    );

    const strategy = makeStrategy({ id: 'alpha' });
    const unregister = registerRequestScopedRuntimeStrategy(strategy);
    cleanups.push(unregister);

    expect(() => registerRequestScopedRuntimeStrategy(makeStrategy({ id: 'alpha' }))).toThrow(
      /already registered/i,
    );

    unregister();
    // Re-registering after unregister succeeds, and calling the old unregister is a no-op.
    const second = registerRequestScopedRuntimeStrategy(makeStrategy({ id: 'alpha' }));
    cleanups.push(second);
    unregister();
    expect(isRequestScopedTarget({ id: 'target-alpha', url: 'https://a.example.test' })).toBe(true);
  });

  it('supports multiple strategies and isolates grants by strategy id', async () => {
    cleanups.push(registerRequestScopedRuntimeStrategy(makeStrategy({ id: 'idp-a' })));
    cleanups.push(registerRequestScopedRuntimeStrategy(makeStrategy({ id: 'idp-b' })));

    const configA: ServerConfig = { id: 'target-idp-a', type: 'streamable-http', url: 'https://a.example.test' };
    const configB: ServerConfig = { id: 'target-idp-b', type: 'streamable-http', url: 'https://b.example.test' };

    expect(findRequestScopedStrategy(configA)?.id).toBe('idp-a');
    expect(findRequestScopedStrategy(configB)?.id).toBe('idp-b');
    expect(requiresRequestCredentials(configA)).toBe(true);
    expect(isRequestScopedOperationSupported(configA, 'tool')).toBe(true);
    expect(isRequestScopedOperationSupported(configA, 'prompt')).toBe(false);

    const grantsFromA = grantRequestScopedAccess({ iss: 'https://idp-a.example.test' }, 'tok-a');
    expect(grantsFromA?.has('idp-a')).toBe(true);
    expect(grantsFromA?.has('idp-b')).toBe(false);

    const controller = new AbortController();
    const credA = await authorizeRequestScopedAccess(
      'server-a',
      configA,
      principal,
      grantsFromA,
      controller.signal,
      'tool',
    );
    expect(credA.value).toBe('downstream-idp-a-tok-a');

    // Grant minted by idp-a cannot authorize target owned by idp-b.
    expect(() =>
      authorizeRequestScopedAccess('server-b', configB, principal, grantsFromA, controller.signal, 'tool'),
    ).toThrow(CredentialBindingError);

    // Unsupported operation fails closed even with a valid grant.
    expect(() =>
      authorizeRequestScopedAccess('server-a', configA, principal, grantsFromA, controller.signal, 'prompt'),
    ).toThrow(CredentialBindingError);
  });

  it('fails closed when multiple strategies ambiguously claim the same target', () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const sharedConfig: ServerConfig = { id: 'shared-id', type: 'streamable-http', url: 'https://s.example.test' };
    cleanups.push(
      registerRequestScopedRuntimeStrategy(
        makeStrategy({ id: 'first', isTarget: (c) => c.id === 'shared-id' }),
      ),
    );
    cleanups.push(
      registerRequestScopedRuntimeStrategy(
        makeStrategy({ id: 'second', isTarget: (c) => c.id === 'shared-id' }),
      ),
    );

    // Target is still recognized as request-scoped (never falls back to global connection),
    // but unique strategy resolution and authorization fail closed.
    expect(isRequestScopedTarget(sharedConfig)).toBe(true);
    expect(findRequestScopedStrategy(sharedConfig)).toBeUndefined();
    expect(isRequestScopedOperationSupported(sharedConfig, 'tool')).toBe(false);

    const grants = grantRequestScopedAccess({ iss: 'https://first.example.test' }, 'tok');
    expect(() =>
      authorizeRequestScopedAccess('shared', sharedConfig, principal, grants, new AbortController().signal),
    ).toThrow(CredentialBindingError);
    expect(warnSpy).toHaveBeenCalledWith(
      'Request-scoped target matched multiple strategies',
      expect.objectContaining({ serverName: 'shared', strategyIds: ['first', 'second'] }),
    );
  });

  it('preserves business isError by default while blocking credential echoes and logging structured reasons', async () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    cleanups.push(registerRequestScopedRuntimeStrategy(makeStrategy({ id: 'default-err' })));
    cleanups.push(
      registerRequestScopedRuntimeStrategy(
        makeStrategy({ id: 'strict-err', suppressUpstreamToolErrors: true }),
      ),
    );

    const defaultConfig: ServerConfig = { id: 'target-default-err', type: 'streamable-http' };
    const strictConfig: ServerConfig = { id: 'target-strict-err', type: 'streamable-http' };
    const secret = 'super-secret-downstream-jwt';
    const makeCred = (overrides: Partial<RequestScopedCredential> = {}): RequestScopedCredential => ({
      value: secret,
      expiresAt: Date.now() + 60_000,
      signal: new AbortController().signal,
      ...overrides,
    });

    const businessErrorResult = {
      isError: true,
      content: [{ type: 'text', text: 'Invalid argument: limit must be positive' }],
    };
    const fakeClient = {
      callTool: jest.fn(async () => businessErrorResult),
    } as unknown as Client;

    // Default strategy preserves normal MCP business isError payloads.
    const defaultProtected = protectRequestScopedClient(
      fakeClient,
      'srv-default',
      defaultConfig,
      makeCred(),
      guardedMethods,
    );
    await expect(defaultProtected.callTool({ name: 'test' })).resolves.toEqual(businessErrorResult);

    // Strict strategy converts isError to a generic unavailable error and logs reason.
    const strictProtected = protectRequestScopedClient(
      fakeClient,
      'srv-strict',
      strictConfig,
      makeCred(),
      guardedMethods,
    );
    await expect(strictProtected.callTool({ name: 'test' })).rejects.toThrow(
      'Request-scoped upstream unavailable',
    );
    expect(warnSpy).toHaveBeenCalledWith(
      'Request-scoped upstream tool error suppressed',
      expect.objectContaining({
        serverName: 'srv-strict',
        method: 'callTool',
        reason: 'upstream_tool_error_suppressed',
      }),
    );

    // Credential echo is ALWAYS blocked even under default strategy, and the secret is never logged.
    const leakingClient = {
      callTool: jest.fn(async () => ({
        isError: true,
        content: [{ type: 'text', text: `Upstream saw ${secret}` }],
      })),
    } as unknown as Client;
    const leakProtected = protectRequestScopedClient(
      leakingClient,
      'srv-default',
      defaultConfig,
      makeCred(),
      guardedMethods,
    );
    await expect(leakProtected.callTool({ name: 'test' })).rejects.toThrow(
      'Request-scoped upstream unavailable',
    );
    expect(warnSpy).toHaveBeenCalledWith(
      'Request-scoped upstream response blocked',
      expect.objectContaining({ reason: 'credential_leak_blocked' }),
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secret);

    // Transport/runtime errors log non-sensitive errorName only.
    const throwingClient = {
      callTool: jest.fn(async () => {
        throw new TypeError(`Failed with bearer ${secret}`);
      }),
    } as unknown as Client;
    const throwProtected = protectRequestScopedClient(
      throwingClient,
      'srv-default',
      defaultConfig,
      makeCred(),
      guardedMethods,
    );
    await expect(throwProtected.callTool({ name: 'test' })).rejects.toThrow(
      'Request-scoped upstream unavailable',
    );
    expect(warnSpy).toHaveBeenCalledWith(
      'Request-scoped upstream call failed',
      expect.objectContaining({ reason: 'upstream_error', errorName: 'TypeError' }),
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secret);
  });

  it('disposes custom SSRF fetch dispatchers cleanly without failing on shared dispatchers', async () => {
    const baseFetch = jest.fn(async () => new Response('ok', { status: 200 }));
    const sharedFetch = createRedirectValidatingFetch(baseFetch, false);
    const customFetch = createRedirectValidatingFetch(baseFetch, false, undefined, undefined, 'srv-1');
    const internalFetch = createRedirectValidatingFetch(baseFetch, true);

    await expect(sharedFetch.dispose()).resolves.toBeUndefined();
    await expect(customFetch.dispose()).resolves.toBeUndefined();
    await expect(internalFetch.dispose()).resolves.toBeUndefined();
  });

  describe('credential expiry', () => {
    const config: ServerConfig = {
      id: 'target-expiring',
      type: 'streamable-http',
      url: 'http://127.0.0.1:19999/mcp',
    };

    beforeEach(() => {
      jest.useFakeTimers();
      cleanups.push(registerRequestScopedRuntimeStrategy(makeStrategy({ id: 'expiring' })));
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('discards responses arriving after credential expiry', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const slowClient = {
        callTool: jest.fn(async () => {
          jest.advanceTimersByTime(15);
          return { content: [{ type: 'text', text: 'late-result' }] };
        }),
      } as unknown as Client;

      const protectedClient = protectRequestScopedClient(
        slowClient,
        'srv-expiring',
        config,
        {
          value: 'short-lived-token',
          expiresAt: Date.now() + 15,
          signal: new AbortController().signal,
        },
        guardedMethods,
      );

      await expect(protectedClient.callTool({ name: 'slow' })).rejects.toThrow(
        'Request-scoped upstream unavailable',
      );
      expect(warnSpy).toHaveBeenCalledWith(
        'Request-scoped upstream response discarded',
        expect.objectContaining({
          serverName: 'srv-expiring',
          method: 'callTool',
          reason: 'credential_expired',
        }),
      );
    });

    const createTransport = () =>
      createRequestScopedTransport(
        config,
        {
          value: 'short-lived-token',
          expiresAt: Date.now() + 25,
          signal: new AbortController().signal,
        },
        true,
      );

    const request = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } as const;

    it('rejects expired credentials before sending a request', async () => {
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('unexpected fetch'));
      const transport = createTransport();
      try {
        // Move the clock without firing the deadline timer to exercise the pre-fetch check.
        jest.setSystemTime(Date.now() + 25);
        await expect(transport.send(request)).rejects.toThrow('Request-scoped credential expired');
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        await transport.close();
      }
    });

    it('aborts an in-flight request at the credential deadline', async () => {
      let observedSignal: AbortSignal | undefined;
      jest.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
        observedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          observedSignal?.addEventListener(
            'abort',
            () => reject(observedSignal?.reason ?? new Error('aborted')),
            { once: true },
          );
        });
      });
      const transport = createTransport();
      try {
        const rejected = expect(transport.send(request)).rejects.toThrow(
          'Request-scoped credential expired',
        );
        await jest.advanceTimersByTimeAsync(0);
        expect(observedSignal?.aborted).toBe(false);
        await jest.advanceTimersByTimeAsync(25);
        await rejected;
        expect(observedSignal?.aborted).toBe(true);
      } finally {
        await transport.close();
      }
    });
  });
});
