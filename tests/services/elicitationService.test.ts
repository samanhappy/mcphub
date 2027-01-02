import type { Client } from '../../src/clients/mcpSdkClient.js';
import type { Server, ServerContext } from '@modelcontextprotocol/server';
import { LegacyMcpClient } from '../../src/clients/legacyMcpClient.js';
import { StatelessForm } from '../../src/services/statelessElicitationService.js';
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
  const perCall = (era: 'modern' | 'legacy') => {
    const client = new LegacyMcpClient({ name: 'test', version: '1' });
    enableToolCallElicitation(client);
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

  test('never forwards from a legacy connection, even inside a call on another connection', async () => {
    const legacy = perCall('legacy');
    for (const { client } of [legacy, perCall('modern')]) {
      const caller = context();
      const call = withElicitation(client, caller as any, {}, legacy.ask, downstream({ form: {} }));
      await expect(call).rejects.toMatchObject({ code: -32601 });
      expect(caller.send).not.toHaveBeenCalled();
    }
  });

  test.each([
    ['the caller has no request context', undefined, downstream({ form: {} })],
    ['the caller has no live session', context(), undefined],
    ['the session does not support elicitation', context(), downstream()],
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

  test('forwards a URL question when the session declares URL mode', async () => {
    const { client, askWith } = perCall('modern');
    const caller = context();
    const call = withElicitation(
      client,
      caller as any,
      {},
      () =>
        askWith({ mode: 'url', message: 'ok?', url: 'https://example.com', elicitationId: '1' }),
      downstream({ form: {}, url: {} }),
    );
    await expect(call).resolves.toMatchObject({ action: 'accept' });
    expect(caller.send).toHaveBeenCalledWith(
      {
        method: 'elicitation/create',
        params: expect.objectContaining({ mode: 'url', elicitationId: '1' }),
      },
      expect.anything(),
    );
  });

  test.each([{ form: {} }, {}])(
    'declines a URL question the session did not declare %j for',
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
      await expect(call).resolves.toEqual({ action: 'decline' });
      expect(caller.send).not.toHaveBeenCalled();
    },
  );

  test('declines a URL question instead of failing a stateless form bridge', async () => {
    const { client, askWith } = perCall('modern');
    const form = new StatelessForm('scope', {});
    const call = withElicitation(
      client,
      context() as any,
      {},
      () =>
        askWith({ mode: 'url', message: 'ok?', url: 'https://example.com', elicitationId: '1' }),
      form,
    );
    await expect(call).resolves.toEqual({ action: 'decline' });
    expect(form.started).toBe(false);
  });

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

describe('per call capability envelope', () => {
  const KEY = 'io.modelcontextprotocol/clientCapabilities';
  const extensions = { 'io.modelcontextprotocol/apps': {} };
  const meta = (elicitation?: object) => ({
    _meta: { [KEY]: { ...(elicitation ? { elicitation } : {}), extensions } },
  });
  const initialize = {
    jsonrpc: '2.0' as const,
    id: 3,
    method: 'initialize',
    params: { capabilities: { elicitation: { form: {}, url: {} }, extensions } },
  };

  const sent = async (declared: object) => {
    const client = new LegacyMcpClient({ name: 'test', version: '1' });
    enableToolCallElicitation(client);
    jest.spyOn(client, 'getProtocolEra').mockReturnValue('modern');
    const messages: any[] = [];
    const transport = { send: async (message: unknown) => void messages.push(message) } as any;
    const filtered = (client as any).filterElicitationCapability(transport);
    await withElicitation(
      client,
      { signal: new AbortController().signal, send: jest.fn() } as any,
      {},
      async () => {
        await filtered.send(
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: meta({ form: {}, url: {} }) },
          {},
        );
        await filtered.send(
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: meta({ form: {}, url: {} }) },
          {},
        );
        await filtered.send(initialize, {});
      },
      { getClientCapabilities: () => ({ elicitation: declared }) } as any,
    );
    const [call, list, legacyInitialize] = messages;
    return {
      call: call.params._meta[KEY],
      list: list.params._meta[KEY],
      legacyInitialize: legacyInitialize.params,
    };
  };

  test('advertises only the modes the calling session declared', async () => {
    const { call, list, legacyInitialize } = await sent({ form: {}, url: {} });
    expect(call).toEqual({ elicitation: { form: {}, url: {} }, extensions });
    // Every other request keeps its other capabilities and never advertises elicitation.
    expect(list).toEqual({ extensions });
    // A legacy handshake is fixed at connect time, so it advertises nothing here.
    expect(legacyInitialize).toEqual({ capabilities: { extensions } });
  });

  test('strips URL mode from the call of a form-only session', async () => {
    const { call } = await sent({ form: {} });
    expect(call).toEqual({ elicitation: { form: {} }, extensions });
  });
});
