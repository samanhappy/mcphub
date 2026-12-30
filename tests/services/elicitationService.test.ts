import type { Client } from '../../src/clients/mcpSdkClient.js';
import type { Server, ServerContext } from '@modelcontextprotocol/server';
import { LegacyMcpClient } from '../../src/clients/legacyMcpClient.js';
import {
  enableToolCallElicitation,
  installElicitationRelay,
  isElicitationClientClosed,
  withElicitation,
} from '../../src/services/elicitationService.js';

const setup = () => {
  const setRequestHandler = jest.fn();
  const client = {
    setRequestHandler,
    setNotificationHandler: jest.fn(),
  } as unknown as Client;
  const downstream = {
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    notification: jest.fn(),
  } as unknown as Server;
  installElicitationRelay(client, downstream);
  return { client, handler: setRequestHandler.mock.calls[0][1] };
};

test('refuses unsolicited elicitation without an active originating operation', async () => {
  const { handler } = setup();
  await expect(handler({ params: { mode: 'form' } }, {})).rejects.toThrow('active tool call');
});

test('invalidates the relay when a caller lacks a downstream request context', async () => {
  const { client } = setup();
  const call = jest.fn();
  await expect(withElicitation(client, undefined, {}, call)).rejects.toThrow('downstream request');
  expect(call).not.toHaveBeenCalled();
  expect(isElicitationClientClosed(client)).toBe(true);
});

