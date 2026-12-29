import { isDeepStrictEqual } from 'node:util';
import { getNameSeparator } from '../config/index.js';
import { getExposedServerName } from '../utils/mcpRouteNames.js';
import { setTimeout as delay } from 'node:timers/promises';
import { LegacyMcpClient } from '../clients/legacyMcpClient.js';
import type { subscribeResourceForClient } from './mcpService.js';
import {
  resourceEventStream,
  resourceUpdated,
  resourceUpdatedDefinition,
} from './mcpResourceEvents.js';
import { runEventStream, type EventStreamSource } from './mcpEventStreamService.js';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { ProtocolError, type Server } from '@modelcontextprotocol/server';
import { parse as parseDomain } from 'tldts';
import { z } from 'zod';
import { getGroupDao, getServerDao, getSystemConfigDao, getUserDao } from '../dao/index.js';
import type { IGroup, IUser, ServerInfo, UpstreamEventSummary } from '../types/index.js';
import type { McpEventsSettings, McpEventSubscriptionSummary } from '../types/mcpEvents.js';
import { isThisMcpHubInstance } from '../utils/mcpHubIdentity.js';
import { hasPersonalAuthentication } from '../utils/credentialTemplate.js';
import {
  hasConnectionRelevantChange,
  type ServerRecord,
} from '../utils/connectionRelevantConfig.js';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import {
  eventHeaderFields,
  eventParamHeaders,
  mismatchedEventHeader,
  type EventHeaderField,
} from '../utils/mcpEventHeaders.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { logger } from '../utils/logger.js';
import { safeCompare } from '../utils/safeCompare.js';
import { isHostedModeEnabled } from './hostedMode.js';
import {
  maxMcpEventBytes,
  type McpEventCallback,
  type McpEventWebhookHeaders,
  postMcpEventWebhook,
  updateMcpEventCallback,
  verifyMcpEventCallback,
  verifyMcpEventWebhook,
  webhookMessageId,
} from './mcpEventWebhook.js';
import { expandServerConfig } from './serverConfigEnvironment.js';
import { getDataService } from './services.js';
import { UserContextService } from './userContextService.js';

export const EVENTS_EXTENSION_ID = 'io.modelcontextprotocol/events';
const deliveryExtension = 'io.mcphub/events-delivery-authorization';
const chatgptMappedIdPrefix = 'evt_mcphub_';
const maxSubscriptions = 1000;
const maxCatalogPages = 20;

const httpsUrl = z.url({ abort: true }).refine((value) => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
}, 'Expected an HTTPS URL without credentials or fragment');
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const origins = z
  .array(
    httpsUrl.refine((value) => {
      const url = new URL(value);
      if (url.origin !== value) return false;
      if (!url.hostname.includes('*')) return true;
      if (!url.hostname.startsWith('*.')) return false;
      const base = url.hostname.slice(2);
      if (!base.split('.').every((label) => dnsLabel.test(label))) return false;
      const { domain, isIcann, isPrivate } = parseDomain(base, { allowPrivateDomains: true });
      return Boolean(domain && (isIcann || isPrivate));
    }),
  )
  .max(100);

function matchesOrigin(rules: string[], origin: string) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.hostname.includes('*')) return false;
  if (rules.includes(origin)) return true;
  const dot = url.hostname.indexOf('.');
  return (
    dot > 0 &&
    dnsLabel.test(url.hostname.slice(0, dot)) &&
    rules.includes('https://*' + url.host.slice(dot))
  );
}

const settingsSchema = z
  .object({
    enabled: z.boolean(),
    disabledEvents: z
      .array(z.object({ serverId: z.string().min(1), name: z.string().min(1).max(256) }))
      .optional(),
    preserveEventNames: z.boolean().optional(),
    resourceUpdates: z.boolean().default(false),
    authorizationUrl: z.union([z.literal(''), httpsUrl.refine((value) => !new URL(value).search)]),
    serverIds: z.array(z.string().min(1)).max(100),
    relayUrl: z
      .union([
        z.literal(''),
        httpsUrl.refine((value) => {
          const url = new URL(value);
          return !url.search && url.pathname.endsWith('/events/relay');
        }),
      ])
      .default(''),
    streamServerIds: z.array(z.string().min(1)).max(100).default([]),
    bridgeServerIds: z.array(z.string().min(1)).max(100).default([]),
    relayServerIds: z.array(z.string().min(1)).max(100).default([]),
    callbackOrigins: origins,
    chatgptCallbackOrigins: origins.default([]),
    maxTtlMs: z.number().int().min(1000).max(86_400_000),
  })
  .refine(
    (value) =>
      value.chatgptCallbackOrigins.every(
        (origin) =>
          value.callbackOrigins.includes(origin) || matchesOrigin(value.callbackOrigins, origin),
      ),
    'ChatGPT callback origins must also be allowed callback origins',
  )
  .refine(
    (value) => !value.serverIds.some((id) => value.relayServerIds.includes(id)),
    'Choose one Events delivery mode per upstream server',
  )
  .refine(
    (value) =>
      !value.enabled ||
      Boolean(
        (value.serverIds.length ||
          value.relayServerIds.length ||
          value.streamServerIds.length ||
          value.bridgeServerIds.length) &&
          (value.callbackOrigins.length ||
            !(
              value.serverIds.length ||
              value.relayServerIds.length ||
              value.bridgeServerIds.length
            )) &&
          (!value.serverIds.length || value.authorizationUrl) &&
          (!value.relayServerIds.length || value.relayUrl),
      ),
    'Select an Events upstream and configure allowed callback origins for Webhook delivery',
  );

