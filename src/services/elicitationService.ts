import { StatelessForm } from './statelessElicitationService.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { LegacyMcpClient } from '../clients/legacyMcpClient.js';
import { ProtocolError, ProtocolErrorCode, type Client } from '../clients/mcpSdkClient.js';
import type {
  ClientCapabilities,
  ElicitRequest,
  RequestOptions,
  Server,
  ServerContext,
} from '@modelcontextprotocol/server';

export type ElicitationTarget = Server | StatelessForm;
type ElicitationCapabilities = NonNullable<ClientCapabilities['elicitation']>;
type CallContext = Pick<ServerContext['mcpReq'], 'send' | 'signal'> | StatelessForm;
type ActiveCall = {
  context: CallContext;
  options: RequestOptions;
  // What this call may forward. A legacy connection fixes its capability at `initialize`, so this
  // records the calling session's own declaration for the handler to answer with.
  form: boolean;
};

const forward = (
  active: ActiveCall,
  params: ElicitRequest['params'],
  ...signals: AbortSignal[]
) => {
  const { context, options } = active;
  const signal = AbortSignal.any([context.signal, ...signals]);
  if (context instanceof StatelessForm) {
    if (params.mode === 'url') throw new Error('Only form elicitation is supported');
    return context.ask(params, signal);
  }
  return context.send({ method: 'elicitation/create', params }, { ...options, signal });
};

const relays = new WeakMap<Client, ElicitationRelay>();

export const getElicitationCapabilities = (
  server?: ElicitationTarget,
): ElicitationCapabilities | undefined => {
  if (server instanceof StatelessForm) return { form: {} };
  const capability = server?.getClientCapabilities()?.elicitation;
  if (!capability) return undefined;
  // An empty legacy capability means form support, not both modes.
  const modes = {
    ...(capability.form || Object.keys(capability).length === 0 ? { form: {} } : {}),
    ...(capability.url ? { url: {} } : {}),
  };
  return Object.keys(modes).length ? modes : undefined;
};

// Legacy upstream requests carry no portable parent request ID. Serialize each
// session's isolated connection instead of guessing which concurrent call owns it.
class ElicitationRelay {
  private tail: Promise<unknown> = Promise.resolve();
  private active?: ActiveCall;
  private readonly lifetime = new AbortController();

  constructor(
    client: Client,
    capabilities: ElicitationCapabilities | undefined,
    downstream?: Server,
  ) {
    const onclose = client.onclose;
    client.onclose = () => {
      this.lifetime.abort();
      onclose?.();
    };
    client.setRequestHandler('elicitation/create', async (request, extra) => {
      const active = this.active;
      if (!active) throw new Error('Elicitation requires an active tool call');
      if (!capabilities?.[request.params.mode ?? 'form']) {
        throw new Error('Client does not support this elicitation mode');
      }
      try {
        return await forward(active, request.params, extra.mcpReq.signal, this.lifetime.signal);
      } catch (error) {
        this.lifetime.abort();
        throw error;
      }
    });
    if (!downstream) return;
    client.setNotificationHandler('notifications/elicitation/complete', (notification) =>
      downstream.notification(notification),
    );
  }

  get closed(): boolean {
    return this.lifetime.signal.aborted;
  }

  async run<T>(
    context: CallContext | undefined,
    options: RequestOptions,
    call: (options: RequestOptions) => Promise<T>,
  ): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    let callStarted = false;
    try {
      await previous;
      if (!context) throw new Error('Elicitation requires a downstream request');
      const signal = AbortSignal.any([context.signal, this.lifetime.signal]);
      signal.throwIfAborted();
      this.active = { context, options, form: true };
      callStarted = true;
      return await call({ ...options, signal });
    } catch (error) {
      // A timed-out call can still elicit later; never hand its connection to
      // the next caller. Session lookup replaces this closed client on demand.
      // Cancelling a queued call has not affected the upstream connection.
      if (callStarted || !context) this.lifetime.abort();
      throw error;
    } finally {
      this.active = undefined;
      release();
    }
  }
}

