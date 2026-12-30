import { taskWire } from './taskWire.js';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  recordUpstreamList,
  clearUpstreamLists,
  upstreamListOwner,
  type UpstreamList,
} from '../services/upstreamListRefresh.js';
import {
  invalidateListFreshness,
  OMITTED_TTL_FALLBACK_MS,
  recordListFreshness,
} from '../utils/listFreshness.js';
import {
  Client,
  type ClientCapabilities,
  type ConnectOptions,
  type McpSubscription,
  type RequestOptions,
  type ResultTypeMap,
  type Tool,
} from './mcpSdkClient.js';
import { LEGACY_PROTOCOL_VERSIONS, isEraNegotiationFailure } from '../utils/mcpProtocol.js';

const CLIENT_CAPABILITIES_META_KEY = 'io.modelcontextprotocol/clientCapabilities';

type ElicitationModes = NonNullable<ClientCapabilities['elicitation']>;

const MODERN_CACHEABLE_METHODS = new Set([
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);
const MODERN_LIST_METHODS = new Set([
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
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

/**
 * Replaces the elicitation capability of a modern `tools/call` envelope with the modes the calling
 * session declared, keeping every other capability. A legacy `tools/call` has no envelope, so its
 * modes were fixed by `initialize` and nothing here changes.
 */
const withElicitationModes = <T>(message: T, modes: ElicitationModes): T => {
  if (!isPlainObject(message) || !isPlainObject(message.params)) return message;
  const { params } = message;
  if (!isPlainObject(params._meta)) return message;
  const capabilities = params._meta[CLIENT_CAPABILITIES_META_KEY];
  if (!isPlainObject(capabilities)) return message;
  return {
    ...message,
    params: {
      ...params,
      _meta: {
        ...params._meta,
        [CLIENT_CAPABILITIES_META_KEY]: { ...capabilities, elicitation: modes },
      },
    },
  } as T;
};

const getRequestMethod = (message: unknown): string | undefined => {
  if (!isPlainObject(message)) return undefined;
  const { method } = message;
  return typeof method === 'string' ? method : undefined;
};

const getSubscriptionsListenId = (message: unknown): string | undefined => {
  if (!isPlainObject(message)) return undefined;
  const { id, method } = message;
  return method === 'subscriptions/listen' && (typeof id === 'string' || typeof id === 'number')
    ? String(id)
    : undefined;
};

/** Keep v1's output validation and discover all upstream pages while using SDK v2. */
export class LegacyMcpClient extends Client {
  readonly [upstreamListOwner] = {};
  private readonly listVersions = new Map<string, number>();
  private readonly listSnapshots = new Map<string, object>();
  private readonly listedTools = new Map<string, Tool>();
  private readonly pendingCacheableIds = new Set<string | number>();
  private readonly pendingListIds = new Set<string | number>();
  private readonly omittedTtlIds = new Set<string | number>();
  private capturedRequestId?: string | number;
  private capturedListenId?: string;
  private detachCacheHintAdapter?: () => void;

  /**
   * Set when this connection forwards elicitation per tool call. The SDK attaches the client-level
   * capabilities to every message, so elicitation is removed from all of them except a `tools/call`
   * sent while this returns true.
   */
  canElicit?: () => boolean;

  /**
   * Set with `canElicit`: the modes the tool call in progress may advertise. The connection
   * registers every mode the SDK should accept, and each call is narrowed to what its own
   * downstream session declared.
   */
  elicitationModes?: () => ElicitationModes | undefined;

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

  private trackPendingListId(id: string | number): void {
    this.pendingListIds.delete(id);
    if (this.pendingListIds.size >= MAX_PENDING_CACHEABLE_IDS) {
      const oldest = this.pendingListIds.values().next().value;
      if (oldest !== undefined) this.pendingListIds.delete(oldest);
    }
    this.pendingListIds.add(id);
  }

  private recordOmittedTtlId(id: string | number): void {
    this.omittedTtlIds.delete(id);
    if (this.omittedTtlIds.size >= MAX_PENDING_CACHEABLE_IDS) {
      const oldest = this.omittedTtlIds.values().next().value;
      if (oldest !== undefined) this.omittedTtlIds.delete(oldest);
    }
    this.omittedTtlIds.add(id);
  }

  // Some early 2026-07-28 upstreams (e.g. rmcp <3.8 hand-written resource handlers)
  // emit complete cacheable results without SEP-2549 ttlMs/cacheScope hints.
  // Default only omitted fields conservatively to immediately-stale private,
  // leaving malformed values and missing resultType to strict SDK validation.
  private applyModernCacheHintDefaults<T>(message: T): T {
    if (!isPlainObject(message)) return message;
    const { id } = message;
    if (typeof id !== 'string' && typeof id !== 'number') return message;
    const isListResponse = this.pendingListIds.delete(id);
    if (!this.pendingCacheableIds.delete(id)) return message;
    if (this.getProtocolEra() !== 'modern') return message;

    const { result } = message;
    if (!isPlainObject(result) || result.resultType !== 'complete') return message;

    const missingTtl = result.ttlMs === undefined;
    const missingScope = result.cacheScope === undefined;
    if (!missingTtl && !missingScope) return message;
    if (missingTtl && isListResponse) this.recordOmittedTtlId(id);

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

  async listenResource(
    uri: string,
    options?: RequestOptions,
  ): Promise<{ subscription: McpSubscription; subscriptionId?: string }> {
    this.capturedListenId = undefined;
    const pending = this.listen({ resourceSubscriptions: [uri] }, options);
    const subscriptionId = this.capturedListenId;
    this.capturedListenId = undefined;
    const subscription = await pending;
    return { subscription, subscriptionId };
  }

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
    transport.send = (message, options) => {
      const forwarding =
        'method' in message && message.method === 'tools/call' && this.canElicit?.();
      if (!forwarding) {
        return send.call(transport, stripElicitationCapability(message), options);
      }
      // Without a mode source the capability is left as the caller advertised it.
      if (!this.elicitationModes) return send.call(transport, message, options);
      const modes = this.elicitationModes() ?? {};
      return send.call(
        transport,
        Object.keys(modes).length
          ? withElicitationModes(message, modes)
          : stripElicitationCapability(message),
        options,
      );
    };
    return transport;
  }

  private attachCacheHintAdapter(transport: TransportLike): void {
    const hadOwnSend = Object.prototype.hasOwnProperty.call(transport, 'send');
    const previousSend = transport.send;
    const hadOwnOnMessage = Object.prototype.hasOwnProperty.call(transport, 'onmessage');
    const previousOnMessage = transport.onmessage;
    const hadOwnOnClose = Object.prototype.hasOwnProperty.call(transport, 'onclose');
    const previousOnClose = transport.onclose;

    const tasks = taskWire();
    const wrappedSend: TransportLike['send'] = (message, sendOptions) => {
      const listenId = getSubscriptionsListenId(message);
      if (listenId !== undefined) {
        this.capturedListenId = listenId;
      }
      const trackedId = getCacheableRequestId(message);
      if (trackedId !== undefined) {
        this.trackCacheableRequestId(trackedId);
        const method = getRequestMethod(message);
        if (method !== undefined && MODERN_LIST_METHODS.has(method)) {
          this.trackPendingListId(trackedId);
        }
        this.capturedRequestId = trackedId;
      }
      try {
        const pending = previousSend.call(transport, tasks.send(message), sendOptions);
        if (trackedId !== undefined) {
          pending.catch(() => {
            this.pendingCacheableIds.delete(trackedId);
            this.pendingListIds.delete(trackedId);
            this.omittedTtlIds.delete(trackedId);
          });
        }
        return pending;
      } catch (error) {
        if (trackedId !== undefined) {
          this.pendingCacheableIds.delete(trackedId);
          this.pendingListIds.delete(trackedId);
          this.omittedTtlIds.delete(trackedId);
        }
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
      tasks.receive(message);
      previousOnMessage?.(this.applyModernCacheHintDefaults(message), extra);
    };

    const closeEventStreams = () => {
      for (const stream of this.eventStreams.values()) stream.finish(new Error('Transport closed'));
    };
    const wrappedOnClose: NonNullable<TransportLike['onclose']> = () => {
      this.pendingCacheableIds.clear();
      this.pendingListIds.clear();
      this.omittedTtlIds.clear();
      this.capturedRequestId = undefined;
      this.capturedListenId = undefined;
      closeEventStreams();
      previousOnClose?.();
    };

    transport.send = wrappedSend;
    transport.onmessage = wrappedOnMessage;
    transport.onclose = wrappedOnClose;

    this.detachCacheHintAdapter = () => {
      closeEventStreams();
      this.pendingCacheableIds.clear();
      this.pendingListIds.clear();
      this.omittedTtlIds.clear();
      this.capturedRequestId = undefined;
      this.capturedListenId = undefined;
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

  private async requestListPage<
    M extends 'tools/list' | 'prompts/list' | 'resources/list' | 'resources/templates/list',
  >(
    request: { method: M; params?: Record<string, unknown> },
    options?: RequestOptions,
  ): Promise<{ result: ResultTypeMap[M]; omittedTtl: boolean }> {
    this.capturedRequestId = undefined;
    const pending = this.request(request, options);
    const requestId = this.capturedRequestId;
    this.capturedRequestId = undefined;
    try {
      const result = await pending;
      const omittedTtl = requestId !== undefined && this.omittedTtlIds.delete(requestId);
      return { result, omittedTtl };
    } catch (error) {
      if (requestId !== undefined) this.omittedTtlIds.delete(requestId);
      throw error;
    }
  }

  private async freshList<T extends { ttlMs?: number; nextCursor?: string }>(
    key: UpstreamList,
    fetch: (cursor?: string) => Promise<{ result: T; omittedTtl: boolean }>,
    snapshot: (result: T) => unknown[],
  ): Promise<T> {
    const version = (this.listVersions.get(key) ?? 0) + 1;
    this.listVersions.set(key, version);
    const previous = this.listSnapshots.get(key);
    if (previous) invalidateListFreshness(previous);
    const startedAt = performance.now();
    recordUpstreamList(this, key, undefined, startedAt);
    const firstPage = await fetch();
    const { result, omittedTtl: firstPageOmittedTtl } = firstPage;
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
      const { result: page } = await fetch(cursor);
      items.push(...snapshot(page));
      cursor = page.nextCursor;
    }
    if (seen.size > 0) {
      result.nextCursor = undefined;
      // A page's TTL does not certify the freshness of the combined list.
      result.ttlMs = undefined;
    }
    if (this.listVersions.get(key) === version) {
      const upstreamTtl = result.nextCursor ? undefined : result.ttlMs;
      const revalidationTtl =
        result.nextCursor
          ? undefined
          : seen.size === 0 && firstPageOmittedTtl
            ? OMITTED_TTL_FALLBACK_MS
            : result.ttlMs;
      // Downstream freshness stays conservative when the upstream omitted cache
      // hints; the bounded fallback only drives internal upstream revalidation.
      recordListFreshness(items, upstreamTtl, startedAt);
      recordUpstreamList(this, key, revalidationTtl, startedAt);
      this.listSnapshots.set(key, items);
    }
    return result;
  }

  override async close(): Promise<void> {
    this.detachCacheHintAdapter?.();
    this.detachCacheHintAdapter = undefined;
    this.omittedTtlIds.clear();
    this.pendingListIds.clear();
    this.capturedRequestId = undefined;
    this.capturedListenId = undefined;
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
        this.requestListPage(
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
        this.requestListPage(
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
        this.requestListPage(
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
        this.requestListPage(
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