export const defaultMcpEventsSettings: McpEventsSettings = {
  enabled: false,
  resourceUpdates: false,
  authorizationUrl: '',
  serverIds: [],
  relayUrl: '',
  streamServerIds: [],
  bridgeServerIds: [],
  relayServerIds: [],
  callbackOrigins: [],
  chatgptCallbackOrigins: [],
  maxTtlMs: 3_600_000,
};

export const parseMcpEventsSettings = (value: unknown) => settingsSchema.safeParse(value);
export const mcpEventsAvailable = () => !isReplicaMode() && !isHostedModeEnabled();

const getSettings = async () => {
  if (!mcpEventsAvailable()) return undefined;
  const parsed = parseMcpEventsSettings(
    (await getSystemConfigDao().get({ failClosed: true }))?.routing?.events,
  );
  return parsed.success && parsed.data.enabled ? parsed.data : undefined;
};

export interface McpEventsPrincipal {
  id: string;
  user?: IUser;
  allowedServerNames?: readonly string[];
  excludedServerNames?: readonly string[];
}

export interface McpEventsRequestAuthorization {
  principal: McpEventsPrincipal;
  recheck: (groupId: string | undefined) => Promise<McpEventsPrincipal | undefined>;
  headers: Headers;
  headerMismatch?: boolean;
}

interface Subscription extends McpEventSubscriptionSummary {
  serverId: string;
  directIdentity?: EventIdentity;
  upstreamName: string;
  stream?: AbortController;
  ownerId?: string;
  headerFields: EventHeaderField[];
  tokenHash: string;
  check: () => Promise<boolean>;
  cancel: (params: EventIdentity, grantHashes: string[]) => Promise<unknown>;
  relay?: {
    definition: ServerRecord;
    ingress: string;
    upstreamKey: Buffer;
    upstreamId?: string;
    receiver: McpEventCallback;
    chatgpt: boolean;
    deliveredMessages: Set<string>;
  };
}

const subscriptions = new Map<string, Subscription>();
const pendingSubscriptions = new Map<string, Subscription>();
const revokedUntil = new Map<string, number>();
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

const purgeExpired = () => {
  const now = Date.now();
  for (const entries of [subscriptions, pendingSubscriptions]) {
    for (const [id, subscription] of entries) {
      if (subscription.expiresAt <= now) {
        subscription.stream?.abort();
        entries.delete(id);
      }
    }
  }
  for (const [id, expiresAt] of revokedUntil) {
    if (expiresAt <= now) revokedUntil.delete(id);
  }
};
const expirySweep = setInterval(purgeExpired, 60_000);
expirySweep.unref();
const forget = (subscription: Subscription) => {
  subscription.stream?.abort();
  if (subscriptions.get(subscription.id) === subscription) subscriptions.delete(subscription.id);
};

export const invalidateMcpEventGrants = () => {
  for (const entry of [...subscriptions.values(), ...pendingSubscriptions.values()])
    entry.stream?.abort();
  subscriptions.clear();
  pendingSubscriptions.clear();
};
const disabled = (settings: McpEventsSettings, serverId: string, name: string) =>
  settings.disabledEvents?.some((event) => event.serverId === serverId && event.name === name);

let cancellationFailures = 0;
export const getMcpEventCancellationFailures = () => cancellationFailures;

export async function applyMcpEventSettings(
  previous: McpEventsSettings | undefined,
  current: McpEventsSettings,
) {
  const { disabledEvents: _before, ...before } = previous ?? {};
  const { disabledEvents: _after, ...after } = current;
  const resetAll = !isDeepStrictEqual(
    { ...before, preserveEventNames: !!previous?.preserveEventNames },
    { ...after, preserveEventNames: !!after.preserveEventNames },
  );
  const cancellations: Promise<unknown>[] = [];
  for (const entries of [subscriptions, pendingSubscriptions]) {
    for (const [id, grant] of entries) {
      const blocked = disabled(current, grant.serverId, grant.upstreamName);
      if (!resetAll && !blocked) continue;
      entries.delete(id);
      grant.stream?.abort();
      if (blocked && grant.directIdentity) {
        // Target only this grant, even if a replacement is enrolled before cancellation arrives.
        cancellations.push(
          Promise.resolve().then(() => grant.cancel(grant.directIdentity!, [grant.tokenHash])),
        );
      }
    }
  }
  const results = await Promise.allSettled(cancellations);
  cancellationFailures = results.filter((result) => result.status === 'rejected').length;
  if (cancellationFailures)
    logger.warn('MCP Events: failed to cancel %d direct grants', cancellationFailures);
}

export const clearMcpEventSubscriptions = () => {
  invalidateMcpEventGrants();
  revokedUntil.clear();
  cancellationFailures = 0;
};
export const mcpEventOwnerId = (user: IUser) =>
  user.id ? `id:${user.id}` : `name:${user.username}`;
export const revokeMcpEventSubscription = (id: string, user: IUser) => {
  const active = subscriptions.get(id);
  const pending = pendingSubscriptions.get(id);
  const subscription = active ?? pending;
  if (!subscription || !(user.isAdmin || subscription.ownerId === mcpEventOwnerId(user))) return;
  active?.stream?.abort();
  pending?.stream?.abort();
  if (subscription.delivery !== 'push')
    revokedUntil.set(id, Math.max(active?.expiresAt ?? 0, pending?.expiresAt ?? 0));
  subscriptions.delete(id);
  pendingSubscriptions.delete(id);
};
export const listMcpEventSubscriptions = (user: IUser) => {
  purgeExpired();
  return [...subscriptions.values()]
    .filter(({ ownerId }) => user.isAdmin || ownerId === mcpEventOwnerId(user))
    .map(
      ({
        id,
        event,
        group,
        server,
        expiresAt,
        delivery,
        streamStatus,
      }): McpEventSubscriptionSummary => ({
        id,
        event,
        group,
        server,
        expiresAt,
        delivery,
        streamStatus,
      }),
    );
};