export const installElicitationRelay = (client: Client, downstream: ElicitationTarget): void => {
  relays.set(
    client,
    new ElicitationRelay(
      client,
      getElicitationCapabilities(downstream),
      downstream instanceof StatelessForm ? undefined : downstream,
    ),
  );
};

export const isElicitationClientClosed = (client: Client): boolean =>
  relays.get(client)?.closed ?? false;

// The downstream call an upstream `tools/call` is running for. A 2026-07-28 upstream asks inside
// that call's own result, so the SDK runs the handler in the same async context. Connections can
// therefore be shared between sessions without serializing calls or guessing the caller.
const toolCalls = new AsyncLocalStorage<ActiveCall>();

/**
 * Forward form elicitation per tool call on a connection that may serve several sessions. Call it
 * before connecting, on the client itself rather than on a proxy around it.
 *
 * `legacyHttp` enables the same forwarding on a connection that negotiates a 2025-era revision over
 * Streamable HTTP. Such a connection fixes its capabilities at `initialize`, so form support is
 * advertised to the upstream once per connection and every call is correlated instead: the question
 * arrives on the originating POST's stream, inside the caller's async context. Shared stdio and SSE
 * connections keep no forwarding at all, because their questions arrive outside any call.
 */
export const enableToolCallElicitation = (
  client: LegacyMcpClient,
  options?: { legacyHttp?: boolean },
): void => {
  // Form only: the SDK rejects a URL question with InvalidParams before the handler below runs.
  client.registerCapabilities({ elicitation: { form: {} } });
  client.legacyElicitation = options?.legacyHttp === true;
  client.canElicit = () => toolCalls.getStore() !== undefined;
  client.setRequestHandler('elicitation/create', async (request, extra) => {
    const active = toolCalls.getStore();
    if (!active || !forwardsFromCalls(client)) {
      throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found');
    }
    // A legacy connection advertised form to every session on it. One that cannot answer must
    // still reply, or the upstream call fails instead of continuing without the answer.
    if (!active.form) return { action: 'decline' };
    try {
      return await forward(active, request.params, extra.mcpReq.signal);
    } catch (error) {
      // The session chooses its error code. Passed on, a 401, 404 or 5xx would read as an upstream
      // HTTP failure and reconnect or mark down a connection that other sessions are using.
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        error instanceof Error ? error.message : String(error),
      );
    }
  });
};

/** Whether this connection can hand a question raised inside a tool call to that call's session. */
const forwardsFromCalls = (client: Client): boolean => {
  const era = client.getProtocolEra();
  return (
    era === 'modern' || (era === 'legacy' && (client as LegacyMcpClient).legacyElicitation === true)
  );
};

/**
 * Run an upstream tool call so that the upstream can elicit from the downstream that made it.
 * `downstream` is the caller's live session or stateless form bridge; leave it out when the caller cannot be asked.
 */
export const withElicitation = <T>(
  client: Client,
  context: CallContext | undefined,
  options: RequestOptions,
  call: (options: RequestOptions) => Promise<T>,
  downstream?: ElicitationTarget,
): Promise<T> => {
  if (context && downstream instanceof StatelessForm) {
    context = downstream;
  }
  const relay = relays.get(client);
  if (relay) return relay.run(context, options, call);
  if (!context) return call(options);
  // Read through the client so that a credential or lock proxy around it still answers.
  const { canElicit } = client as Partial<LegacyMcpClient>;
  if (!canElicit || !forwardsFromCalls(client)) return call(options);
  const form = Boolean(getElicitationCapabilities(downstream)?.form);
  // A modern upstream asks per call, so an unsupported session needs no context at all. A legacy
  // one was told at `initialize` that form is available and must be answered either way.
  if (!form && client.getProtocolEra() !== 'legacy') return call(options);
  const signal = options.signal
    ? AbortSignal.any([context.signal, options.signal])
    : context.signal;
  return toolCalls.run({ context, options, form }, () => call({ ...options, signal }));
};
