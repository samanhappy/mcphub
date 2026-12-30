import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { StatelessForm } from './statelessElicitationService.js';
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
// `elicitation` is what this call declared to the upstream, so a question must fit it before it
// reaches the session. A modern upstream reads the modes from the call's own envelope; an isolated
// relay fixes them per connection instead and leaves the field out.
type ActiveCall = {
  context: CallContext;
  options: RequestOptions;
  elicitation?: ElicitationCapabilities;
};

const forward = (
  active: ActiveCall,
  params: ElicitRequest['params'],
  ...signals: AbortSignal[]
) => {
  const { context, options } = active;
  const signal = AbortSignal.any([context.signal, ...signals]);
  if (context instanceof StatelessForm) {
    // A stateless bridge carries form questions only: it has no channel for a URL the user opens
    // elsewhere. Decline, so the upstream call finishes instead of failing on an error response.
    if (params.mode === 'url') return Promise.resolve({ action: 'decline' as const });
    return context.ask(params, signal);
  }
  // A 2026-07-28 upstream carries no `elicitationId` for URL mode, while a 2025-era downstream
  // requires one. Minting it keeps the request valid for both; the modern upstream has no
  // completion channel, so the id is never completed and only the answer travels back.
  const elicitation =
    params.mode === 'url' && params.elicitationId === undefined
      ? { ...params, elicitationId: randomUUID() }
      : params;
  return context.send(
    { method: 'elicitation/create', params: elicitation },
    { ...options, signal },
  );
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
      this.active = { context, options };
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
 * Forward elicitation per tool call on a connection that may serve several sessions. Call it
 * before connecting, on the client itself rather than on a proxy around it.
 *
 * Both modes are registered because the client SDK validates an incoming `elicitation/create`
 * against the declared capabilities before the handler below runs. What an individual tool call
 * actually advertises is narrowed to the calling session's own declaration in `LegacyMcpClient`
 * (`elicitationModes`), so a form-only session never receives a URL question and every other
 * request still carries no elicitation capability at all.
 *
 * No `notifications/elicitation/complete` is relayed on this path: the 2026-07-28 revision has no
 * such notification (the upstream learns the outcome by retrying the call), and only the isolated
 * connection's legacy relay forwards the 2025-era one to its single owning session.
 */
export const enableToolCallElicitation = (client: LegacyMcpClient): void => {
  client.registerCapabilities({ elicitation: { form: {}, url: {} } });
  client.canElicit = () => toolCalls.getStore() !== undefined;
  client.elicitationModes = () => toolCalls.getStore()?.elicitation;
  client.setRequestHandler('elicitation/create', async (request, extra) => {
    const active = toolCalls.getStore();
    if (!active || client.getProtocolEra() !== 'modern') {
      throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found');
    }
    // A mode the caller did not advertise is answered rather than shown to a session that cannot
    // present it. Declining keeps the upstream tool call running.
    if (!active.elicitation?.[request.params.mode ?? 'form']) return { action: 'decline' };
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
  const elicitation = getElicitationCapabilities(downstream);
  if (!context || !elicitation) return call(options);
  // Read through the client so that a credential or lock proxy around it still answers.
  const { canElicit } = client as Partial<LegacyMcpClient>;
  if (!canElicit || client.getProtocolEra() !== 'modern') return call(options);
  const signal = options.signal
    ? AbortSignal.any([context.signal, options.signal])
    : context.signal;
  return toolCalls.run({ context, options, elicitation }, () => call({ ...options, signal }));
};