export async function authorizeMcpEventDelivery(
  token: string,
): Promise<'allowed' | 'pending' | 'denied'> {
  if (!/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(token)) return 'denied';
  const id = token.slice(0, 64);
  const tokenHash = digest(token);
  const subscription = subscriptions.get(id);
  if (!subscription || !safeCompare(subscription.tokenHash, tokenHash)) {
    const pending = pendingSubscriptions.get(id);
    return pending && pending.expiresAt > Date.now() && safeCompare(pending.tokenHash, tokenHash)
      ? 'pending'
      : 'denied';
  }
  if (subscription.expiresAt <= Date.now() || !(await subscription.check())) {
    forget(subscription);
    return 'denied';
  }
  // Authorization can be revoked or the grant rotated while the live check is in flight.
  return subscriptions.get(id) === subscription && subscription.expiresAt > Date.now()
    ? 'allowed'
    : 'denied';
}

export async function relayMcpEventWebhook(
  route: string,
  raw: Buffer,
  headers: McpEventWebhookHeaders,
): Promise<{ status: number; challenge?: string }> {
  if (!/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(route)) return { status: 410 };
  const id = route.slice(0, 64);
  const active = subscriptions.get(id);
  const pending = pendingSubscriptions.get(id);
  const now = Date.now();
  const candidate = [active, pending].find(
    (subscription) =>
      !subscription?.stream &&
      subscription?.relay?.ingress === route &&
      subscription.expiresAt > now,
  );
  const relay = candidate?.relay;
  if (!candidate || !relay) return { status: 410 };
  const event = verifyMcpEventWebhook(raw, headers, relay.upstreamKey);
  if (!event) return { status: 400 };
  if ('type' in event && event.type === 'verification') {
    return { status: 200, challenge: event.challenge };
  }
  if (candidate !== active) return { status: 503 };
  if (
    headers.subscriptionId !== relay.upstreamId ||
    ('name' in event && event.name !== active.upstreamName)
  ) {
    return { status: 400 };
  }
  return forwardWebhook(active, relay, event, headers.id, raw);
}

async function forwardWebhook(
  active: Subscription,
  relay: NonNullable<Subscription['relay']>,
  event: NonNullable<ReturnType<typeof verifyMcpEventWebhook>>,
  messageKey: string,
  raw: Buffer,
) {
  const id = active.id;
  if (!(await active.check())) {
    forget(active);
    return { status: 410 };
  }
  if (subscriptions.get(id) !== active || active.expiresAt <= Date.now()) return { status: 503 };
  if (relay.deliveredMessages.has(messageKey)) return { status: 204 };
  const terminated = 'type' in event && event.type === 'terminated';
  if (relay.chatgpt && !('eventId' in event)) {
    if (terminated) forget(active);
    return { status: 204 };
  }
  // Message identity is per subscription and stays stable across upstream retries.
  let messageId = `msg_${createHmac('sha256', relay.upstreamKey).update(messageKey).digest('hex')}`;
  let body =
    'name' in event && event.name !== active.event
      ? Buffer.from(JSON.stringify({ ...JSON.parse(raw.toString('utf8')), name: active.event }))
      : raw;
  if (relay.chatgpt && 'eventId' in event) {
    messageId = event.eventId;
    const headerSafe =
      webhookMessageId.safeParse(messageId).success && !messageId.startsWith(chatgptMappedIdPrefix);
    if (!headerSafe || event.cursor === undefined) {
      // ChatGPT uses the occurrence ID as a header. Map incompatible IDs deterministically.
      if (!headerSafe) {
        messageId = `${chatgptMappedIdPrefix}${digest(messageId)}`;
      }
      body = Buffer.from(
        JSON.stringify({
          ...JSON.parse(body.toString('utf8')),
          eventId: messageId,
          cursor: event.cursor ?? null,
        }),
      );
    }
  }
  if (Buffer.byteLength(body) > maxMcpEventBytes) return { status: 413 };
  const response = await postMcpEventWebhook(relay.receiver, messageId, id, body);
  await response.body?.cancel();
  if (response.status === 410) forget(active);
  if (response.status === 410 || response.status === 413) return { status: response.status };
  if (!response.ok) return { status: 503 };
  relay.deliveredMessages.add(messageKey);
  if (relay.deliveredMessages.size > 256) {
    const first = relay.deliveredMessages.values().next().value;
    if (first !== undefined) relay.deliveredMessages.delete(first);
  }
  if (terminated) forget(active);
  return { status: 204 };
}

const listParams = z.object({ cursor: z.string().optional() }).optional();
const eventSchema = z.looseObject({
  name: z.string().min(1).max(256),
  delivery: z.array(z.string()),
  inputSchema: z.record(z.string(), z.unknown()),
  payloadSchema: z.record(z.string(), z.unknown()),
});
const catalogSchema = z.object({ events: z.array(eventSchema), nextCursor: z.string().optional() });
const fields = {
  name: eventSchema.shape.name,
  arguments: z.record(z.string(), z.json()).optional(),
};
const callback = {
  mode: z.literal('webhook'),
  url: httpsUrl.max(2048).refine((value) => !new URL(value).hostname.includes('*')),
};
const subscribeParams = z.object({
  ...fields,
  delivery: z.object({
    ...callback,
    secret: z.string().regex(/^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/),
    cursor: z.string().nullable().optional(),
  }),
  ttlMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
});
const unsubscribeParams = z.object({ ...fields, delivery: z.object(callback) });
const subscribeResult = z.looseObject({
  id: z.string().min(1),
  refreshBefore: z.iso.datetime({ offset: true }).nullable(),
  cursor: z.string().nullable().optional(),
  truncated: z.boolean(),
});
type EventIdentity = z.infer<typeof unsubscribeParams>;

