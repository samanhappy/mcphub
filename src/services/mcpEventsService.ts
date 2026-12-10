import { createHash, randomBytes } from 'node:crypto';
import { ProtocolError, type Server } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { getGroupDao, getServerDao, getSystemConfigDao, getUserDao } from '../dao/index.js';
import type { IGroup, IUser, ServerInfo } from '../types/index.js';
import type { McpEventsSettings, McpEventSubscriptionSummary } from '../types/mcpEvents.js';
import { hasPersonalAuthentication } from '../utils/credentialTemplate.js';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { safeCompare } from '../utils/safeCompare.js';
import { isHostedModeEnabled } from './hostedMode.js';
import { getDataService } from './services.js';
import { UserContextService } from './userContextService.js';

const eventsExtension = 'io.modelcontextprotocol/events';
const deliveryExtension = 'io.mcphub/events-delivery-authorization';
const maxSubscriptions = 1000;
const maxCatalogPages = 20;

const httpsUrl = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
}, 'Expected an HTTPS URL without credentials or fragment');

const settingsSchema = z
  .object({
    enabled: z.boolean(),
    authorizationUrl: z.union([z.literal(''), httpsUrl.refine((value) => !new URL(value).search)]),
    serverIds: z.array(z.string().min(1)).max(100),
    callbackOrigins: z.array(httpsUrl.refine((value) => new URL(value).origin === value)).max(100),
    maxTtlMs: z.number().int().min(1000).max(86_400_000),
  })
  .refine(
    (value) =>
      !value.enabled ||
      Boolean(value.authorizationUrl && value.serverIds.length && value.callbackOrigins.length),
    'Enabled Events require an authorization URL, trusted servers, and callback origins',
  );

export const defaultMcpEventsSettings: McpEventsSettings = {
  enabled: false,
  authorizationUrl: '',
  serverIds: [],
  callbackOrigins: [],
  maxTtlMs: 3_600_000,
};

export const parseMcpEventsSettings = (value: unknown) => settingsSchema.safeParse(value);
export const mcpEventsAvailable = () => !isReplicaMode() && !isHostedModeEnabled();

const getSettings = async () => {
  if (!mcpEventsAvailable()) return undefined;
  const parsed = parseMcpEventsSettings((await getSystemConfigDao().get())?.routing?.events);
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
  recheck: (groupId: string) => Promise<McpEventsPrincipal | undefined>;
}

interface Subscription extends McpEventSubscriptionSummary {
  ownerId?: string;
  tokenHash: string;
  active: boolean;
  check: () => Promise<boolean>;
  cancel: (params: EventIdentity) => Promise<unknown>;
}

const subscriptions = new Map<string, Subscription>();
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

const purgeExpired = () => {
  for (const [id, subscription] of subscriptions) {
    if (subscription.expiresAt <= Date.now()) subscriptions.delete(id);
  }
};
const expirySweep = setInterval(purgeExpired, 60_000);
expirySweep.unref();
const forget = (subscription: Subscription) => {
  if (subscriptions.get(subscription.id) === subscription) subscriptions.delete(subscription.id);
};

export const clearMcpEventSubscriptions = () => subscriptions.clear();
export const mcpEventOwnerId = (user: IUser) =>
  user.id ? `id:${user.id}` : `name:${user.username}`;
export const revokeMcpEventSubscription = (id: string, user: IUser) => {
  const subscription = subscriptions.get(id);
  if (subscription && (user.isAdmin || subscription.ownerId === mcpEventOwnerId(user)))
    forget(subscription);
};
export const listMcpEventSubscriptions = (user: IUser) => {
  purgeExpired();
  return [...subscriptions.values()]
    .filter(({ active, ownerId }) => active && (user.isAdmin || ownerId === mcpEventOwnerId(user)))
    .map(
      ({ id, event, group, server, expiresAt }): McpEventSubscriptionSummary => ({
        id,
        event,
        group,
        server,
        expiresAt,
      }),
    );
};