test('cancelling an unsent queued call preserves the connection for later calls', async () => {
  const { client } = setup();
  const context = (signal: AbortSignal): Pick<ServerContext['mcpReq'], 'send' | 'signal'> => ({
    signal,
    send: jest.fn(),
  });
  let release!: () => void;
  const first = withElicitation(
    client,
    context(new AbortController().signal),
    {},
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  await Promise.resolve();
  const abort = new AbortController();
  const secondCall = jest.fn();
  const second = withElicitation(client, context(abort.signal), {}, secondCall);
  const rejection = expect(second).rejects.toThrow();
  const thirdCall = jest.fn(async () => 'ok');
  const third = withElicitation(client, context(new AbortController().signal), {}, thirdCall);
  // Attach before releasing the queue so an unexpected rejection is handled.
  const outcome = expect(third).resolves.toBe('ok');
  abort.abort();
  release();
  await first;
  await rejection;
  await outcome;
  expect(secondCall).not.toHaveBeenCalled();
  expect(thirdCall).toHaveBeenCalledTimes(1);
  expect(isElicitationClientClosed(client)).toBe(false);
});

describe('per tool call forwarding', () => {
  const question = {
    jsonrpc: '2.0' as const,
    id: 1,
    method: 'elicitation/create',
    params: { mode: 'form', message: 'ok?', requestedSchema: { type: 'object', properties: {} } },
  };
  const downstream = (elicitation?: object) =>
    ({ getClientCapabilities: () => ({ elicitation }) }) as unknown as Server;
  const perCall = (era: 'modern' | 'legacy', legacyHttp?: boolean) => {
    const client = new LegacyMcpClient({ name: 'test', version: '1' });
    enableToolCallElicitation(client, { legacyHttp });
    jest.spyOn(client, 'getProtocolEra').mockReturnValue(era);
    const handler = (client as any)._requestHandlers.get('elicitation/create');
    const askWith = (params: object) =>
      handler({ ...question, params }, { mcpReq: { signal: new AbortController().signal } });
    const ask = () => askWith(question.params);
    return { client, ask, askWith };
  };
  const context = () => ({
    signal: new AbortController().signal,
    send: jest.fn(async () => ({ action: 'accept', content: {} })),
  });

  test('refuses a question that arrives outside any tool call while another call is pending', async () => {
    const { client, ask } = perCall('modern');
    const caller = context();
    let finish!: () => void;
    const pending = withElicitation(
      client,
      caller as any,
      {},
      () => new Promise<void>((resolve) => (finish = resolve)),
      downstream({ form: {} }),
    );
    await expect(ask()).rejects.toMatchObject({ code: -32601 });
    finish();
    await pending;
    expect(caller.send).not.toHaveBeenCalled();
  });

  test('never forwards from a legacy connection that did not opt in', async () => {
    const legacy = perCall('legacy');
    for (const { client } of [legacy, perCall('modern')]) {
      const caller = context();
      const call = withElicitation(client, caller as any, {}, legacy.ask, downstream({ form: {} }));
      await expect(call).rejects.toMatchObject({ code: -32601 });
      expect(caller.send).not.toHaveBeenCalled();
    }
  });

  test('forwards a question raised inside a call on a legacy opt-in connection', async () => {
    const { client, ask } = perCall('legacy', true);
    const caller = context();
    await expect(
      withElicitation(client, caller as any, {}, ask, downstream({ form: {} })),
    ).resolves.toMatchObject({ action: 'accept' });
    expect(caller.send).toHaveBeenCalledWith(
      { method: 'elicitation/create', params: question.params },
      expect.anything(),
    );
  });

  test('declines on a legacy connection when the calling session cannot answer', async () => {
    const { client, ask } = perCall('legacy', true);
    const caller = context();
    await expect(withElicitation(client, caller as any, {}, ask, downstream())).resolves.toEqual({
      action: 'decline',
    });
    expect(caller.send).not.toHaveBeenCalled();
  });

  test.each([
    ['the caller has no request context', undefined, downstream({ form: {} })],
    ['the caller has no live session', context(), undefined],
    ['the session does not support elicitation', context(), downstream()],
    ['the session supports URL mode only', context(), downstream({ url: {} })],
  ])('keeps the call as it was when %s', async (_label, caller, server) => {
    const { client } = perCall('modern');
    const options = { timeout: 5 };
    await withElicitation(
      client,
      caller as any,
      options,
      async (received) => {
        expect(received).toBe(options);
        expect(client.canElicit!()).toBe(false);
      },
      server,
    );
    expect.assertions(2);
  });

  test.each([{ form: {} }, { form: {}, url: {} }])(
    'refuses a URL question that was never advertised when the session declares %j',
    async (elicitation) => {
      const { client, askWith } = perCall('modern');
      const caller = context();
      const call = withElicitation(
        client,
        caller as any,
        {},
        () =>
          askWith({ mode: 'url', message: 'ok?', url: 'https://example.com', elicitationId: '1' }),
        downstream(elicitation),
      );
      await expect(call).rejects.toMatchObject({
        code: -32602,
        message: expect.stringContaining('URL-mode'),
      });
      expect(caller.send).not.toHaveBeenCalled();
    },
  );

  test('treats a question without a mode as a form', async () => {
    const { client, askWith } = perCall('modern');
    const caller = context();
    const { mode: _mode, ...params } = question.params;
    const call = withElicitation(
      client,
      caller as any,
      {},
      () => askWith(params),
      downstream({ form: {} }),
    );
    await expect(call).resolves.toMatchObject({ action: 'accept' });
    expect(caller.send).toHaveBeenCalledTimes(1);
  });

  test('does not pass on the error code a session answers with', async () => {
    const { client, ask } = perCall('modern');
    const message = 'Error POSTing to endpoint (HTTP 404)';
    const caller = {
      ...context(),
      send: jest.fn(async () => {
        throw Object.assign(new Error(message), { code: 404 });
      }),
    };
    const call = withElicitation(client, caller as any, {}, ask, downstream({ form: {} }));
    await expect(call).rejects.toMatchObject({ code: -32603, message });
  });

  test('combines the caller and connection cancellation signals', async () => {
    const { client } = perCall('modern');
    for (const source of ['caller', 'connection'] as const) {
      const aborts = { caller: new AbortController(), connection: new AbortController() };
      await withElicitation(
        client,
        { ...context(), signal: aborts.caller.signal } as any,
        { signal: aborts.connection.signal },
        async ({ signal }) => {
          expect(signal!.aborted).toBe(false);
          aborts[source].abort();
          expect(signal!.aborted).toBe(true);
        },
        downstream({ form: {} }),
      );
    }
  });
});

describe('legacy initialize capability', () => {
  const initialize = {
    jsonrpc: '2.0' as const,
    id: 1,
    method: 'initialize',
    params: { capabilities: { elicitation: { form: {} } } },
  };

  const advertised = async (legacyHttp?: boolean) => {
    const client = new LegacyMcpClient({ name: 'test', version: '1' });
    enableToolCallElicitation(client, { legacyHttp });
    const messages: any[] = [];
    const transport = { send: async (message: unknown) => void messages.push(message) } as any;
    (client as any).filterElicitationCapability(transport);
    await transport.send(initialize, {});
    return messages[0].params.capabilities;
  };

  test('advertises form for an opted in connection', async () => {
    expect(await advertised(true)).toEqual({ elicitation: { form: {} } });
  });

  test('stays silent without the opt in', async () => {
    expect(await advertised()).toEqual({});
  });
});