const canonicalJson = (value: z.infer<ReturnType<typeof z.json>>): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
};

const subscriptionId = (groupId: string | string[], principalId: string, params: EventIdentity) =>
  digest(
    canonicalJson([groupId, principalId, params.name, params.arguments ?? {}, params.delivery.url]),
  );

function eventPrefix(group: IGroup, settings: McpEventsSettings, server: string) {
  if (settings.preserveEventNames || group.servers.length < 2) return '';
  const member = group.servers.find((item) => typeof item !== 'string' && item.name === server);
  return (
    getExposedServerName(server, typeof member === 'string' ? undefined : member) +
    getNameSeparator()
  );
}

async function readUpstreamEvents(client: NonNullable<ServerInfo['client']>) {
  const events: z.infer<typeof eventSchema>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxCatalogPages; page += 1) {
    const result = await client.request(
      { method: 'events/list', params: cursor ? { cursor } : {} },
      catalogSchema,
    );
    events.push(...result.events);
    cursor = result.nextCursor;
    if (!cursor) return events;
  }
  throw new ProtocolError(-32603, 'Upstream event catalog exceeds the page limit');
}

export async function readUpstreamEventCatalog(
  client: NonNullable<ServerInfo['client']>,
): Promise<UpstreamEventSummary[]> {
  const seen = new Set<string>();
  const summaries: UpstreamEventSummary[] = [];
  for (const event of await readUpstreamEvents(client)) {
    if (seen.has(event.name)) continue;
    seen.add(event.name);
    summaries.push({
      name: event.name,
      delivery: event.delivery,
      // looseObject keeps unknown keys as-is; only a string description is displayable.
      ...(typeof event.description === 'string' && event.description
        ? { description: event.description }
        : {}),
    });
  }
  return summaries;
}

const resourceSource = (server: ServerInfo) => {
  if (server.requestScoped) return false;
  // Personal capabilities are resolved on the user's leased runtime at subscribe time.
  if (hasPersonalAuthentication(server.config)) return true;
  if (!server.client)
    return server.config?.startOnDemand === true && server.supportsResourceSubscribe === true;
  const capabilities = server.client.getServerCapabilities();
  return !isThisMcpHubInstance(capabilities) && capabilities?.resources?.subscribe === true;
};

export async function discoverMcpEventNames(server: ServerInfo, serverId: string) {
  const config = server.config;
  const client = server.client;
  if (
    !config ||
    config.id !== serverId ||
    config.enabled === false ||
    config.passthroughHeaders?.length ||
    config.perSessionClient ||
    !(await eligibleOwner(config.owner))
  )
    return [];
  const names = new Set<string>();
  if (
    !hasPersonalAuthentication(config) &&
    client?.getProtocolEra() === 'modern' &&
    Object.prototype.hasOwnProperty.call(
      client.getServerCapabilities()?.extensions ?? {},
      EVENTS_EXTENSION_ID,
    )
  ) {
    for (const event of await readUpstreamEvents(client)) names.add(event.name);
  }
  if (resourceSource(server) && (await getSettings())?.resourceUpdates) names.add(resourceUpdated);
  return [...names];
}

function publishedEventName(
  group: IGroup,
  settings: McpEventsSettings,
  server: string,
  name: string,
  resource: boolean,
) {
  // Keep the Hub name reserved even if a resource server is temporarily offline.
  const qualifier =
    settings.resourceUpdates && !resource && name === resourceUpdated
      ? 'upstream' + getNameSeparator()
      : '';
  return eventPrefix(group, settings, server) + qualifier + name;
}

interface EventSource {
  server: ServerInfo;
  upstream: boolean;
  resource: boolean;
}

const catalog = async (
  servers: EventSource[],
  settings: McpEventsSettings,
  group: IGroup,
  includeDisabled = false,
) => {
  const batches = await Promise.all(
    servers.map(async ({ server, upstream, resource }) => {
      const client = server.client;
      const id = server.config!.id!;
      const events = upstream && client ? await readUpstreamEvents(client) : [];
      const definitions = events.map((event) => ({ event, derived: false }));
      if (resource)
        definitions.push({
          event: { ...resourceUpdatedDefinition, delivery: ['push'] },
          derived: true,
        });
      return definitions.flatMap(({ event, derived }) => {
        const headers = eventHeaderFields(event.inputSchema);
        const canStream =
          derived || (client instanceof LegacyMcpClient && event.delivery.includes('push'));
        const native =
          event.delivery.includes('webhook') &&
          (settings.relayServerIds.includes(id) ||
            (settings.serverIds.includes(id) &&
              Object.prototype.hasOwnProperty.call(
                client?.getServerCapabilities()?.extensions ?? {},
                deliveryExtension,
              )));
        const bridge = Boolean(!native && canStream && settings.bridgeServerIds?.includes(id));
        const delivery = [
          ...(canStream && settings.streamServerIds?.includes(id) ? ['push'] : []),
          ...(native || bridge ? ['webhook'] : []),
        ];
        const name = publishedEventName(group, settings, server.name, event.name, derived);
        return headers && delivery.length
          ? [
              {
                event: { ...event, name, delivery },
                upstreamName: event.name,
                server,
                headers,
                bridge,
                derived,
              },
            ]
          : [];
      });
    }),
  );
  const names = new Set<string>();
  const entries = batches.flat();
  for (const entry of entries) {
    if (entry.event.name.length > 256)
      throw new ProtocolError(-32603, 'Qualified event name exceeds 256 characters');
    if (names.has(entry.event.name))
      throw new ProtocolError(-32603, 'Duplicate event name in group');
    names.add(entry.event.name);
  }
  // Reserve disabled names too: cached requests must never silently switch upstream.
  if (includeDisabled) return entries;
  const current = await getSettings();
  return current
    ? entries.filter((entry) => !disabled(current, entry.server.config!.id!, entry.upstreamName))
    : [];
};