export async function authorizeMcpEventDelivery(token: string): Promise<boolean> {
  if (!/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(token)) return false;
  const subscription = subscriptions.get(token.slice(0, 64));
  if (!subscription?.active || !safeCompare(subscription.tokenHash, digest(token))) return false;
  if (subscription.expiresAt <= Date.now() || !(await subscription.check())) {
    forget(subscription);
    return false;
  }
  // Authorization can be revoked or the grant rotated while the live check is in flight.
  return subscriptions.get(subscription.id) === subscription && subscription.expiresAt > Date.now();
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
const callback = { mode: z.literal('webhook'), url: httpsUrl.max(2048) };
const subscribeParams = z.object({
  ...fields,
  delivery: z.object({
    ...callback,
    secret: z.string().regex(/^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/),
    cursor: z.string().nullable().optional(),
  }),
  ttlMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
});
const unsubscribeParams = z.object({ ...fields, delivery: z.object(callback) });
const subscribeResult = z.looseObject({
  id: z.string().min(1),
  refreshBefore: z.iso.datetime({ offset: true }),
  cursor: z.string().nullable(),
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

const subscriptionId = (groupId: string, principalId: string, params: EventIdentity) =>
  digest(
    canonicalJson([groupId, principalId, params.name, params.arguments ?? {}, params.delivery.url]),
  );

const catalog = async (servers: ServerInfo[]) => {
  const batches = await Promise.all(
    servers.map(async (server) => {
      const client = server.client!;
      const events: z.infer<typeof eventSchema>[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < maxCatalogPages; page += 1) {
        const result = await client.request(
          { method: 'events/list', params: cursor ? { cursor } : {} },
          catalogSchema,
        );
        events.push(...result.events.filter((event) => event.delivery.includes('webhook')));
        cursor = result.nextCursor;
        if (!cursor)
          return events.map((event) => ({ event: { ...event, delivery: ['webhook'] }, server }));
      }
      throw new ProtocolError(-32603, 'Upstream event catalog exceeds the page limit');
    }),
  );
  const names = new Set<string>();
  return batches.flat().map((entry) => {
    if (names.has(entry.event.name))
      throw new ProtocolError(-32603, 'Duplicate webhook event name in group');
    names.add(entry.event.name);
    return entry;
  });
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

async function liveServer(
  settings: McpEventsSettings,
  group: IGroup,
  runtime: ServerInfo,
  principal: McpEventsPrincipal,
) {
  const definition = await getServerDao().findById(runtime.name);
  if (
    !definition?.id ||
    definition.id !== runtime.config?.id ||
    !settings.serverIds.includes(definition.id) ||
    definition.enabled === false ||
    definition.url !== runtime.config.url ||
    !belongsTo(group, runtime.name) ||
    hasPersonalAuthentication(definition) ||
    definition.passthroughHeaders?.length ||
    definition.perSessionClient ||
    !(await eligibleOwner(definition.owner)) ||
    principal.excludedServerNames?.includes(runtime.name) ||
    (principal.allowedServerNames && !principal.allowedServerNames.includes(runtime.name)) ||
    !userCanSee(group, definition, principal)
  )
    return undefined;
  return definition;
}

export async function registerMcpEventHandlers(
  server: Server,
  group: IGroup,
  authorization: McpEventsRequestAuthorization,
  candidates: ServerInfo[],
) {
  const settings = await getSettings();
  if (!settings || !group.id) return;

  const { principal, recheck } = authorization;
  const eligible = await Promise.all(
    candidates
      .filter((candidate) => {
        const client = candidate.client;
        const extensions = client?.getServerCapabilities()?.extensions;
        return (
          client?.getProtocolEra() === 'modern' &&
          Boolean(
            extensions &&
              Object.prototype.hasOwnProperty.call(extensions, eventsExtension) &&
              Object.prototype.hasOwnProperty.call(extensions, deliveryExtension),
          )
        );
      })
      .map(async (candidate) => ({
        candidate,
        definition: await liveServer(settings, group, candidate, principal),
      })),
  );
  const servers = eligible.filter(({ definition }) => definition).map(({ candidate }) => candidate);

  // Unsubscribe remains available to the owner when a previous upstream disappears.
  server.setRequestHandler('events/unsubscribe', { params: unsubscribeParams }, async (params) => {
    const id = subscriptionId(group.id, principal.id, params);
    const subscription = subscriptions.get(id);
    if (subscription) {
      forget(subscription);
      try {
        await subscription.cancel(params);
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
      [eventsExtension]: {},
    },
  } as Parameters<Server['registerCapabilities']>[0]);
  server.setRequestHandler('events/list', { params: listParams }, async (params) => {
    if (params?.cursor) throw new ProtocolError(-32602, 'Unexpected event catalog cursor');
    return { events: (await catalog(servers)).map(({ event }) => event) };
  });
  server.setRequestHandler('events/subscribe', { params: subscribeParams }, async (params) => {
    const callbackOrigin = new URL(params.delivery.url).origin;
    if (
      !settings.callbackOrigins.includes(callbackOrigin) ||
      Buffer.from(params.delivery.secret.slice(6), 'base64').length > 64
    ) {
      throw new ProtocolError(-32602, 'Callback origin or signing secret is not allowed');
    }
    const entry = (await catalog(servers)).find(({ event }) => event.name === params.name);
    if (!entry) throw new ProtocolError(-32602, 'Unknown webhook event');
    const ttlMs = Math.min(params.ttlMs ?? settings.maxTtlMs, settings.maxTtlMs);
    const id = subscriptionId(group.id, principal.id, params);
    const token = `${id}.${randomBytes(32).toString('hex')}`;
    purgeExpired();
    if (subscriptions.get(id)?.active === false)
      throw new ProtocolError(-32603, 'Subscription is being updated');
    if (!subscriptions.has(id) && subscriptions.size >= maxSubscriptions) {
      throw new ProtocolError(-32603, 'Event subscription limit reached');
    }
    const subscription: Subscription = {
      id,
      tokenHash: digest(token),
      active: false,
      ownerId: principal.user && mcpEventOwnerId(principal.user),
      event: params.name,
      group: group.name,
      server: entry.server.name,
      expiresAt: Date.now() + ttlMs,
      cancel: (cancelParams) =>
        entry.server.client!.request(
          {
            method: 'events/unsubscribe',
            params: { ...cancelParams, _meta: { [deliveryExtension]: { id } } },
          },
          z.object({}),
          { timeout: 5000 },
        ),
      check: async () => {
        const [current, liveGroup, currentPrincipal] = await Promise.all([
          getSettings(),
          getGroupDao().findById(group.id),
          recheck(group.id),
        ]);
        return Boolean(
          current &&
            current.authorizationUrl === settings.authorizationUrl &&
            current.callbackOrigins.includes(callbackOrigin) &&
            ttlMs <= current.maxTtlMs &&
            liveGroup &&
            currentPrincipal?.id === principal.id &&
            (await liveServer(current, liveGroup, entry.server, currentPrincipal)),
        );
      },
    };
    subscriptions.set(id, subscription);
    try {
      if (!(await subscription.check()) || subscriptions.get(id) !== subscription) {
        throw new ProtocolError(-32603, 'Event subscription is no longer authorized');
      }
      const result = await entry.server.client!.request(
        {
          method: 'events/subscribe',
          params: {
            ...params,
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
        { timeout: 10_000 },
      );
      const granted = Date.parse(result.refreshBefore);
      if (
        !(granted > Date.now() && granted <= subscription.expiresAt) ||
        subscriptions.get(id) !== subscription ||
        !(await subscription.check()) ||
        subscriptions.get(id) !== subscription ||
        granted <= Date.now()
      ) {
        throw new ProtocolError(
          -32603,
          'Upstream did not grant an authorized subscription within its TTL',
        );
      }
      subscription.expiresAt = granted;
      subscription.active = true;
      return result;
    } catch {
      forget(subscription);
      throw new ProtocolError(-32603, 'Unable to activate upstream event subscription');
    }
  });
}
