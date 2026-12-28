import { SUBSCRIPTION_ID_META_KEY } from '@modelcontextprotocol/server';
import type { Client, McpSubscription, RequestOptions } from '@modelcontextprotocol/client';
import { LegacyMcpClient } from '../clients/legacyMcpClient.js';
import type { ServerInfo } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { summarizeErrorForLogging } from '../utils/serialization.js';

export type SubscriptionProtocol = 'legacy' | 'modern';

export interface ResourceUpdateDelivery {
  downstreamUri: string;
  upstreamUri: string;
  serverName: string;
  meta?: Record<string, unknown>;
}

export interface ResourceSubscriptionRequest {
  id: string;
  sessionId: string;
  serverName: string;
  serverInfo: ServerInfo;
  downstreamUri: string;
  upstreamUri: string;
  protocol: SubscriptionProtocol;
  downstreamSubscriptionId?: string | number;
  isPersonalRuntime?: boolean;
  /** Optional hold preventing idle shutdown of an on-demand stdio upstream. */
  acquireOnDemandHold?: (serverInfo: ServerInfo) => (() => void) | undefined;
  /** Optional lease release for personal-auth runtimes. */
  releaseLease?: () => void | Promise<void>;
  /** Optional client/options override (used for personal runtimes). */
  requestOptions?: RequestOptions;
  /** Optional abort signal for cancelling an in-flight subscribe. */
  signal?: AbortSignal;
  /** Live authorization check evaluated at delivery time and on reconnect. */
  authorizeDelivery: () => Promise<boolean>;
  /** Delivers a translated update notification to the downstream subscriber. */
  deliver: (event: ResourceUpdateDelivery) => Promise<void> | void;
  /** Called when the subscription is terminated by revocation, disconnect, or permanent server close. */
  onRevoked?: () => void;
}

export interface ResourceSubscriptionHandle {
  id: string;
  downstreamUri: string;
  upstreamUri: string;
  serverName: string;
  unsubscribe: () => Promise<void>;
  isAuthorized: () => Promise<boolean>;
}

export class ResourceSubscriptionUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResourceSubscriptionUnsupportedError';
  }
}

interface LegacyUpstreamGroup {
  client: Client;
  upstreamUri: string;
  subscribers: Set<ManagedSubscription>;
  inFlightSubscribe?: Promise<void>;
  subscribed: boolean;
  releaseOnDemand?: () => void;
}

