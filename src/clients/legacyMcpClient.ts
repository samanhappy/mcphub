import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  recordUpstreamList,
  clearUpstreamLists,
  upstreamListOwner,
  type UpstreamList,
} from '../services/upstreamListRefresh.js';
import { invalidateListFreshness, recordListFreshness } from '../utils/listFreshness.js';
import { Client, type ConnectOptions, type Tool } from './mcpSdkClient.js';
import { LEGACY_PROTOCOL_VERSIONS, isEraNegotiationFailure } from '../utils/mcpProtocol.js';

const CLIENT_CAPABILITIES_META_KEY = 'io.modelcontextprotocol/clientCapabilities';

const MODERN_CACHEABLE_METHODS = new Set([
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);
const MAX_PENDING_CACHEABLE_IDS = 1024;

type TransportLike = NonNullable<Client['transport']>;

/**
 * Builds a fresh transport for the legacy retry. SDK v2 closes the transport it
 * probed, so the legacy handshake cannot reuse it.
 */
export type LegacyFallbackTransport = () => Promise<TransportLike>;

export type LegacyMcpClientConnectOptions = ConnectOptions & {
  legacyFallbackTransport?: LegacyFallbackTransport;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const getCacheableRequestId = (message: unknown): string | number | undefined => {
  if (!isPlainObject(message)) return undefined;
  const { id, method } = message;
  if (
    (typeof id === 'string' || typeof id === 'number') &&
    typeof method === 'string' &&
    MODERN_CACHEABLE_METHODS.has(method)
  ) {
    return id;
  }
  return undefined;
};

const withoutElicitation = (
  container: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined => {
  const capabilities = container[key];
  if (!isPlainObject(capabilities) || !('elicitation' in capabilities)) return undefined;
  const { elicitation: _elicitation, ...rest } = capabilities;
  return { ...container, [key]: rest };
};

/** Drops the elicitation capability from a legacy `initialize` or a modern `_meta` envelope. */
const stripElicitationCapability = <T>(message: T): T => {
  if (!isPlainObject(message) || !isPlainObject(message.params)) return message;
  const { params } = message;
  if (message.method === 'initialize') {
    const stripped = withoutElicitation(params, 'capabilities');
    return stripped ? ({ ...message, params: stripped } as T) : message;
  }
  if (!isPlainObject(params._meta)) return message;
  const meta = withoutElicitation(params._meta, CLIENT_CAPABILITIES_META_KEY);
  return meta ? ({ ...message, params: { ...params, _meta: meta } } as T) : message;
};

/** Keep v1's output validation and discover all upstream pages while using SDK v2. */
export class LegacyMcpClient extends Client {
  readonly [upstreamListOwner] = {};
  private readonly listVersions = new Map<string, number>();
  private readonly listSnapshots = new Map<string, object>();
  private readonly listedTools = new Map<string, Tool>();
  private readonly pendingCacheableIds = new Set<string | number>();
  private detachCacheHintAdapter?: () => void;

  /**
   * Set when this connection forwards elicitation per tool call. The SDK attaches the client-level
   * capabilities to every message, so elicitation is removed from all of them except a `tools/call`
   * sent while this returns true.
   */
  canElicit?: () => boolean;

  constructor(...[info, options]: ConstructorParameters<typeof Client>) {
    super(info, {
      ...options,
      versionNegotiation: options?.versionNegotiation ?? { mode: 'legacy' },
      supportedProtocolVersions: LEGACY_PROTOCOL_VERSIONS,
      enforceStrictCapabilities: true,
    });
  }

  private trackCacheableRequestId(id: string | number): void {
    this.pendingCacheableIds.delete(id);
    if (this.pendingCacheableIds.size >= MAX_PENDING_CACHEABLE_IDS) {
      const oldest = this.pendingCacheableIds.values().next().value;
      if (oldest !== undefined) this.pendingCacheableIds.delete(oldest);
    }
    this.pendingCacheableIds.add(id);
  }

  // Some early 2026-07-28 upstreams (e.g. rmcp <3.8 hand-written resource handlers)
  // emit complete cacheable results without SEP-2549 ttlMs/cacheScope hints.
  // Default only omitted fields conservatively to immediately-stale private,
  // leaving malformed values and missing resultType to strict SDK validation.
  private applyModernCacheHintDefaults<T>(message: T): T {
    if (!isPlainObject(message)) return message;
    const { id } = message;
    if (typeof id !== 'string' && typeof id !== 'number') return message;
    if (!this.pendingCacheableIds.delete(id)) return message;
    if (this.getProtocolEra() !== 'modern') return message;

    const { result } = message;
    if (!isPlainObject(result) || result.resultType !== 'complete') return message;

    const missingTtl = result.ttlMs === undefined;
    const missingScope = result.cacheScope === undefined;
    if (!missingTtl && !missingScope) return message;

    return {
      ...message,
      result: {
        ...result,
        ...(missingTtl ? { ttlMs: 0 } : {}),
        ...(missingScope ? { cacheScope: 'private' } : {}),
      },
    } as T;
  }

  // The SDK's listen() handles core subscriptions only. Keep Events requests
  // outside the ordinary request timeout and correlate them on the same transport.
  private readonly eventStreams = new Map<
    string,
    {
      receive: (method: string, params: Record<string, unknown>) => void;
      finish: (error?: unknown) => void;
    }
  >();

  openEventStream(
    params: Record<string, unknown>,
    headers: Record<string, string>,
    signal: AbortSignal,
    receive: (method: string, params: Record<string, unknown>) => void,
  ): Promise<void> {
    const transport = this.transport;
    if (!transport || this.getProtocolEra() !== 'modern') throw new Error('Events unavailable');
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (error?: unknown) => {
        if (!this.eventStreams.delete(id)) return;
        signal.removeEventListener('abort', cancel);
        if (error) reject(error);
        else resolve();
      };
      const cancel = () => {
        finish();
        if (this.transport === transport && transport instanceof StdioClientTransport) {
          void transport
            .send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } })
            .catch(() => {});
        }
      };
      this.eventStreams.set(id, { receive, finish });
      signal.addEventListener('abort', cancel, { once: true });
      void transport
        .send(
          {
            jsonrpc: '2.0',
            id,
            method: 'events/stream',
            params: { ...params, _meta: { ...this._outboundMetaEnvelope() } },
          },
          {
            headers,
            requestSignal: signal,
            onRequestStreamEnd: () => finish(new Error('Event stream disconnected')),
          },
        )
        .catch(finish);
    });
  }

  // Runs before the SDK connects: the discovery probe and the legacy `initialize` leave before
  // `connect()` returns.
  private filterElicitationCapability(transport: TransportLike): TransportLike {
    if (!this.canElicit) return transport;
    const send = transport.send;
    transport.send = (message, options) =>
      send.call(
        transport,
        'method' in message && message.method === 'tools/call' && this.canElicit?.()
          ? message
          : stripElicitationCapability(message),
        options,
      );
    return transport;
  }

  private attachCacheHintAdapter(transport: TransportLike): void {
    const hadOwnSend = Object.prototype.hasOwnProperty.call(transport, 'send');
    const previousSend = transport.send;
    const hadOwnOnMessage = Object.prototype.hasOwnProperty.call(transport, 'onmessage');
    const previousOnMessage = transport.onmessage;
    const hadOwnOnClose = Object.prototype.hasOwnProperty.call(transport, 'onclose');
    const previousOnClose = transport.onclose;

    const wrappedSend: TransportLike['send'] = (message, sendOptions) => {
      const trackedId = getCacheableRequestId(message);
      if (trackedId !== undefined) this.trackCacheableRequestId(trackedId);
      try {
        const pending = previousSend.call(transport, message, sendOptions);
        if (trackedId !== undefined) {
          pending.catch(() => {
            this.pendingCacheableIds.delete(trackedId);
          });
        }
        return pending;
      } catch (error) {
        if (trackedId !== undefined) this.pendingCacheableIds.delete(trackedId);
        throw error;
      }
    };

    const wrappedOnMessage: NonNullable<TransportLike['onmessage']> = (message, extra) => {
      if (
        'method' in message &&
        message.method.startsWith('notifications/events/') &&
        !('id' in message)
      ) {
        const meta = message.params?._meta;
        const id = isPlainObject(meta) && meta['io.modelcontextprotocol/subscriptionId'];
        if (typeof id === 'string' && this.eventStreams.has(id)) {
          this.eventStreams.get(id)!.receive(message.method, message.params ?? {});
          return;
        }
      }
      if (
        !('method' in message) &&
        typeof message.id === 'string' &&
        this.eventStreams.has(message.id)
      ) {
        this.eventStreams
          .get(message.id)!
          .finish('error' in message ? new Error('Event stream rejected') : undefined);
        return;
      }
      previousOnMessage?.(this.applyModernCacheHintDefaults(message), extra);
    };

    const closeEventStreams = () => {
      for (const stream of this.eventStreams.values()) stream.finish(new Error('Transport closed'));
    };
    const wrappedOnClose: NonNullable<TransportLike['onclose']> = () => {
      this.pendingCacheableIds.clear();
      closeEventStreams();
      previousOnClose?.();
    };

    transport.send = wrappedSend;
    transport.onmessage = wrappedOnMessage;
    transport.onclose = wrappedOnClose;

    this.detachCacheHintAdapter = () => {
      closeEventStreams();
      this.pendingCacheableIds.clear();
      if (transport.send === wrappedSend) {
        if (hadOwnSend) transport.send = previousSend;
        else delete (transport as Partial<TransportLike>).send;
      }
      if (transport.onmessage === wrappedOnMessage) {
        if (hadOwnOnMessage) transport.onmessage = previousOnMessage;
        else delete transport.onmessage;
      }
      if (transport.onclose === wrappedOnClose) {
        if (hadOwnOnClose) transport.onclose = previousOnClose;
        else delete transport.onclose;
      }
    };
  }

  override async connect(
    transport: TransportLike,
    options?: LegacyMcpClientConnectOptions,
  ): Promise<void> {
    this.detachCacheHintAdapter?.();
    this.detachCacheHintAdapter = undefined;
    try {
      await super.connect(this.filterElicitationCapability(transport), options);
    } catch (error) {
      // An inconclusive `server/discover` probe (5xx answer, network failure)
      // is a connect error rather than an era verdict, so auto negotiation
      // never converges against such a server. Retry the legacy handshake on a
      // fresh transport instead of failing every connect attempt.
      if (!options?.legacyFallbackTransport || !isEraNegotiationFailure(error)) throw error;
      const fallback = this.filterElicitationCapability(await options.legacyFallbackTransport());
      await super.connect(fallback, {
        ...options,
        prior: { kind: 'legacy' },
      });
    }
    if (this.getProtocolEra() === 'modern' && this.transport) {
      this.attachCacheHintAdapter(this.transport);
    }
  }

  private async freshList<T extends { ttlMs?: number; nextCursor?: string }>(
    key: UpstreamList,
    fetch: (cursor?: string) => Promise<T>,
    snapshot: (result: T) => unknown[],
  ): Promise<T> {
    const version = (this.listVersions.get(key) ?? 0) + 1;
    this.listVersions.set(key, version);
    const previous = this.listSnapshots.get(key);
    if (previous) invalidateListFreshness(previous);
    const startedAt = performance.now();
    recordUpstreamList(this, key, undefined, startedAt);
    const result = await fetch();
    const items = snapshot(result);
    const seen = new Set<string>();
    let cursor = result.nextCursor;
    while (cursor !== undefined) {
      if (seen.has(cursor) || seen.size >= 100) {
        throw new Error(
          `Invalid ${key} pagination: repeated cursor or more than 100 additional pages`,
        );
      }
      seen.add(cursor);
      const page = await fetch(cursor);
      items.push(...snapshot(page));
      cursor = page.nextCursor;
    }
    if (seen.size > 0) {
      result.nextCursor = undefined;
      // A page's TTL does not certify the freshness of the combined list.
      result.ttlMs = undefined;
    }
    if (this.listVersions.get(key) === version) {
      const ttl = result.nextCursor ? undefined : result.ttlMs;
      recordListFreshness(items, ttl, startedAt);
      recordUpstreamList(this, key, ttl, startedAt);
      this.listSnapshots.set(key, items);
    }
    return result;
  }

  override async close(): Promise<void> {
    this.detachCacheHintAdapter?.();
    this.detachCacheHintAdapter = undefined;
    clearUpstreamLists(this);
    for (const snapshot of this.listSnapshots.values()) invalidateListFreshness(snapshot);
    this.listSnapshots.clear();
    for (const [key, version] of this.listVersions) this.listVersions.set(key, version + 1);
    await super.close();
  }

  override async listTools(...[params, options]: Parameters<Client['listTools']>) {
    const result = await this.freshList(
      'tools',
      (cursor) =>
        this.request(
          { method: 'tools/list', params: cursor === undefined ? params : { ...params, cursor } },
          options,
        ),
      (result) => result.tools,
    );
    this.listedTools.clear();
    for (const tool of result.tools) this.listedTools.set(tool.name, tool);
    return result;
  }

  override listPrompts(...[params, options]: Parameters<Client['listPrompts']>) {
    return this.freshList(
      'prompts',
      (cursor) =>
        this.request(
          { method: 'prompts/list', params: cursor === undefined ? params : { ...params, cursor } },
          options,
        ),
      (result) => result.prompts,
    );
  }

  override listResources(...[params, options]: Parameters<Client['listResources']>) {
    return this.freshList(
      'resources',
      (cursor) =>
        this.request(
          {
            method: 'resources/list',
            params: cursor === undefined ? params : { ...params, cursor },
          },
          options,
        ),
      (result) => result.resources,
    );
  }

  override listResourceTemplates(
    ...[params, options]: Parameters<Client['listResourceTemplates']>
  ) {
    return this.freshList(
      'templates',
      (cursor) =>
        this.request(
          {
            method: 'resources/templates/list',
            params: cursor === undefined ? params : { ...params, cursor },
          },
          options,
        ),
      (result) => result.resourceTemplates,
    );
  }

  override callTool(...[params, options]: Parameters<Client['callTool']>) {
    return super.callTool(params, {
      ...options,
      toolDefinition: options?.toolDefinition ?? this.listedTools.get(params.name),
    });
  }
}