const userCanSee = (
  group: IGroup,
  server: NonNullable<ServerInfo['config']>,
  principal: McpEventsPrincipal,
) =>
  UserContextService.getInstance().runWithContext(
    () =>
      canAccessGroupRoute(group, principal.user) &&
      getDataService().filterData([server], principal.user).length > 0,
    principal.user ?? null,
  );

const belongsTo = (group: IGroup, serverName: string) =>
  group.servers?.some((entry) => (typeof entry === 'string' ? entry : entry.name) === serverName);

const eligibleOwner = async (owner?: string) => {
  if (!owner) return true;
  const user = await getUserDao().findByUsername(owner);
  return Boolean(user?.isAdmin && !user.disabled);
};

const deliveryMode = (settings: McpEventsSettings, id: string) =>
  settings.relayServerIds.includes(id)
    ? 'relay'
    : settings.serverIds.includes(id)
      ? 'direct'
      : undefined;

async function liveServer(
  settings: McpEventsSettings,
  group: IGroup,
  runtime: ServerInfo,
  principal: McpEventsPrincipal,
  resource: boolean,
) {
  const definition = await getServerDao().findById(runtime.name);
  if (
    !definition?.id ||
    definition.id !== runtime.config?.id ||
    (!deliveryMode(settings, definition.id) &&
      !settings.streamServerIds?.includes(definition.id) &&
      !settings.bridgeServerIds?.includes(definition.id)) ||
    definition.enabled === false ||
    !belongsTo(group, runtime.name) ||
    (hasPersonalAuthentication(definition) && (!resource || !principal.user)) ||
    definition.passthroughHeaders?.length ||
    definition.perSessionClient ||
    !(await eligibleOwner(definition.owner)) ||
    principal.excludedServerNames?.includes(runtime.name) ||
    (principal.allowedServerNames && !principal.allowedServerNames.includes(runtime.name)) ||
    !userCanSee(group, definition, principal)
  )
    return undefined;
  const expanded = await expandServerConfig(definition);
  return sameUpstream(expanded, runtime.config) ? expanded : undefined;
}

const sameUpstream = (current: ServerRecord, previous: NonNullable<ServerInfo['config']>) =>
  current.owner === previous.owner && !hasConnectionRelevantChange(current, previous);

// A Webhook lease outlives the subscribe request. Publish it only after
// the upstream confirms the stream, keeping any prior lease until then.
function bridgeStream(
  runtime: EventStreamSource,
  subscription: Subscription,
  stream: AbortController,
  relay: NonNullable<Subscription['relay']>,
  previous: Subscription | undefined,
  params: z.infer<typeof subscribeParams>,
) {
  const { id } = subscription;
  const signal = AbortSignal.any([
    stream.signal,
    AbortSignal.timeout(Math.max(1, subscription.expiresAt - Date.now())),
  ]);
  const request = {
    name: subscription.upstreamName,
    arguments: params.arguments,
    maxAgeMs: params.maxAgeMs,
    cursor: params.cursor === undefined ? params.delivery.cursor : params.cursor,
  };
  return new Promise<z.infer<typeof subscribeResult>>((resolve, reject) => {
    let activated = false;
    const authorize = async () =>
      (await subscription.check()) &&
      !signal.aborted &&
      (activated ? subscriptions : pendingSubscriptions).get(id) === subscription;
    void runEventStream(
      runtime,
      request,
      eventParamHeaders(subscription.headerFields, params.arguments),
      signal,
      authorize,
      async (frame) => {
        if (frame.kind === 'active' && !activated) {
          activated = true;
          previous?.stream?.abort();
          subscriptions.set(id, subscription);
          resolve({
            id,
            refreshBefore: new Date(subscription.expiresAt).toISOString(),
            cursor: frame.params.cursor,
            truncated: frame.params.truncated,
          });
          return;
        }
        const event =
          frame.kind === 'event'
            ? frame.params
            : frame.kind === 'terminated'
              ? { type: 'terminated' as const, error: frame.params.error }
              : frame.kind === 'active' && frame.params.truncated && frame.params.cursor !== null
                ? { type: 'gap' as const, cursor: frame.params.cursor }
                : undefined;
        if (!event) return;
        const raw = Buffer.from(JSON.stringify(event));
        const key =
          'eventId' in event ? 'event:' + event.eventId : 'control:' + digest(raw.toString());
        for (let attempt = 0; attempt < 4; attempt++) {
          if (signal.aborted) return;
          const response = await forwardWebhook(subscription, relay, event, key, raw).catch(() => ({
            status: 503,
          }));
          if (response.status === 204) return;
          if (response.status !== 503 || attempt === 3) throw new Error('Event delivery failed');
          await delay(250 * 2 ** attempt, undefined, { signal });
        }
      },
      (status) => {
        subscription.streamStatus = status;
      },
    )
      .catch(() => {
        if (activated && !signal.aborted)
          logger.warn('MCP event stream ended before the Webhook lease expired');
      })
      .finally(() => {
        forget(subscription);
        if (!activated) reject(new Error('Event stream failed to activate'));
      });
  });
}