interface ManagedSubscription {
  id: string;
  sessionId: string;
  serverName: string;
  downstreamUri: string;
  upstreamUri: string;
  protocol: SubscriptionProtocol;
  downstreamSubscriptionId?: string | number;
  isPersonalRuntime: boolean;
  acquireOnDemandHold?: (serverInfo: ServerInfo) => (() => void) | undefined;
  releaseLease?: () => void | Promise<void>;
  requestOptions?: RequestOptions;
  authorizeDelivery: () => Promise<boolean>;
  deliver: (event: ResourceUpdateDelivery) => Promise<void> | void;
  onRevoked?: () => void;
  active: boolean;
  upstreamClient?: Client;
  upstreamEra?: SubscriptionProtocol;
  modernSub?: McpSubscription;
  upstreamSubscriptionId?: string;
  releaseOnDemand?: () => void;
  reconnectingForClient?: Client;
  reconnectingPromise?: Promise<void>;
  /** Prevents duplicate notifications during reconnect re-bind while old handle detaches. */
  bindingGeneration: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const extractSubscriptionId = (meta: unknown): string | number | undefined => {
  if (!isRecord(meta)) return undefined;
  const value = meta[SUBSCRIPTION_ID_META_KEY];
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
};

const stripSubscriptionId = (meta: unknown): Record<string, unknown> | undefined => {
  if (!isRecord(meta)) return undefined;
  const entries = Object.entries(meta).filter(([key]) => key !== SUBSCRIPTION_ID_META_KEY);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};

const buildDownstreamMeta = (
  upstreamMeta: unknown,
  downstreamSubscriptionId: string | number | undefined,
): Record<string, unknown> | undefined => {
  const base = stripSubscriptionId(upstreamMeta);
  if (downstreamSubscriptionId === undefined) {
    return base;
  }
  return {
    ...(base ?? {}),
    [SUBSCRIPTION_ID_META_KEY]: downstreamSubscriptionId,
  };
};

const safeCall = (fn: (() => unknown) | undefined): void => {
  if (!fn) return;
  try {
    const result = fn();
    if (result && typeof (result as Promise<unknown>).catch === 'function') {
      void (result as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // Cleanup errors are intentionally swallowed during teardown.
  }
};

const isModernClient = (client: Client): boolean => client.getProtocolEra?.() === 'modern';

const supportsResourceSubscribe = (client: Client): boolean =>
  client.getServerCapabilities?.()?.resources?.subscribe === true;

/**
 * Coordinates native MCP resource subscriptions across legacy (`resources/subscribe`)
 * and modern (`subscriptions/listen`) clients and upstreams.
 *
 * - Legacy upstreams share one per-`(client, upstreamUri)` refcounted subscription
 *   because legacy MCP has no per-subscription ID on the wire.
 * - Modern upstreams open an independent `subscriptions/listen` stream per
 *   subscriber and correlate notifications by `io.modelcontextprotocol/subscriptionId`.
 * - Every delivery re-runs `authorizeDelivery()` and rewrites the URI to `downstreamUri`.
 */
export class ResourceSubscriptionManager {
  private readonly subscriptionsById = new Map<string, ManagedSubscription>();
  private readonly subscriptionsBySession = new Map<string, Map<string, ManagedSubscription>>();
  private readonly subscriptionsByServer = new Map<string, Set<ManagedSubscription>>();
  private readonly legacyGroupsByClient = new WeakMap<Client, Map<string, LegacyUpstreamGroup>>();
  private readonly modernSubsByClient = new WeakMap<Client, Map<string, ManagedSubscription>>();
  private readonly modernFallbackByClient = new WeakMap<
    Client,
    Map<string, Set<ManagedSubscription>>
  >();
  private readonly installedNotificationClients = new WeakSet<Client>();
  private readonly serverInfoLookup: (serverName: string) => ServerInfo | undefined;

  constructor(serverInfoLookup: (serverName: string) => ServerInfo | undefined = () => undefined) {
    this.serverInfoLookup = serverInfoLookup;
  }

  getActiveCount(): number {
    return this.subscriptionsById.size;
  }

  getServerSubscriptionCount(serverName: string): number {
    return this.subscriptionsByServer.get(serverName)?.size ?? 0;
  }

  hasSubscription(sessionId: string, downstreamUri: string): boolean {
    return this.subscriptionsBySession.get(sessionId)?.has(downstreamUri) === true;
  }

  async subscribe(request: ResourceSubscriptionRequest): Promise<ResourceSubscriptionHandle> {
    const existing = this.subscriptionsBySession.get(request.sessionId)?.get(request.downstreamUri);
    if (existing && existing.active) {
      // Idempotent duplicate subscribe on the same session and URI.
      const stillAllowed = await existing.authorizeDelivery().catch(() => false);
      if (!stillAllowed) {
        await this.unsubscribeInternal(existing, { notifyRevoked: true });
        throw new Error(`Resource not found: ${request.downstreamUri}`);
      }
      safeCall(request.releaseLease);
      return this.toHandle(existing);
    }

    const client = request.serverInfo.client;
    if (!client) {
      safeCall(request.releaseLease);
      throw new Error(`Upstream client unavailable for resource: ${request.downstreamUri}`);
    }
    if (!supportsResourceSubscribe(client)) {
      safeCall(request.releaseLease);
      throw new ResourceSubscriptionUnsupportedError(
        `Resource subscriptions are not supported for resource: ${request.downstreamUri}`,
      );
    }

    const sub: ManagedSubscription = {
      id: request.id,
      sessionId: request.sessionId,
      serverName: request.serverName,
      downstreamUri: request.downstreamUri,
      upstreamUri: request.upstreamUri,
      protocol: request.protocol,
      downstreamSubscriptionId: request.downstreamSubscriptionId,
      isPersonalRuntime: request.isPersonalRuntime === true,
      acquireOnDemandHold: request.acquireOnDemandHold,
      releaseLease: request.releaseLease,
      requestOptions: request.requestOptions,
      authorizeDelivery: request.authorizeDelivery,
      deliver: request.deliver,
      onRevoked: request.onRevoked,
      active: true,
      bindingGeneration: 0,
    };

    this.indexSubscription(sub);

    try {
      await this.bindToClient(sub, request.serverInfo, client, request.signal);
    } catch (error) {
      await this.unsubscribeInternal(sub, { notifyRevoked: false, sendUnsubscribe: false });
      throw error;
    }

    if (!sub.active || request.signal?.aborted) {
      await this.unsubscribeInternal(sub, { notifyRevoked: false });
      throw new Error(`Resource subscription cancelled: ${request.downstreamUri}`);
    }

    return this.toHandle(sub);
  }

  async unsubscribeBySessionAndUri(sessionId: string, downstreamUri: string): Promise<void> {
    const sub = this.subscriptionsBySession.get(sessionId)?.get(downstreamUri);
    if (!sub) return;
    await this.unsubscribeInternal(sub, { notifyRevoked: false });
  }

  async unsubscribeSession(sessionId: string): Promise<void> {
    const sessionMap = this.subscriptionsBySession.get(sessionId);
    if (!sessionMap) return;
    const subs = [...sessionMap.values()];
    await Promise.all(subs.map((sub) => this.unsubscribeInternal(sub, { notifyRevoked: false })));
  }

  async handleServerClosed(
    serverName: string,
    options: { permanent?: boolean } = {},
  ): Promise<void> {
    const serverSet = this.subscriptionsByServer.get(serverName);
    if (!serverSet || serverSet.size === 0) return;

    const subs = [...serverSet];
    const permanent = options.permanent === true;
    await Promise.all(
      subs.map(async (sub) => {
        if (!permanent && sub.isPersonalRuntime) return;
        this.detachUpstreamBinding(sub, { sendUnsubscribe: false, closeModern: true });
        if (permanent) {
          await this.unsubscribeInternal(sub, {
            notifyRevoked: true,
            sendUnsubscribe: false,
            skipDetach: true,
          });
        }
      }),
    );
  }

  async handleServerConnected(serverInfo: ServerInfo): Promise<void> {
    const client = serverInfo.client;
    if (!client || serverInfo.status !== 'connected') return;

    const serverSet = this.subscriptionsByServer.get(serverInfo.name);
    if (!serverSet || serverSet.size === 0) return;

    const canSubscribe = supportsResourceSubscribe(client);
    const subs = [...serverSet].filter((sub) => sub.active && !sub.isPersonalRuntime);

    await Promise.all(
      subs.map(async (sub) => {
        if (!sub.active) return;
        if (sub.upstreamClient === client) return;
        if (sub.reconnectingForClient === client && sub.reconnectingPromise) {
          await sub.reconnectingPromise;
          return;
        }

        const rebind = (async () => {
          this.detachUpstreamBinding(sub, { sendUnsubscribe: false, closeModern: true });
          const allowed = await sub.authorizeDelivery().catch(() => false);
          if (!sub.active) return;
          if (!allowed || !canSubscribe) {
            await this.unsubscribeInternal(sub, { notifyRevoked: true, sendUnsubscribe: false });
            return;
          }
          if (serverInfo.client !== client || serverInfo.status !== 'connected') return;
          try {
            await this.bindToClient(sub, serverInfo, client);
          } catch (error) {
            logger.warn('Failed to re-subscribe resource after upstream reconnect', {
              serverName: sub.serverName,
              uri: sub.upstreamUri,
              error: summarizeErrorForLogging(error),
            });
            await this.unsubscribeInternal(sub, { notifyRevoked: true, sendUnsubscribe: false });
          }
        })();

        sub.reconnectingForClient = client;
        sub.reconnectingPromise = rebind;
        try {
          await rebind;
        } finally {
          if (sub.reconnectingPromise === rebind) {
            sub.reconnectingPromise = undefined;
            sub.reconnectingForClient = undefined;
          }
        }
      }),
    );
  }

  async reset(): Promise<void> {
    const subs = [...this.subscriptionsById.values()];
    this.subscriptionsById.clear();
    this.subscriptionsBySession.clear();
    this.subscriptionsByServer.clear();
    await Promise.all(
      subs.map(async (sub) => {
        sub.active = false;
        this.detachUpstreamBinding(sub, { sendUnsubscribe: false, closeModern: true });
        safeCall(sub.releaseLease);
        sub.releaseLease = undefined;
        safeCall(sub.onRevoked);
      }),
    );
  }

  private toHandle(sub: ManagedSubscription): ResourceSubscriptionHandle {
    return {
      id: sub.id,
      downstreamUri: sub.downstreamUri,
      upstreamUri: sub.upstreamUri,
      serverName: sub.serverName,
      unsubscribe: () => this.unsubscribeInternal(sub, { notifyRevoked: false }),
      isAuthorized: async () => sub.active && (await sub.authorizeDelivery()) && sub.active,
    };
  }

  private indexSubscription(sub: ManagedSubscription): void {
    this.subscriptionsById.set(sub.id, sub);

    let sessionMap = this.subscriptionsBySession.get(sub.sessionId);
    if (!sessionMap) {
      sessionMap = new Map();
      this.subscriptionsBySession.set(sub.sessionId, sessionMap);
    }
    sessionMap.set(sub.downstreamUri, sub);

    let serverSet = this.subscriptionsByServer.get(sub.serverName);
    if (!serverSet) {
      serverSet = new Set();
      this.subscriptionsByServer.set(sub.serverName, serverSet);
    }
    serverSet.add(sub);
  }

  private unindexSubscription(sub: ManagedSubscription): void {
    this.subscriptionsById.delete(sub.id);

    const sessionMap = this.subscriptionsBySession.get(sub.sessionId);
    if (sessionMap?.get(sub.downstreamUri) === sub) {
      sessionMap.delete(sub.downstreamUri);
      if (sessionMap.size === 0) {
        this.subscriptionsBySession.delete(sub.sessionId);
      }
    }

    const serverSet = this.subscriptionsByServer.get(sub.serverName);
    if (serverSet) {
      serverSet.delete(sub);
      if (serverSet.size === 0) {
        this.subscriptionsByServer.delete(sub.serverName);
      }
    }
  }

  private ensureUpstreamNotificationHandler(client: Client): void {
    if (this.installedNotificationClients.has(client)) return;
    if (typeof client.setNotificationHandler !== 'function') return;

    this.installedNotificationClients.add(client);
    client.setNotificationHandler('notifications/resources/updated', (notification) => {
      void this.handleUpstreamNotification(client, notification);
    });
  }

  private async bindToClient(
    sub: ManagedSubscription,
    serverInfo: ServerInfo,
    client: Client,
    signal?: AbortSignal,
  ): Promise<void> {
    this.ensureUpstreamNotificationHandler(client);
    if (isModernClient(client)) {
      await this.bindToModernClient(sub, serverInfo, client, signal);
    } else {
      await this.bindToLegacyClient(sub, serverInfo, client);
    }
  }

  private async bindToLegacyClient(
    sub: ManagedSubscription,
    serverInfo: ServerInfo,
    client: Client,
  ): Promise<void> {
    let groups = this.legacyGroupsByClient.get(client);
    if (!groups) {
      groups = new Map();
      this.legacyGroupsByClient.set(client, groups);
    }

    let group = groups.get(sub.upstreamUri);
    const generation = ++sub.bindingGeneration;
    sub.upstreamClient = client;
    sub.upstreamEra = 'legacy';

    if (!group) {
      group = {
        client,
        upstreamUri: sub.upstreamUri,
        subscribers: new Set([sub]),
        subscribed: false,
        releaseOnDemand: sub.acquireOnDemandHold?.(serverInfo),
      };
      groups.set(sub.upstreamUri, group);
      const currentGroup = group;
      const subscribePromise = (async () => {
        if (typeof client.subscribeResource !== 'function') {
          throw new ResourceSubscriptionUnsupportedError(
            `Upstream client does not implement resources/subscribe for ${sub.upstreamUri}`,
          );
        }
        await client.subscribeResource({ uri: sub.upstreamUri }, sub.requestOptions);
        currentGroup.subscribed = true;
      })();
      currentGroup.inFlightSubscribe = subscribePromise;

      try {
        await subscribePromise;
      } catch (error) {
        if (groups.get(sub.upstreamUri) === currentGroup) {
          groups.delete(sub.upstreamUri);
        }
        safeCall(currentGroup.releaseOnDemand);
        currentGroup.releaseOnDemand = undefined;
        if (sub.bindingGeneration === generation) {
          sub.upstreamClient = undefined;
          sub.upstreamEra = undefined;
        }
        throw error;
      } finally {
        if (currentGroup.inFlightSubscribe === subscribePromise) {
          currentGroup.inFlightSubscribe = undefined;
        }
      }

      // If all subscribers cancelled while the initial subscribe was in flight, clean up upstream.
      if (currentGroup.subscribers.size === 0) {
        this.teardownLegacyGroup(client, currentGroup, true);
      }
      return;
    }

    group.subscribers.add(sub);
    if (group.inFlightSubscribe) {
      await group.inFlightSubscribe;
    }
    if (!sub.active || sub.bindingGeneration !== generation) {
      group.subscribers.delete(sub);
      if (group.subscribers.size === 0) {
        this.teardownLegacyGroup(client, group, group.subscribed);
      }
    }
  }

  private async bindToModernClient(
    sub: ManagedSubscription,
    serverInfo: ServerInfo,
    client: Client,
    signal?: AbortSignal,
  ): Promise<void> {
    if (typeof client.listen !== 'function') {
      throw new ResourceSubscriptionUnsupportedError(
        `Upstream client does not implement subscriptions/listen for ${sub.upstreamUri}`,
      );
    }

    const generation = ++sub.bindingGeneration;
    const releaseOnDemand = sub.acquireOnDemandHold?.(serverInfo);
    sub.upstreamClient = client;
    sub.upstreamEra = 'modern';
    sub.releaseOnDemand = releaseOnDemand;

    const options: RequestOptions | undefined =
      sub.requestOptions || signal
        ? { ...(sub.requestOptions ?? {}), ...(signal ? { signal } : {}) }
        : undefined;

    let subscription: McpSubscription;
    let subscriptionId: string | undefined;
    try {
      if (client instanceof LegacyMcpClient && typeof client.listenResource === 'function') {
        const result = await client.listenResource(sub.upstreamUri, options);
        subscription = result.subscription;
        subscriptionId = result.subscriptionId;
      } else {
        subscription = await client.listen({ resourceSubscriptions: [sub.upstreamUri] }, options);
      }
    } catch (error) {
      if (sub.bindingGeneration === generation) {
        sub.upstreamClient = undefined;
        sub.upstreamEra = undefined;
        safeCall(sub.releaseOnDemand);
        sub.releaseOnDemand = undefined;
      } else {
        safeCall(releaseOnDemand);
      }
      throw error;
    }

    const honored = subscription.honoredFilter?.resourceSubscriptions;
    if (!Array.isArray(honored) || !honored.includes(sub.upstreamUri)) {
      safeCall(() => subscription.close());
      if (sub.bindingGeneration === generation) {
        sub.upstreamClient = undefined;
        sub.upstreamEra = undefined;
        safeCall(sub.releaseOnDemand);
        sub.releaseOnDemand = undefined;
      }
      throw new ResourceSubscriptionUnsupportedError(
        `Upstream did not honor subscription for resource: ${sub.upstreamUri}`,
      );
    }

    if (!sub.active || sub.bindingGeneration !== generation || signal?.aborted) {
      safeCall(() => subscription.close());
      if (sub.bindingGeneration === generation) {
        safeCall(sub.releaseOnDemand);
        sub.releaseOnDemand = undefined;
        sub.upstreamClient = undefined;
        sub.upstreamEra = undefined;
      }
      return;
    }

    sub.modernSub = subscription;
    sub.upstreamSubscriptionId = subscriptionId;
    if (subscriptionId !== undefined) {
      let modernMap = this.modernSubsByClient.get(client);
      if (!modernMap) {
        modernMap = new Map();
        this.modernSubsByClient.set(client, modernMap);
      }
      modernMap.set(subscriptionId, sub);
    } else {
      let fallbackByUri = this.modernFallbackByClient.get(client);
      if (!fallbackByUri) {
        fallbackByUri = new Map();
        this.modernFallbackByClient.set(client, fallbackByUri);
      }
      let uriSet = fallbackByUri.get(sub.upstreamUri);
      if (!uriSet) {
        uriSet = new Set();
        fallbackByUri.set(sub.upstreamUri, uriSet);
      }
      uriSet.add(sub);
    }

    if (subscription.closed && typeof subscription.closed.then === 'function') {
      void subscription.closed.then((cause) => {
        if (cause === 'local') return;
        if (!sub.active || sub.modernSub !== subscription || sub.upstreamClient !== client) return;
        this.detachUpstreamBinding(sub, { sendUnsubscribe: false, closeModern: false });
        const currentInfo = this.serverInfoLookup(sub.serverName);
        // If the upstream transport dropped or is mid-reconnect, keep the subscription
        // registered so handleServerConnected can re-establish it once ready.
        if (
          !sub.isPersonalRuntime &&
          currentInfo &&
          (currentInfo.client !== client || currentInfo.status !== 'connected')
        ) {
          return;
        }
        void this.unsubscribeInternal(sub, {
          notifyRevoked: true,
          sendUnsubscribe: false,
          skipDetach: true,
        });
      });
    }
  }

  private teardownLegacyGroup(
    client: Client,
    group: LegacyUpstreamGroup,
    sendUnsubscribe: boolean,
  ): void {
    const groups = this.legacyGroupsByClient.get(client);
    if (groups?.get(group.upstreamUri) === group) {
      groups.delete(group.upstreamUri);
    }
    safeCall(group.releaseOnDemand);
    group.releaseOnDemand = undefined;
    if (sendUnsubscribe && group.subscribed && typeof client.unsubscribeResource === 'function') {
      group.subscribed = false;
      void client.unsubscribeResource({ uri: group.upstreamUri }).catch((error) => {
        logger.warn('Failed to unsubscribe upstream resource', {
          uri: group.upstreamUri,
          error: summarizeErrorForLogging(error),
        });
      });
    }
  }

  private detachUpstreamBinding(
    sub: ManagedSubscription,
    options: { sendUnsubscribe: boolean; closeModern: boolean },
  ): void {
    const client = sub.upstreamClient;
    const era = sub.upstreamEra;
    const modernSub = sub.modernSub;
    const upstreamSubId = sub.upstreamSubscriptionId;

    sub.bindingGeneration += 1;
    sub.upstreamClient = undefined;
    sub.upstreamEra = undefined;
    sub.modernSub = undefined;
    sub.upstreamSubscriptionId = undefined;

    if (!client) {
      safeCall(sub.releaseOnDemand);
      sub.releaseOnDemand = undefined;
      return;
    }

    if (era === 'modern') {
      if (upstreamSubId !== undefined) {
        const modernMap = this.modernSubsByClient.get(client);
        if (modernMap?.get(upstreamSubId) === sub) {
          modernMap.delete(upstreamSubId);
        }
      } else {
        const fallbackByUri = this.modernFallbackByClient.get(client);
        const uriSet = fallbackByUri?.get(sub.upstreamUri);
        if (uriSet) {
          uriSet.delete(sub);
          if (uriSet.size === 0) fallbackByUri?.delete(sub.upstreamUri);
        }
      }
      safeCall(sub.releaseOnDemand);
      sub.releaseOnDemand = undefined;
      if (options.closeModern && modernSub) {
        safeCall(() => modernSub.close());
      }
      return;
    }

    const groups = this.legacyGroupsByClient.get(client);
    const group = groups?.get(sub.upstreamUri);
    if (group) {
      group.subscribers.delete(sub);
      if (group.subscribers.size === 0) {
        this.teardownLegacyGroup(client, group, options.sendUnsubscribe && group.subscribed);
      }
    }
  }

  private async unsubscribeInternal(
    sub: ManagedSubscription,
    options: { notifyRevoked: boolean; sendUnsubscribe?: boolean; skipDetach?: boolean },
  ): Promise<void> {
    if (!sub.active && !this.subscriptionsById.has(sub.id)) return;
    sub.active = false;
    this.unindexSubscription(sub);

    if (!options.skipDetach) {
      this.detachUpstreamBinding(sub, {
        sendUnsubscribe: options.sendUnsubscribe ?? true,
        closeModern: true,
      });
    }

    const releaseLease = sub.releaseLease;
    sub.releaseLease = undefined;
    safeCall(releaseLease);

    if (options.notifyRevoked) {
      safeCall(sub.onRevoked);
    }
  }

  private async handleUpstreamNotification(
    client: Client,
    notification: { params?: { uri?: unknown; _meta?: unknown } },
  ): Promise<void> {
    const upstreamUri = notification?.params?.uri;
    if (typeof upstreamUri !== 'string') return;
    const upstreamMeta = notification?.params?._meta;

    if (isModernClient(client)) {
      const upstreamSubId = extractSubscriptionId(upstreamMeta);
      if (upstreamSubId !== undefined) {
        const sub = this.modernSubsByClient.get(client)?.get(String(upstreamSubId));
        if (sub && sub.active && sub.upstreamClient === client && sub.upstreamUri === upstreamUri) {
          await this.deliverIfAuthorized(client, sub, upstreamMeta);
          return;
        }
        if (sub) {
          return;
        }
      }
      const fallbackSet = this.modernFallbackByClient.get(client)?.get(upstreamUri);
      if (!fallbackSet || fallbackSet.size === 0) return;
      await Promise.all(
        [...fallbackSet].map((sub) => this.deliverIfAuthorized(client, sub, upstreamMeta)),
      );
      return;
    }

    const group = this.legacyGroupsByClient.get(client)?.get(upstreamUri);
    if (!group || group.subscribers.size === 0) return;
    await Promise.all(
      [...group.subscribers].map((sub) => this.deliverIfAuthorized(client, sub, upstreamMeta)),
    );
  }

  private async deliverIfAuthorized(
    boundClient: Client,
    sub: ManagedSubscription,
    upstreamMeta: unknown,
  ): Promise<void> {
    if (!sub.active || sub.upstreamClient !== boundClient) return;

    let allowed: boolean;
    try {
      allowed = await sub.authorizeDelivery();
    } catch {
      allowed = false;
    }

    if (!sub.active || sub.upstreamClient !== boundClient) return;

    if (!allowed) {
      await this.unsubscribeInternal(sub, { notifyRevoked: true });
      return;
    }

    const meta = buildDownstreamMeta(upstreamMeta, sub.downstreamSubscriptionId);
    try {
      await sub.deliver({
        downstreamUri: sub.downstreamUri,
        upstreamUri: sub.upstreamUri,
        serverName: sub.serverName,
        meta,
      });
    } catch (error) {
      logger.warn('Failed to deliver resource update notification; cleaning up subscription', {
        serverName: sub.serverName,
        uri: sub.downstreamUri,
        error: summarizeErrorForLogging(error),
      });
      await this.unsubscribeInternal(sub, { notifyRevoked: false });
    }
  }
}