export async function registerMcpEventHandlers(
  server: Server,
  route: IGroup | null,
  authorization: McpEventsRequestAuthorization,
  candidates: ServerInfo[],
  subscribeResource: typeof subscribeResourceForClient,
  smart: boolean,
) {
  const settings = await getSettings();
  if (!settings || (route && !route.id) || (smart && !settings.resourceUpdates)) return;

  // Smart routes expose only derived events. The bare route has no group to
  // reload. Its live server access is checked by both Events and the resource resolver.
  const group = route ?? { id: '$smart', name: '$smart', servers: candidates.map((s) => s.name) };
  const currentGroup = () => (route ? getGroupDao().findById(route.id) : group);
  const scope = smart ? ['$smart', route?.id ?? ''] : group.id;
  const { principal, recheck } = authorization;
  const checkHeaders = (
    name?: string,
    fields: EventHeaderField[] = [],
    args?: Record<string, unknown>,
    chatgpt = false,
  ) => {
    const mismatch = mismatchedEventHeader(authorization.headers, name, fields, args, chatgpt);
    if (!mismatch) return;
    authorization.headerMismatch = true;
    throw new ProtocolError(-32020, `MCP header does not match the request: ${mismatch}`, {
      mismatch: { header: mismatch },
    });
  };
  const eligible = await Promise.all(
    candidates.map(async (candidate): Promise<EventSource | undefined> => {
      const client = candidate.client;
      const extensions = client?.getServerCapabilities()?.extensions;
      const id = candidate.config?.id;
      if (!id) return;
      const mode = deliveryMode(settings, id);
      const streaming =
        settings.streamServerIds.includes(id) || settings.bridgeServerIds.includes(id);
      const upstream =
        !smart &&
        client?.getProtocolEra?.() === 'modern' &&
        !hasPersonalAuthentication(candidate.config) &&
        Boolean(
          extensions &&
            Object.prototype.hasOwnProperty.call(extensions, EVENTS_EXTENSION_ID) &&
            (streaming ||
              mode === 'relay' ||
              (mode === 'direct' &&
                Object.prototype.hasOwnProperty.call(extensions, deliveryExtension))),
        );
      const resource = settings.resourceUpdates && streaming && resourceSource(candidate);
      if (!(upstream || resource)) return;
      if (!(await liveServer(settings, group, candidate, principal, resource))) return;
      return { server: candidate, upstream, resource };
    }),
  );
  const servers = eligible.filter((entry) => entry !== undefined);

  // Unsubscribe remains available to the owner when a previous upstream disappears.
  server.setRequestHandler('events/unsubscribe', { params: unsubscribeParams }, async (params) => {
    const chatgpt = matchesOrigin(
      settings.chatgptCallbackOrigins,
      new URL(params.delivery.url).origin,
    );
    checkHeaders(params.name, [], params.arguments, chatgpt);
    const id = subscriptionId(scope, principal.id, params);
    const active = subscriptions.get(id);
    const pending = pendingSubscriptions.get(id);
    const subscription = active ?? pending;
    const hasParamHeaders = [...authorization.headers.keys()].some((key) =>
      key.startsWith('mcp-param-'),
    );
    const fields =
      subscription?.headerFields ??
      (params.arguments || hasParamHeaders
        ? (await catalog(servers, settings, group, true)).find(
            ({ event }) => event.name === params.name,
          )?.headers
        : undefined);
    checkHeaders(params.name, fields, params.arguments, chatgpt);
    if (subscription) {
      pending?.stream?.abort();
      pendingSubscriptions.delete(id);
      forget(subscription);
      try {
        await subscription.cancel(
          params,
          [active, pending].flatMap((grant) => (grant ? [grant.tokenHash] : [])),
        );
      } catch {
        // Local revocation takes effect even if the upstream cannot discard its state yet.
      }
    }
    return {};
  });
  if (!servers.length) return;

  server.registerCapabilities({
    ...server.getCapabilities(),
    events: {},
    extensions: {
      ...server.getCapabilities().extensions,
      [EVENTS_EXTENSION_ID]: {},
    },
  } as Parameters<Server['registerCapabilities']>[0]);
  server.setRequestHandler('events/list', { params: listParams }, async (params) => {
    checkHeaders();
    if (params?.cursor) throw new ProtocolError(-32602, 'Unexpected event catalog cursor');
    return { events: (await catalog(servers, settings, group)).map(({ event }) => event) };
  });
  if (servers.some((s) => settings.streamServerIds.includes(s.server.config!.id!))) {
    server.setRequestHandler(
      'events/stream',
      {
        params: z.object({
          ...fields,
          cursor: subscribeParams.shape.cursor,
          maxAgeMs: subscribeParams.shape.maxAgeMs,
          heartbeatMs: z.number().int().positive().optional(),
        }),
      },
      async (params, ctx) => {
        checkHeaders(params.name);
        const entry = (await catalog(servers, settings, group)).find(
          (e) => e.event.name === params.name && e.event.delivery.includes('push'),
        );
        if (!entry || (!entry.derived && !(entry.server.client instanceof LegacyMcpClient)))
          throw new ProtocolError(-32602, 'Unknown streaming event');
        checkHeaders(params.name, entry.headers, params.arguments);
        const definition = await liveServer(
          settings,
          group,
          entry.server,
          principal,
          entry.derived,
        );
        if (!definition) throw new ProtocolError(-32602, 'Upstream connection changed');
        purgeExpired();
        if (subscriptions.size + pendingSubscriptions.size + revokedUntil.size >= maxSubscriptions)
          throw new ProtocolError(-32603, 'Event subscription limit reached');
        const id = randomBytes(32).toString('hex');
        const stream = new AbortController();
        const signal = AbortSignal.any([
          stream.signal,
          ctx.mcpReq.signal,
          AbortSignal.timeout(settings.maxTtlMs),
        ]);
        const check = async () => {
          const [current, liveGroup, user] = await Promise.all([
            getSettings(),
            currentGroup(),
            recheck(route?.id),
          ]);
          if (
            !current?.streamServerIds.includes(definition.id!) ||
            (entry.derived && !current.resourceUpdates) ||
            disabled(current, definition.id!, entry.upstreamName) ||
            !liveGroup ||
            publishedEventName(
              liveGroup,
              current,
              entry.server.name,
              entry.upstreamName,
              entry.derived,
            ) !== params.name ||
            user?.id !== principal.id
          )
            return false;
          const live = await liveServer(current, liveGroup, entry.server, user, entry.derived);
          return Boolean(live && sameUpstream(live, definition)) && !signal.aborted;
        };
        const resource = entry.derived
          ? resourceEventStream(
              subscribeResource,
              { name: entry.server.name, id: definition.id! },
              params.arguments,
              check,
            )
          : undefined;
        const subscription: Subscription = {
          id,
          serverId: definition.id!,
          delivery: 'push',
          streamStatus: 'connecting',
          stream,
          check: resource?.check ?? check,
          ownerId: principal.user && mcpEventOwnerId(principal.user),
          event: params.name,
          upstreamName: entry.upstreamName,
          group: group.name,
          server: entry.server.name,
          expiresAt: Date.now() + settings.maxTtlMs,
          headerFields: entry.headers,
          tokenHash: '',
          cancel: async () => stream.abort(),
        };
        subscriptions.set(id, subscription);
        const _meta = { 'io.modelcontextprotocol/subscriptionId': ctx.mcpReq.id };
        try {
          await runEventStream(
            resource ?? entry.server,
            { ...params, name: entry.upstreamName },
            eventParamHeaders(entry.headers, params.arguments),
            signal,
            subscription.check,
            (frame) =>
              ctx.mcpReq.notify({
                method: 'notifications/events/' + frame.kind,
                params: {
                  ...frame.params,
                  ...(frame.kind === 'event' ? { name: params.name } : {}),
                  _meta,
                },
              }),
            (status) => {
              subscription.streamStatus = status;
            },
          );
          return { _meta };
        } catch {
          if (signal.aborted) return { _meta };
          throw new ProtocolError(-32603, 'Event stream unavailable');
        } finally {
          forget(subscription);
        }
      },
    );
  }
  server.setRequestHandler('events/subscribe', { params: subscribeParams }, async (params) => {
    const callbackOrigin = new URL(params.delivery.url).origin;
    const chatgpt = matchesOrigin(settings.chatgptCallbackOrigins, callbackOrigin);
    checkHeaders(params.name, [], params.arguments, chatgpt);
    if (
      !matchesOrigin(settings.callbackOrigins, callbackOrigin) ||
      Buffer.from(params.delivery.secret.slice(6), 'base64').length > 64
    ) {
      throw new ProtocolError(-32602, 'Callback origin or signing secret is not allowed');
    }
    const entry = (await catalog(servers, settings, group)).find(
      ({ event }) => event.name === params.name,
    );
    if (!entry?.event.delivery.includes('webhook'))
      throw new ProtocolError(-32602, 'Unknown webhook event');
    checkHeaders(params.name, entry.headers, params.arguments, chatgpt);
    const definition = await liveServer(settings, group, entry.server, principal, entry.derived);
    if (!definition) {
      throw new ProtocolError(-32602, 'Upstream connection changed');
    }
    const ttlMs = Math.min(params.ttlMs ?? settings.maxTtlMs, settings.maxTtlMs);
    const id = subscriptionId(scope, principal.id, params);
    const token = `${id}.${randomBytes(32).toString('hex')}`;
    const serverId = definition.id!;
    const mode = deliveryMode(settings, serverId);
    purgeExpired();
    if (revokedUntil.has(id))
      throw new ProtocolError(
        -32602,
        'Subscription was revoked and its previous lease has not expired',
      );
    if (pendingSubscriptions.has(id))
      throw new ProtocolError(-32603, 'Subscription is being updated');
    if (
      !subscriptions.has(id) &&
      new Set([...subscriptions.keys(), ...pendingSubscriptions.keys(), ...revokedUntil.keys()])
        .size >= maxSubscriptions
    ) {
      throw new ProtocolError(-32603, 'Event subscription limit reached');
    }
    const previous = subscriptions.get(id);
    const priorRelay =
      Boolean(previous?.stream) === entry.bridge &&
      previous?.server === entry.server.name &&
      previous.upstreamName === entry.upstreamName &&
      previous.relay?.definition.id === serverId &&
      sameUpstream(definition, previous.relay.definition)
        ? previous.relay
        : undefined;
    const upstreamKey =
      entry.bridge || mode === 'relay' ? (priorRelay?.upstreamKey ?? randomBytes(32)) : undefined;
    const relay = upstreamKey && {
      definition,
      ingress: priorRelay?.ingress ?? `${id}.${randomBytes(32).toString('hex')}`,
      upstreamKey,
      upstreamId: undefined as string | undefined,
      receiver: updateMcpEventCallback(
        params.delivery.url,
        Buffer.from(params.delivery.secret.slice(6), 'base64'),
        priorRelay?.receiver,
      ),
      chatgpt,
      deliveredMessages: priorRelay?.deliveredMessages ?? new Set<string>(),
    };
    const upstreamUrl = !entry.bridge && relay && `${settings.relayUrl}/${relay.ingress}`;
    const subscription: Subscription = {
      id,
      headerFields: entry.headers,
      serverId,
      directIdentity: relay ? undefined : unsubscribeParams.parse(params),
      tokenHash: digest(token),
      ownerId: principal.user && mcpEventOwnerId(principal.user),
      event: params.name,
      upstreamName: entry.upstreamName,
      group: group.name,
      server: entry.server.name,
      expiresAt: Date.now() + ttlMs,
      relay,
      stream: entry.bridge ? new AbortController() : undefined,
      delivery: 'webhook',
      cancel: entry.bridge
        ? async () => {}
        : (cancelParams, grantHashes) =>
            entry.server.client!.request(
              {
                method: 'events/unsubscribe',
                params: upstreamUrl
                  ? {
                      ...cancelParams,
                      name: entry.upstreamName,
                      delivery: { mode: 'webhook', url: upstreamUrl },
                    }
                  : {
                      ...cancelParams,
                      name: entry.upstreamName,
                      _meta: { [deliveryExtension]: { id, grantHashes } },
                    },
              },
              z.object({}),
              { timeout: 5000, headers: eventParamHeaders(entry.headers, cancelParams.arguments) },
            ),
      check: async () => {
        const [current, liveGroup, currentPrincipal] = await Promise.all([
          getSettings(),
          currentGroup(),
          recheck(route?.id),
        ]);
        if (
          !current ||
          (entry.derived && !current.resourceUpdates) ||
          disabled(current, serverId, entry.upstreamName) ||
          (entry.bridge
            ? !current.bridgeServerIds.includes(serverId)
            : deliveryMode(current, serverId) !== mode) ||
          (!entry.bridge &&
            (mode === 'relay'
              ? current.relayUrl !== settings.relayUrl
              : current.authorizationUrl !== settings.authorizationUrl)) ||
          !matchesOrigin(current.callbackOrigins, callbackOrigin) ||
          matchesOrigin(current.chatgptCallbackOrigins, callbackOrigin) !== chatgpt ||
          ttlMs > current.maxTtlMs ||
          !liveGroup ||
          publishedEventName(
            liveGroup,
            current,
            entry.server.name,
            entry.upstreamName,
            entry.derived,
          ) !== params.name ||
          currentPrincipal?.id !== principal.id
        )
          return false;
        const currentDefinition = await liveServer(
          current,
          liveGroup,
          entry.server,
          currentPrincipal,
          entry.derived,
        );
        return Boolean(currentDefinition && sameUpstream(currentDefinition, definition));
      },
    };
    const resource = entry.derived
      ? resourceEventStream(
          subscribeResource,
          { name: entry.server.name, id: serverId },
          params.arguments,
          subscription.check,
          async () => !!relay && (await verifyMcpEventCallback(relay.receiver, id)),
        )
      : undefined;
    if (resource) subscription.check = resource.check;
    pendingSubscriptions.set(id, subscription);
    try {
      if (!(await subscription.check()) || pendingSubscriptions.get(id) !== subscription) {
        throw new ProtocolError(-32603, 'Event subscription is no longer authorized');
      }
      if (relay && !resource && !(await verifyMcpEventCallback(relay.receiver, id))) {
        throw new ProtocolError(-32603, 'Unable to verify downstream event callback');
      }
      if (pendingSubscriptions.get(id) !== subscription) {
        throw new ProtocolError(-32603, 'Event subscription is no longer authorized');
      }
      if (entry.bridge) {
        const client = entry.server.client;
        if (!relay || !subscription.stream || (!resource && !(client instanceof LegacyMcpClient)))
          throw new Error('Event stream unavailable');
        return await bridgeStream(
          resource ?? entry.server,
          subscription,
          subscription.stream,
          relay,
          previous,
          params,
        );
      }
      const result = await entry.server.client!.request(
        {
          method: 'events/subscribe',
          params:
            relay && upstreamUrl
              ? {
                  name: entry.upstreamName,
                  arguments: params.arguments,
                  delivery: {
                    mode: 'webhook',
                    url: upstreamUrl,
                    secret: `whsec_${relay.upstreamKey.toString('base64')}`,
                  },
                  cursor: params.cursor === undefined ? params.delivery.cursor : params.cursor,
                  maxAgeMs: params.maxAgeMs,
                  ttlMs,
                }
              : {
                  ...params,
                  name: entry.upstreamName,
                  ttlMs,
                  _meta: {
                    [deliveryExtension]: {
                      id,
                      url: settings.authorizationUrl,
                      token,
                      expiresAt: new Date(subscription.expiresAt).toISOString(),
                    },
                  },
                },
        },
        subscribeResult,
        { timeout: 10_000, headers: eventParamHeaders(entry.headers, params.arguments) },
      );
      const upstreamExpiry =
        result.refreshBefore === null ? Infinity : Date.parse(result.refreshBefore);
      const granted = relay ? Math.min(upstreamExpiry, subscription.expiresAt) : upstreamExpiry;
      if (
        !(granted > Date.now() && granted <= subscription.expiresAt) ||
        pendingSubscriptions.get(id) !== subscription ||
        !(await subscription.check()) ||
        pendingSubscriptions.get(id) !== subscription ||
        granted <= Date.now()
      ) {
        throw new ProtocolError(
          -32603,
          'Upstream did not grant an authorized subscription within its TTL',
        );
      }
      subscription.expiresAt = granted;
      if (relay) relay.upstreamId = result.id;
      previous?.stream?.abort();
      subscriptions.set(id, subscription);
      return relay
        ? {
            ...result,
            id,
            refreshBefore: new Date(granted).toISOString(),
            cursor: result.cursor ?? null,
          }
        : result;
    } catch {
      throw new ProtocolError(-32603, 'Unable to activate upstream event subscription');
    } finally {
      if (pendingSubscriptions.get(id) === subscription) pendingSubscriptions.delete(id);
    }
  });
}
