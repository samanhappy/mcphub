import type { ServerInfo } from '../../src/types/index.js';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type * as undici from 'undici';
import { createMcpHandler, McpError, Server } from '@modelcontextprotocol/server';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { LegacyMcpClient } from '../../src/clients/legacyMcpClient.js';
import {
  checkMcpEventDelivery,
  deleteMcpEventSubscription,
  getMcpEventsManagement,
  updateMcpEventsSettings,
  receiveMcpEventRelay,
} from '../../src/controllers/mcpEventsController.js';
import {
  parseMcpEventsSettings,
  defaultMcpEventsSettings,
  clearMcpEventSubscriptions,
} from '../../src/services/mcpEventsService.js';
import { z } from 'zod';
import { clearSettingsCache } from '../../src/config/index.js';
import {
  getBearerKeyDao,
  getGroupDao,
  getServerDao,
  getSystemConfigDao,
  JsonFileDaoFactory,
  setDaoFactory,
} from '../../src/dao/DaoFactory.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { revokeToken, saveToken } from '../../src/models/OAuth.js';
import * as mcpService from '../../src/services/mcpService.js';
import { PrincipalRuntimeService } from '../../src/services/principalRuntimeService.js';
import { initOAuthServer } from '../../src/services/oauthServerService.js';
import { closeModernMcpHandler, handleMcpPostRequest } from '../../src/services/sseService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import type { McpSettings } from '../../src/types/index.js';
import { withMcpEventNameHeader } from '../../src/utils/mcpEventHeaders.js';
import {
  mcpConnectionRateLimiter,
  mcpEventDeliveryRateLimiter,
} from '../../src/utils/rateLimit.js';
import { getUserSessionVersion } from '../../src/utils/userSession.js';

jest.mock('openid-client', () => ({}));

const version = '2026-07-28';
const eventName = 'prototype.message.received';
const keyId = 'events-prototype-key';
const bearer = randomBytes(32).toString('hex');
const secret = randomBytes(32);
const group = 'events-prototype';
const serverName = 'synthetic-events';
const serverId = 'e39308a1-4189-4dd4-bcdd-2ebcac86d29d';
const oauthUser = { username: 'events-subscriber', password: 'fixture-password' };
const callbackAddress = 'https://receiver.example.org/callback';
const authorizationAddress = 'https://hub.example.test/events/authorize';
const relayAddress = 'https://hub.example.test/events/relay';
const relayReceiver = 'https://93.184.216.34/callback';
const upstreamAddress = 'https://upstream.example.test/mcp';
const upstreamAuth = 'Bearer synthetic-upstream-credential';
const grantExtension = 'io.mcphub/events-delivery-authorization';
const grantSchema = z.object({
  id: z.string(),
  url: z.literal(authorizationAddress),
  token: z.string(),
  expiresAt: z.iso.datetime(),
});

const rpc = (
  url: string,
  method: string,
  params: { name?: string; arguments?: Record<string, unknown>; [key: string]: unknown } = {},
  token?: string,
  headerOverrides: Record<string, string | null> = {},
) => {
  const headers = new Headers({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-method': method,
    'mcp-protocol-version': version,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(params.name ? { 'mcp-name': params.name } : {}),
    ...(typeof params.arguments?.region === 'string'
      ? { 'mcp-param-region': encodeFixtureHeader(params.arguments.region) }
      : {}),
  });
  for (const [name, value] of Object.entries(headerOverrides)) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
    signal: AbortSignal.timeout(3000),
  });
};

const encodeFixtureHeader = (value: string) =>
  /^[ -~]*$/.test(value) ? value : `=?base64?${Buffer.from(value).toString('base64')}?=`;

const signature = (id: string, timestamp: string, body: string, key: Buffer) =>
  `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;

const subscribeParams = z.object({
  name: z.literal(eventName),
  delivery: z.object({
    mode: z.literal('webhook'),
    url: z.string(),
    secret: z.string().regex(/^whsec_[A-Za-z0-9+/]+=*$/),
  }),
});
const listSchema = { params: z.object({}).optional() };
const extension = 'io.modelcontextprotocol/events';
const capabilities = { events: {}, extensions: { [extension]: {} } };
const eventDefinition = {
  name: eventName,
  delivery: ['webhook'],
  inputSchema: {
    type: 'object',
    properties: { region: { type: 'string', 'x-mcp-header': 'Region' } },
  },
  payloadSchema: {
    type: 'object',
    required: ['message'],
    properties: { message: { type: 'string' } },
  },
};

type SyntheticEvent = {
  eventId: string;
  name: typeof eventName;
  timestamp: string;
  data: { message: string };
  cursor?: null;
};

// The test resolves its fixed HTTPS addresses to isolated loopback listeners.
function makeUpstream(
  callbackUrl: string,
  isAuthorized: (token: string) => Promise<boolean>,
  beforeGrant?: (token: string) => Promise<void>,
  beforeCancel?: () => Promise<void>,
  relayBase?: string,
) {
  let subscription: { key: Buffer; expiresAt: number; token?: string; url: string } | undefined;
  const pendingRetries = new Map<string, { event: SyntheticEvent; messageId: string }>();
  const subscriptionId = 'prototype-subscription';
  const post = (url: string, body: object, id: string, key: Buffer) => {
    const json = JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    return fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': timestamp,
        'webhook-signature': signature(id, timestamp, json, key),
        'x-mcp-subscription-id': subscriptionId,
      },
      body: json,
      signal: AbortSignal.timeout(3000),
    });
  };

  const handler = createMcpHandler(
    async () => {
      const server = new Server(
        { name: 'synthetic-events', version: '1.0.0' },
        {
          capabilities: {
            extensions: relayBase ? { [extension]: {} } : { [extension]: {}, [grantExtension]: {} },
          },
        },
      );
      server.setRequestHandler('events/list', listSchema, async () => ({
        events: [eventDefinition],
      }));
      server.setRequestHandler(
        'events/unsubscribe',
        {
          params: z.object({
            delivery: z.object({ url: z.string() }),
            _meta: z
              .object({
                [grantExtension]: z.object({ grantHashes: z.array(z.string()) }).optional(),
              })
              .optional(),
          }),
        },
        async (params) => {
          await beforeCancel?.();
          if (subscription) {
            const match = subscription.token
              ? params._meta?.[grantExtension]?.grantHashes.includes(
                  createHash('sha256').update(subscription.token).digest('hex'),
                )
              : subscription.url === `${relayBase}${new URL(params.delivery.url).pathname}`;
            if (match) subscription = undefined;
          }
          return {};
        },
      );
      server.setRequestHandler(
        'events/subscribe',
        {
          params: subscribeParams.extend({
            _meta: z.object({ [grantExtension]: grantSchema.optional() }).optional(),
            ttlMs: z.number().optional(),
            cursor: z.string().nullable().optional(),
          }),
        },
        async (params) => {
          const grant = params._meta?.[grantExtension];
          const url = relayBase
            ? `${relayBase}${new URL(params.delivery.url).pathname}`
            : callbackUrl;
          if (
            relayBase
              ? grant || !params.delivery.url.startsWith(`${relayAddress}/`)
              : !grant || params.delivery.url !== callbackAddress
          ) {
            throw new McpError(-32602, 'Unexpected upstream subscription contract');
          }
          const key = Buffer.from(params.delivery.secret.slice('whsec_'.length), 'base64');
          if (key.length < 24 || key.length > 64) throw new McpError(-32602, 'Invalid secret');
          if (relayBase && key.equals(secret))
            throw new McpError(-32602, 'Subscriber secret leaked');
          if (relayBase) await beforeGrant?.(params.delivery.url);
          const challenge = randomBytes(24).toString('hex');
          const response = await post(url, { type: 'verification', challenge }, challenge, key);
          if (!response.ok || (await response.json()).challenge !== challenge) {
            throw new McpError(-32602, 'Callback verification failed');
          }
          if (grant) await beforeGrant?.(grant.token);
          const expiresAt = grant
            ? Date.parse(grant.expiresAt)
            : Date.now() + (params.ttlMs ?? 60_000);
          subscription = { key, expiresAt, token: grant?.token, url };
          return {
            id: subscriptionId,
            refreshBefore: new Date(expiresAt).toISOString(),
            ...(!relayBase || params.cursor !== undefined ? { cursor: params.cursor ?? null } : {}),
            truncated: false,
          };
        },
      );
      return server;
    },
    { legacy: 'reject' },
  );

  const deliver = async (event: SyntheticEvent, messageId = randomBytes(24).toString('hex')) => {
    const active = subscription;
    if (!active) return 'inactive';
    if (active.expiresAt <= Date.now() || (active.token && !(await isAuthorized(active.token)))) {
      if (subscription === active) {
        subscription = undefined;
        pendingRetries.clear();
      }
      return 'revoked';
    }
    if (subscription !== active) return 'inactive';

    const response = await post(active.url, event, messageId, active.key);
    await response.text();
    if (response.status === 503 && subscription === active) {
      pendingRetries.set(event.eventId, { event, messageId });
      return 'queued';
    }
    if (response.status === 410) return 'revoked';
    if (!response.ok) throw new Error(`Webhook delivery failed: ${response.status}`);
    return 'delivered';
  };

  return {
    handler,
    get signingKey() {
      return subscription?.key;
    },
    get callbackUrl() {
      return subscription?.url;
    },
    publish: (eventId: string) =>
      deliver({
        eventId,
        name: eventName,
        timestamp: new Date().toISOString(),
        data: { message: 'Synthetic message' },
        ...(!relayBase && { cursor: null }),
      }),
    async retry(eventId: string) {
      const queued = pendingRetries.get(eventId);
      if (!queued) return 'inactive';
      pendingRetries.delete(eventId);
      return deliver(queued.event, queued.messageId);
    },
  };
}

describe('MCPHub direct delivery prototype', () => {
  const originalPath = process.env.MCPHUB_SETTING_PATH;
  const listeners: HttpServer[] = [];
  let secondClient: LegacyMcpClient | undefined;
  let upstreamClient: LegacyMcpClient | undefined;
  const upstreamHandlers: ReturnType<typeof createMcpHandler>[] = [];
  let directory: string;

  const listen = async (app: express.Express) => {
    const server = await new Promise<HttpServer>((resolve, reject) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      listener.once('error', reject);
    });
    listeners.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'mcphub-events-prototype-'));
    process.env.MCPHUB_SETTING_PATH = join(directory, 'mcp_settings.json');
    const settings: McpSettings = {
      mcpServers: {
        [serverName]: {
          id: serverId,
          type: 'streamable-http',
          url: '${EVENTS_FIXTURE_URL}',
          headers: { Authorization: '${EVENTS_FIXTURE_AUTH}' },
          env: { EVENTS_FIXTURE_URL: upstreamAddress, EVENTS_FIXTURE_AUTH: upstreamAuth },
          visibility: 'public',
        },
      },
      users: [oauthUser],
      groups: [{ id: group, name: group, servers: [serverName], owner: 'admin' }],
      bearerKeys: [
        { id: keyId, name: keyId, token: bearer, kind: 'system', enabled: true, accessType: 'all' },
      ],
      systemConfig: {
        routing: {
          enableBearerAuth: true,
          enableGroupNameRoute: true,
          events: {
            enabled: true,
            serverIds: [serverId],
            authorizationUrl: authorizationAddress,
            relayUrl: '',
            relayServerIds: [],
            callbackOrigins: [new URL(callbackAddress).origin],
            chatgptCallbackOrigins: [],
            maxTtlMs: 60_000,
          },
        },
      },
    };
    settings.mcpServers!.second = {
      ...settings.mcpServers![serverName],
      id: 'e39308a1-4189-4dd4-bcdd-2ebcac86d29e',
    };
    writeFileSync(process.env.MCPHUB_SETTING_PATH, JSON.stringify(settings));
    clearSettingsCache();
    setDaoFactory(new JsonFileDaoFactory());
  });

  afterEach(async () => {
    await initOAuthServer({ oauthServer: { enabled: false } });
    clearMcpEventSubscriptions();
    mcpService.setServerInfosForTest([]);
    await secondClient?.close();
    secondClient = undefined;
    await upstreamClient?.close();
    upstreamClient = undefined;
    await Promise.all(upstreamHandlers.splice(0).map((handler) => handler.close()));
    await closeModernMcpHandler();
    await Promise.all(
      listeners
        .splice(0)
        .map((listener) => new Promise<void>((resolve) => listener.close(() => resolve()))),
    );
    jest.restoreAllMocks();
    if (originalPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
    else process.env.MCPHUB_SETTING_PATH = originalPath;
    clearSettingsCache();
    rmSync(directory, { recursive: true, force: true });
  });

  const startPrototype = async (
    receive: (
      event: SyntheticEvent & { subscriptionId?: string; webhookId?: string },
    ) => number | Promise<number>,
    beforeGrant?: (token: string) => Promise<void>,
    beforeCancel?: () => Promise<void>,
    relay: boolean | 'chatgpt' | 'stream' | 'webhook' = false,
  ) => {
    const usesStream = relay === 'stream' || relay === 'webhook';
    const receiver = express();
    receiver.post('/callback', express.text({ type: 'application/json' }), async (req, res) => {
      const id = req.get('webhook-id') ?? '';
      const stamp = req.get('webhook-timestamp') ?? '';
      if (
        !id ||
        !stamp ||
        req.get('webhook-signature') !== signature(id, stamp, req.body, secret)
      ) {
        res.sendStatus(401);
        return;
      }
      const body = JSON.parse(req.body);
      if (body.type === 'verification') {
        res.json({ challenge: body.challenge });
        return;
      }
      res.sendStatus(
        await receive({
          ...body,
          subscriptionId: req.get('x-mcp-subscription-id'),
          webhookId: id,
        }),
      );
    });
    const callbackUrl = `${await listen(receiver)}/callback`;
    if (relay) {
      const dao = getSystemConfigDao();
      const config = await dao.get();
      await dao.update({
        routing: {
          ...config.routing,
          events: {
            ...config.routing!.events!,
            authorizationUrl: '',
            serverIds: [],
            relayUrl: usesStream ? '' : relayAddress,
            relayServerIds: usesStream ? [] : [serverId],
            streamServerIds: relay === 'stream' ? [serverId] : [],
            bridgeServerIds: usesStream ? [serverId] : [],
            callbackOrigins: [new URL(relayReceiver).origin, 'https://127.0.0.1'],
            chatgptCallbackOrigins: relay === 'chatgpt' ? [new URL(relayReceiver).origin] : [],
          },
        },
      });
      const http = jest.requireActual<typeof undici>('undici');
      const send = http.fetch;
      jest.spyOn(http, 'fetch').mockImplementation((url, options) => {
        const destination = new URL(String(url));
        expect(destination.origin + destination.pathname).toBe(relayReceiver);
        expect(options?.redirect).toBe('error');
        expect(options?.dispatcher).toBeDefined();
        return send(callbackUrl, { ...options, dispatcher: undefined });
      });
    }

    const hub = express();
    hub.post(
      '/events/relay/:relay',
      mcpEventDeliveryRateLimiter,
      express.raw({ type: 'application/json', limit: '256kb' }),
      receiveMcpEventRelay,
    );
    hub.use(express.json());
    hub.post('/events/authorize', mcpEventDeliveryRateLimiter, checkMcpEventDelivery);
    hub.post(
      '/mcp/:group',
      mcpConnectionRateLimiter,
      sseUserContextMiddleware,
      handleMcpPostRequest,
    );
    hub.use('/management', (req, _res, next) => {
      UserContextService.getInstance().runWithContext(next, {
        username: 'events-test-user',
        password: '',
        isAdmin: req.get('x-test-admin') === 'true',
      });
    });
    hub.put('/management', updateMcpEventsSettings);
    hub.get('/management', getMcpEventsManagement);
    hub.delete('/management/:id', deleteMcpEventSubscription);
    const baseUrl = await listen(hub);
    const hubUrl = `${baseUrl}/mcp/${group}`;
    const deliveryStatus = async (token: string) => {
      const check = await fetch(`${baseUrl}/events/authorize`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      });
      await check.text();
      return check.status;
    };
    const startSource = async () => {
      const upstream = makeUpstream(
        callbackUrl,
        async (token) => (await deliveryStatus(token)) === 204,
        beforeGrant,
        beforeCancel,
        relay ? baseUrl : undefined,
      );
      upstreamHandlers.push(upstream.handler);
      let publishStream: ((eventId: string) => void) | undefined;
      const streamRequests: Record<string, unknown>[] = [];
      const streams = new Map<string, express.Response>();
      const upstreamApp = express();
      upstreamApp.post('/mcp', express.text({ type: 'application/json' }), async (req, res) => {
        const { method, params, id } = JSON.parse(req.body);
        if (usesStream && method === 'events/stream') {
          if (req.get('mcp-name') !== eventName || req.get('mcp-param-region') !== 'seoul') {
            res.sendStatus(400);
            return;
          }
          streamRequests.push(params);
          streams.set(id, res);
          res.once('close', () => streams.delete(id));
          res.type('text/event-stream');
          const send = (kind: string, body: object) =>
            res.write(
              'event: message\ndata: ' +
                JSON.stringify({
                  jsonrpc: '2.0',
                  method: 'notifications/events/' + kind,
                  params: { ...body, _meta: { 'io.modelcontextprotocol/subscriptionId': id } },
                }).replace(/</g, '\\u003c') +
                '\n\n',
            );
          send('active', { heartbeatMs: 30000, cursor: null, truncated: false });
          const occurrence = {
            name: eventName,
            eventId: 'evt_1',
            data: { message: 'hello' },
            timestamp: new Date().toISOString(),
            cursor: 'c1',
          };
          send('event', occurrence);
          send('event', occurrence);
          publishStream = (eventId) => send('event', { ...occurrence, eventId });
          return;
        }
        if (relay && (method === 'events/subscribe' || method === 'events/unsubscribe')) {
          if (
            req.get('mcp-name') !== params.name ||
            req.get('mcp-param-region') !==
              (params.arguments?.region === undefined
                ? undefined
                : encodeFixtureHeader(params.arguments.region))
          ) {
            res.status(400).json({
              jsonrpc: '2.0',
              id: JSON.parse(req.body).id,
              error: { code: -32020, message: 'Header mismatch' },
            });
            return;
          }
        }
        const result = await upstream.handler.fetch(
          new Request('http://127.0.0.1/mcp', {
            method: 'POST',
            headers: req.headers as Record<string, string>,
            body: req.body,
          }),
        );
        if (usesStream && method === 'events/list') {
          const body = await result.json();
          body.result.events[0].delivery = ['push'];
          res.json(body);
          return;
        }
        res
          .status(result.status)
          .type('application/json')
          .send(await result.text());
      });
      const url = new URL(`${await listen(upstreamApp)}/mcp`);
      const connect = async () => {
        const client = new LegacyMcpClient(
          { name: 'events-test', version: '1.0.0' },
          { versionNegotiation: { mode: 'auto' } },
        );
        await client.connect(
          new StreamableHTTPClientTransport(url, {
            fetch: withMcpEventNameHeader(fetch),
          }),
        );
        return client;
      };
      return {
        connect,
        upstream,
        streams,
        streamRequests,
        publishStream: (id: string) => publishStream!(id),
      };
    };
    const { connect, upstream, streams, streamRequests } = await startSource();
    upstreamClient = await connect();
    const headers = { Authorization: upstreamAuth };
    const runtime: ServerInfo = {
      name: serverName,
      config: {
        id: serverId,
        type: 'streamable-http',
        url: upstreamAddress,
        headers,
        env: { EVENTS_FIXTURE_URL: upstreamAddress, EVENTS_FIXTURE_AUTH: upstreamAuth },
      },
      client: upstreamClient,
      status: 'connected',
      visibility: 'public',
      error: null,
      tools: [],
      prompts: [],
      resources: [],
    };
    mcpService.setServerInfosForTest([runtime]);

    const params = {
      name: eventName,
      ...(relay && { arguments: { region: 'seoul' }, cursor: 'relay-cursor' }),
      delivery: {
        mode: 'webhook',
        url: relay ? relayReceiver : callbackAddress,
        secret: `whsec_${secret.toString('base64')}`,
      },
    };
    return {
      runtime,
      startSource,
      streams,
      streamRequests,
      replaceClient: async () => {
        const replacement = await connect();
        const open = jest.spyOn(replacement, 'openEventStream').mockImplementationOnce(() => {
          throw new Error('Transport temporarily unavailable');
        });
        const old = upstreamClient!;
        runtime.client = replacement;
        upstreamClient = replacement;
        streams.values().next().value!.end();
        await old.close();
        return open;
      },
      baseUrl,
      hubUrl,
      params,
      upstream,
      deliveryStatus,
      headers,
      subscribe: () => rpc(hubUrl, 'events/subscribe', params, bearer),
    };
  };

  const startPair = async (mode: boolean | 'chatgpt' | 'stream') => {
    const deliveries: unknown[] = [];
    const fixture = await startPrototype(
      (event) => {
        deliveries.push(event);
        return 204;
      },
      undefined,
      undefined,
      mode,
    );
    const other = (await getServerDao().findById('second'))!;
    await getGroupDao().update(group, {
      servers: [{ name: serverName, alias: 'first' }, { name: other.name }],
    });
    const dao = getSystemConfigDao();
    const { routing } = await dao.get();
    const events = {
      ...routing!.events!,
      serverIds: mode === false ? [serverId, other.id!] : [],
      relayServerIds: mode === true || mode === 'chatgpt' ? [serverId, other.id!] : [],
      streamServerIds: mode === 'stream' ? [serverId, other.id!] : [],
    };
    await dao.update({ routing: { ...routing, events } });
    const { runtime } = fixture;
    const second = await fixture.startSource();
    secondClient = await second.connect();
    const otherRequests = jest.spyOn(secondClient, 'request');
    mcpService.setServerInfosForTest([
      runtime,
      {
        ...runtime,
        name: other.name,
        client: secondClient,
        config: { ...runtime.config!, id: other.id, owner: other.owner },
      },
    ]);
    return { ...fixture, second, otherRequests, deliveries, dao, routing, events };
  };

  it('reports failed direct cancellation only to admins and denies further delivery', async () => {
    const { baseUrl, subscribe, upstream } = await startPrototype(
      () => 204,
      undefined,
      async () => {
        throw new Error('offline');
      },
    );
    const url = baseUrl + '/management';
    const admin = { headers: { 'x-test-admin': 'true', 'content-type': 'application/json' } };
    const discovery = url + '?server=' + serverName + '&serverId=' + serverId;
    expect((await fetch(discovery)).status).toBe(403);
    expect(await (await fetch(discovery, admin)).json()).toMatchObject({
      data: { names: [eventName] },
    });
    expect(await (await subscribe()).json()).toHaveProperty('result.id');
    const { settings } = (await (await fetch(url, admin)).json()).data;
    const updated = await fetch(url, {
      ...admin,
      method: 'PUT',
      body: JSON.stringify({ ...settings, disabledEvents: [{ serverId, name: eventName }] }),
    });
    expect(await updated.json()).toMatchObject({ success: true });
    expect((await (await fetch(url, admin)).json()).data.cancellationFailures).toBe(1);
    expect((await (await fetch(url)).json()).data.cancellationFailures).toBeUndefined();
    expect(await upstream.publish('blocked')).toBe('revoked');
  });

  it.each([false, true, 'stream'] as const)(
    'disables only the selected upstream event (%s)',
    async (mode) => {
      const { baseUrl, hubUrl, params, upstream, second, events, streams } = await startPair(mode);
      const admin = { headers: { 'x-test-admin': 'true', 'content-type': 'application/json' } };
      const manage = async () => (await (await fetch(baseUrl + '/management', admin)).json()).data;
      const save = async (
        disabledEvents: { serverId: string; name: string }[],
        preserveEventNames = false,
      ) => {
        const response = await fetch(baseUrl + '/management', {
          ...admin,
          method: 'PUT',
          body: JSON.stringify({ ...events, disabledEvents, preserveEventNames }),
        });
        expect(await response.json()).toMatchObject({ success: true });
      };
      const name = 'first-' + eventName;
      const subscribe = async (published = name) =>
        (await rpc(hubUrl, 'events/subscribe', { ...params, name: published }, bearer)).json();
      const list = async () => (await rpc(hubUrl, 'events/list', {}, bearer)).json();
      expect(await subscribe()).toHaveProperty('result.id');
      if (mode !== 'stream')
        expect(await subscribe('second-' + eventName)).toHaveProperty('result.id');
      const disabled = [{ serverId, name: eventName }];
      const push =
        mode === 'stream'
          ? (
              await rpc(hubUrl, 'events/stream', { name, arguments: params.arguments }, bearer)
            ).body!.getReader()
          : undefined;
      if (push) expect((await push.read()).done).toBe(false);
      await save(disabled);
      if (push)
        while (!(await push.read()).done) {
          /* drain buffered frames */
        }

      expect((await manage()).settings.disabledEvents).toEqual(disabled);
      expect((await manage()).subscriptions).toHaveLength(mode === 'stream' ? 0 : 1);
      expect((await list()).result.events.map((e: { name: string }) => e.name)).toEqual([
        'second-' + eventName,
      ]);
      expect(await subscribe()).toHaveProperty('error.code', -32602);
      if (mode === 'stream') {
        expect(
          await (
            await rpc(hubUrl, 'events/stream', { name, arguments: params.arguments }, bearer)
          ).json(),
        ).toHaveProperty('error.code', -32602);
        for (let i = 0; i < 50 && streams.size; i++) await new Promise((r) => setTimeout(r, 20));
        expect(streams.size).toBe(0);
      } else {
        expect(await upstream.publish('late')).toBe(mode ? 'revoked' : 'inactive');
        expect(await second.upstream.publish('still-live')).toBe('delivered');
      }
      expect(
        await (
          await rpc(
            hubUrl,
            'events/unsubscribe',
            {
              name,
              arguments: params.arguments,
              delivery: { mode: 'webhook', url: params.delivery.url },
            },
            bearer,
          )
        ).json(),
      ).toHaveProperty('result');
      await getGroupDao().update(group, {
        servers: [{ name: serverName, alias: 'changed' }, 'second'],
      });
      expect(await subscribe('changed-' + eventName)).toHaveProperty('error.code', -32602);
      await save(disabled, true);
      expect(await list()).toHaveProperty('error.code', -32603);
      expect(await subscribe(eventName)).toHaveProperty('error.code', -32603);
      await save([]);
      expect((await manage()).subscriptions).toHaveLength(0);
      expect(await subscribe('changed-' + eventName)).toHaveProperty('result.id');
    },
  );

  it('keeps the second relay active after cancelling the first with identical event IDs', async () => {
    const { hubUrl, params, upstream, second, deliveries } = await startPair(true);
    const names = ['first-' + eventName, 'second-' + eventName];
    const ids = await Promise.all(
      names.map(async (name) => {
        const response = await rpc(hubUrl, 'events/subscribe', { ...params, name }, bearer);
        return (await response.json()).result.id;
      }),
    );
    expect(new Set(ids).size).toBe(2);
    expect(
      await Promise.all([upstream.publish('shared'), second.upstream.publish('shared')]),
    ).toEqual(['delivered', 'delivered']);
    expect(deliveries).toHaveLength(2);
    names.forEach((name, i) =>
      expect(deliveries).toContainEqual(
        expect.objectContaining({ name, subscriptionId: ids[i], eventId: 'shared' }),
      ),
    );
    const cancelled = await rpc(
      hubUrl,
      'events/unsubscribe',
      {
        name: names[0],
        arguments: params.arguments,
        delivery: { mode: 'webhook', url: params.delivery.url },
      },
      bearer,
    );
    expect(await cancelled.json()).toHaveProperty('result');
    expect(await upstream.publish('later')).toBe('inactive');
    expect(await second.upstream.publish('later')).toBe('delivered');
    expect(deliveries).toHaveLength(3);
    expect(deliveries[2]).toMatchObject({
      name: names[1],
      subscriptionId: ids[1],
      eventId: 'later',
    });
  });

  it('keeps the second stream delivering after cancelling the first', async () => {
    const { hubUrl, params, streams, second } = await startPair('stream');
    const open = async (name: string) => {
      const response = await rpc(
        hubUrl,
        'events/stream',
        { name, arguments: params.arguments },
        bearer,
      );
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      return {
        cancel: () => reader.cancel(),
        expectEvent: async (id: string) => {
          let body = '';
          while (!body.includes('"eventId":"' + id + '"')) {
            const part = await reader.read();
            if (part.done) throw new Error('Stream ended before ' + id);
            body += part.value;
          }
          expect(body).toContain('"name":"' + name + '"');
        },
      };
    };
    const [first, other] = await Promise.all([
      open('first-' + eventName),
      open('second-' + eventName),
    ]);
    try {
      await Promise.all([first.expectEvent('evt_1'), other.expectEvent('evt_1')]);
      await first.cancel();
      for (let i = 0; i < 50 && streams.size; i++) await new Promise((r) => setTimeout(r, 20));
      expect(streams.size).toBe(0);
      expect(second.streams.size).toBe(1);
      second.publishStream('after-cancel');
      await other.expectEvent('after-cancel');
    } finally {
      await Promise.all([first.cancel(), other.cancel()]);
    }
  });

  it.each([true, false, 'chatgpt', 'stream'] as const)(
    'routes duplicate events by alias with delivery %s',
    async (mode) => {
      const {
        hubUrl,
        params,
        upstream,
        streamRequests,
        deliveries,
        otherRequests,
        dao,
        routing,
        events,
      } = await startPair(mode);
      const list = async () => await (await rpc(hubUrl, 'events/list', {}, bearer)).json();
      const name = 'first-' + eventName;
      expect(await list()).toMatchObject({
        result: { events: [{ name }, { name: 'second-' + eventName }] },
      });
      expect(await (await rpc(hubUrl, 'events/subscribe', params, bearer)).json()).toHaveProperty(
        'error.code',
        -32602,
      );
      expect(
        await (await rpc(hubUrl, 'events/subscribe', { ...params, name }, bearer)).json(),
      ).toHaveProperty('result.id');
      if (mode !== 'stream') expect(await upstream.publish('from-first')).toBe('delivered');
      else {
        for (let i = 0; i < 50 && !deliveries.length; i++)
          await new Promise((r) => setTimeout(r, 20));
        expect(streamRequests[0]).toMatchObject({ name: eventName });
        const res = await rpc(
          hubUrl,
          'events/stream',
          { name, arguments: params.arguments },
          bearer,
        );
        const reader = res.body!.getReader();
        let body = '';
        while (!body.includes('evt_1')) {
          const part = await reader.read();
          if (part.done) break;
          body += new TextDecoder().decode(part.value);
        }
        await reader.cancel();
        expect(body).toContain(name);
      }
      expect(deliveries[0]).toMatchObject({ name: mode === false ? eventName : name });
      const cancel = await rpc(
        hubUrl,
        'events/unsubscribe',
        {
          name,
          arguments: params.arguments,
          delivery: { mode: 'webhook', url: params.delivery.url },
        },
        bearer,
      );
      expect(await cancel.json()).toHaveProperty('result');
      expect(otherRequests.mock.calls.every(([request]) => request.method === 'events/list')).toBe(
        true,
      );
      if (mode !== 'stream') expect(await upstream.publish('late')).toBe('inactive');
      await dao.update({
        routing: { ...routing, events: { ...events, preserveEventNames: true } },
      });
      expect(await list()).toHaveProperty('error.code', -32603);
    },
  );

  describe('resource.updated', () => {
    const uri = 'doc://shared';
    const name = 'resource.updated';
    const admin = { headers: { 'x-test-admin': 'true', 'content-type': 'application/json' } };
    const waitFor = async (ready: () => boolean) => {
      for (let i = 0; i < 100 && !ready(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(ready()).toBe(true);
    };

    const startResources = async (receive: (body: unknown) => number = () => 204) => {
      const { hubUrl, baseUrl, runtime, params } = await startPrototype(
        receive,
        undefined,
        undefined,
        'stream',
      );
      const management = baseUrl + '/management';
      const read = async () => (await (await fetch(management, admin)).json()).data;
      const save = async (changes: Record<string, unknown>) =>
        fetch(management, {
          ...admin,
          method: 'PUT',
          body: JSON.stringify({ ...(await read()).settings, ...changes }),
        });
      let notify: (value: object) => void;
      const subscribeResource = jest.fn(async () => ({}));
      const unsubscribeResource = jest.fn(async () => ({}));
      const readResource = jest.fn();
      const client = {
        getProtocolEra: () => 'legacy',
        getServerCapabilities: () => ({ resources: { subscribe: true } }),
        setNotificationHandler: (method: string, handler: typeof notify) => {
          expect(method).toBe('notifications/resources/updated');
          notify = handler;
        },
        subscribeResource,
        unsubscribeResource,
        readResource,
      };
      runtime.client = client as unknown as ServerInfo['client'];
      runtime.resources = [{ name: 'Shared', uri }];
      runtime.resourceTemplates = [{ name: 'Items', uriTemplate: 'doc://items/{id}' }];
      const publish = (updated = uri) =>
        notify({
          params: { uri: updated, contents: 'private', _meta: { secret: 'private' } },
        });
      const webhook = { name, arguments: { uri }, delivery: params.delivery };
      const subscribe = async (changes = {}) =>
        (await rpc(hubUrl, 'events/subscribe', { ...webhook, ...changes }, bearer)).json();
      const list = async (url = hubUrl) => (await rpc(url, 'events/list', {}, bearer)).json();
      const enable = async () => expect((await save({ resourceUpdates: true })).status).toBe(200);
      return {
        hubUrl,
        baseUrl,
        management,
        runtime,
        read,
        save,
        enable,
        publish,
        list,
        webhook,
        subscribe,
        subscribeResource,
        unsubscribeResource,
        readResource,
      };
    };

    it('requires an explicit admin opt-in and advertises the URI contract without upstream Events', async () => {
      const { read, list, save, enable, subscribe, management, subscribeResource } =
        await startResources();
      expect((await read()).settings.resourceUpdates).toBe(false);
      expect(await list()).toHaveProperty('error');
      expect(await subscribe()).toHaveProperty('error');
      expect((await save({ resourceUpdates: 'true' })).status).toBe(400);
      expect(
        (
          await fetch(management, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...(await read()).settings, resourceUpdates: true }),
          })
        ).status,
      ).toBe(403);
      await enable();
      expect((await read()).settings.resourceUpdates).toBe(true);
      const discovery = management + '?server=' + serverName + '&serverId=' + serverId;
      expect((await (await fetch(discovery, admin)).json()).data.names).toEqual([name]);
      const contract = {
        type: 'object',
        required: ['uri'],
        properties: { uri: { type: 'string' } },
        additionalProperties: false,
      };
      expect((await list()).result.events).toMatchObject([
        { name, delivery: ['push', 'webhook'], inputSchema: contract, payloadSchema: contract },
      ]);
      expect(subscribeResource).not.toHaveBeenCalled();
    });

    it('keeps a same-named upstream event distinct and preserves its name with the bridge off', async () => {
      const { hubUrl, runtime, baseUrl } = await startPrototype(
        () => 204,
        undefined,
        undefined,
        'stream',
      );
      const client = runtime.client!;
      const original = client.getServerCapabilities()!;
      jest
        .spyOn(client, 'getServerCapabilities')
        .mockReturnValue({ ...original, resources: { subscribe: true } });
      jest
        .spyOn(client, 'request')
        .mockResolvedValue({ events: [{ ...eventDefinition, name, delivery: ['push'] }] });
      const catalog = async () =>
        (await (await rpc(hubUrl, 'events/list', {}, bearer)).json()).result.events;
      expect(await catalog()).toMatchObject([{ name }]);
      const settings = (await (await fetch(baseUrl + '/management', admin)).json()).data.settings;
      await fetch(baseUrl + '/management', {
        ...admin,
        method: 'PUT',
        body: JSON.stringify({ ...settings, resourceUpdates: true, preserveEventNames: true }),
      });
      expect(await catalog()).toMatchObject([
        { name: 'upstream-resource.updated', payloadSchema: eventDefinition.payloadSchema },
        { name, payloadSchema: { required: ['uri'] } },
      ]);
    });

    it('delivers only the URI by push and signed Webhook and leaves a native subscriber running', async () => {
      const deliveries: unknown[] = [];
      const f = await startResources((body) => {
        deliveries.push(body);
        return 204;
      });
      await f.enable();
      const native = jest.fn();
      const handle = await mcpService.subscribeResourceForClient({
        protocol: 'legacy',
        uri,
        sessionId: 'native',
        extra: { group },
        deliver: native,
      });
      try {
        const { result } = await f.subscribe();
        expect(result).toMatchObject({ id: expect.any(String), cursor: null, truncated: false });
        const stream = await rpc(f.hubUrl, 'events/stream', { name, arguments: { uri } }, bearer);
        const reader = stream.body!.getReader();
        let body = '';
        const until = async (text: string) => {
          while (!body.includes(text)) {
            const part = await reader.read();
            if (part.done) break;
            body += new TextDecoder().decode(part.value);
          }
          expect(body).toContain(text);
        };
        await until('notifications/events/active');
        expect(f.subscribeResource).toHaveBeenCalledTimes(1);
        f.publish();
        await until('notifications/events/event');
        expect(body).toContain('"io.modelcontextprotocol/subscriptionId":1');
        expect(body).toContain('"data":{"uri":"doc://shared"}');
        expect(body).not.toContain('private');
        await waitFor(() => deliveries.length === 1);
        expect(deliveries[0]).toEqual({
          eventId: expect.any(String),
          timestamp: expect.any(String),
          name,
          cursor: null,
          data: { uri },
          webhookId: expect.any(String),
          subscriptionId: result.id,
        });
        expect(f.readResource).not.toHaveBeenCalled();
        await reader.cancel();
        await (await rpc(f.hubUrl, 'events/unsubscribe', f.webhook, bearer)).text();
        await waitFor(() => mcpService.resourceSubscriptions.getActiveCount() === 1);
        expect((await f.read()).subscriptions).toEqual([]);
        expect(f.unsubscribeResource).not.toHaveBeenCalled();
        f.publish();
        await waitFor(() => native.mock.calls.length === 2);
        expect(deliveries).toHaveLength(1);
      } finally {
        await handle.unsubscribe();
      }
      expect(f.unsubscribeResource).toHaveBeenCalledTimes(1);
    });

    it('rejects malformed, unknown and group-denied URIs, disabled events and unsafe callbacks', async () => {
      const f = await startResources();
      await f.enable();
      for (const args of [{}, { uri: 1 }, { uri, extra: true }, { uri: 'doc://missing' }])
        expect(await f.subscribe({ arguments: args })).toHaveProperty('error');
      for (const url of ['https://other.example.org/', 'https://127.0.0.1/'])
        expect(await f.subscribe({ delivery: { ...f.webhook.delivery, url } })).toHaveProperty(
          'error',
        );
      await getGroupDao().update(group, { servers: [{ name: serverName, resources: [] }] });
      expect(await f.subscribe()).toHaveProperty('error');
      await getGroupDao().update(group, { servers: [serverName] });
      await f.save({ disabledEvents: [{ serverId, name }] });
      expect((await f.list()).result.events).toEqual([]);
      expect(await f.subscribe()).toHaveProperty('error');
      expect(f.subscribeResource).not.toHaveBeenCalled();
      expect(jest.requireActual<typeof undici>('undici').fetch).not.toHaveBeenCalled();
      expect((await f.read()).subscriptions).toEqual([]);
    });

    it('abandons a pending activation if the settings change during callback verification', async () => {
      const f = await startResources();
      await f.enable();
      const post = jest.mocked(jest.requireActual<typeof undici>('undici').fetch);
      const send = post.getMockImplementation()!;
      post.mockImplementationOnce(async (url, options) => {
        await f.save({ resourceUpdates: false });
        return send(url, options);
      });
      expect(await f.subscribe()).toHaveProperty('error');
      expect(post).toHaveBeenCalledTimes(1);
      expect(f.subscribeResource).not.toHaveBeenCalled();
      expect((await f.read()).subscriptions).toEqual([]);
    });

    it('allows only the configured delivery mode and publishes a group alias on the Webhook', async () => {
      const receive = jest.fn(() => 204);
      const f = await startResources(receive);
      await getGroupDao().update(group, {
        servers: [{ name: serverName, alias: 'docs' }, { name: 'second' }],
      });
      await f.save({ resourceUpdates: true, streamServerIds: [] });
      const published = 'docs-resource.updated';
      expect((await f.list()).result.events).toMatchObject([
        { name: published, delivery: ['webhook'] },
      ]);
      expect(await f.subscribe()).toHaveProperty('error');
      const stream = await rpc(
        f.hubUrl,
        'events/stream',
        { name: published, arguments: { uri } },
        bearer,
      );
      expect(await stream.json()).toHaveProperty('error');
      expect(await f.subscribe({ name: published })).toHaveProperty('result.id');
      f.publish();
      await waitFor(() => receive.mock.calls.length === 1);
      expect(receive).toHaveBeenCalledWith(
        expect.objectContaining({ name: published, data: { uri } }),
      );
      await f.save({ resourceUpdates: false });
      await waitFor(() => f.unsubscribeResource.mock.calls.length === 1);
    });

    it.each(['resource', 'event', 'key', 'setting'] as const)(
      'stops delivery after %s revocation',
      async (permission) => {
        const receive = jest.fn(() => 204);
        const f = await startResources(receive);
        await f.enable();
        expect(await f.subscribe()).toHaveProperty('result.id');
        if (permission === 'resource')
          await getGroupDao().update(group, { servers: [{ name: serverName, resources: [] }] });
        if (permission === 'key') await getBearerKeyDao().update(keyId, { enabled: false });
        if (permission === 'event' || permission === 'setting') {
          const dao = getSystemConfigDao();
          const { routing } = await dao.get();
          await dao.update({
            routing: {
              ...routing,
              events: {
                ...routing!.events!,
                ...(permission === 'event'
                  ? { disabledEvents: [{ serverId, name }] }
                  : { resourceUpdates: false }),
              },
            },
          });
        }
        f.publish();
        await waitFor(() => f.unsubscribeResource.mock.calls.length === 1);
        expect(receive).not.toHaveBeenCalled();
        expect((await f.read()).subscriptions).toEqual([]);
      },
    );

    it('ends delivery when the OAuth user loses access to the personal runtime', async () => {
      await initOAuthServer({ oauthServer: { enabled: true } });
      const receive = jest.fn(() => 204);
      const f = await startResources(receive);
      const token = await saveToken({
        username: oauthUser.username,
        sessionVersion: getUserSessionVersion(oauthUser),
        clientId: 'fixture-oauth-client',
        resource: f.hubUrl,
      });
      const credentialTemplate = [{ target: 'headers' as const, name: 'X-Personal' }];
      await getServerDao().update(serverName, { credentialTemplate });
      f.runtime.config = { ...f.runtime.config, credentialTemplate };
      const personal = { ...f.runtime, principalUsername: oauthUser.username };
      f.runtime.client = undefined;
      f.runtime.resources = [];
      const releases: jest.Mock[] = [];
      const acquire = jest
        .spyOn(PrincipalRuntimeService.prototype, 'acquire')
        .mockImplementation(async (server, principal) => {
          expect(server).toBe(serverName);
          expect(principal.username).toBe(oauthUser.username);
          const release = jest.fn();
          releases.push(release);
          return { info: personal, release };
        });
      await f.enable();
      expect(await f.subscribe()).toHaveProperty('error');
      expect(acquire).not.toHaveBeenCalled();
      const response = await rpc(f.hubUrl, 'events/subscribe', f.webhook, token.accessToken);
      expect(await response.json()).toHaveProperty('result.id');
      f.publish();
      await waitFor(() => receive.mock.calls.length === 1);
      expect(releases[0]).not.toHaveBeenCalled();
      acquire.mockRejectedValue(new Error('Credential revoked'));
      f.publish();
      await waitFor(() => f.unsubscribeResource.mock.calls.length === 1);
      expect(receive).toHaveBeenCalledTimes(1);
      for (const release of releases) expect(release).toHaveBeenCalledTimes(1);
    });

    it('rechecks resource access before a signed retry', async () => {
      const receive = jest.fn(() => 503);
      const f = await startResources(receive);
      await f.enable();
      expect(await f.subscribe()).toHaveProperty('result.id');
      f.publish();
      await waitFor(() => receive.mock.calls.length === 1);
      await getGroupDao().update(group, { servers: [{ name: serverName, resources: [] }] });
      await waitFor(() => f.unsubscribeResource.mock.calls.length === 1);
      expect(receive).toHaveBeenCalledTimes(1);
    });

    it.each(['expiry', 'dashboard'] as const)(
      'releases the binding on %s without waiting for an update',
      async (reason) => {
        const f = await startResources();
        await f.enable();
        const { result } = await f.subscribe({ ttlMs: reason === 'expiry' ? 300 : 5000 });
        expect(result).toHaveProperty('id');
        if (reason === 'dashboard') {
          const response = await fetch(f.management + '/' + result.id, {
            ...admin,
            method: 'DELETE',
          });
          expect(response.status).toBe(200);
          expect(await f.subscribe()).toHaveProperty('error');
        }
        await waitFor(() => f.unsubscribeResource.mock.calls.length === 1);
        expect((await f.read()).subscriptions).toEqual([]);
      },
    );

    it.each(['$smart', '$smart/' + group])(
      'resolves templates on %s under the original route',
      async (route) => {
        const deliveries: unknown[] = [];
        const f = await startResources((body) => {
          deliveries.push(body);
          return 204;
        });
        await f.enable();
        const url = f.baseUrl + '/mcp/' + encodeURIComponent(route);
        const item = 'doc://items/42';
        const params = { ...f.webhook, arguments: { uri: item } };
        expect((await f.list(url)).result.events).toMatchObject([{ name }]);
        expect(await (await rpc(url, 'events/subscribe', params, bearer)).json()).toHaveProperty(
          'result.id',
        );
        f.publish(item);
        await waitFor(() => deliveries.length === 1);
        expect(deliveries[0]).toMatchObject({ data: { uri: item } });
        await (await rpc(url, 'events/unsubscribe', params, bearer)).text();
        await waitFor(() => f.unsubscribeResource.mock.calls.length === 1);
      },
    );
  });

  it('allows push without a callback but requires an allowed origin for bridging', () => {
    const push = { ...defaultMcpEventsSettings, enabled: true, streamServerIds: [serverId] };
    expect(parseMcpEventsSettings(push).success).toBe(true);
    expect(parseMcpEventsSettings({ ...push, bridgeServerIds: [serverId] }).success).toBe(false);
    const webhook = { ...push, streamServerIds: [], bridgeServerIds: [serverId] };
    expect(parseMcpEventsSettings(webhook).success).toBe(false);
    expect(
      parseMcpEventsSettings({ ...webhook, callbackOrigins: ['https://example.org'] }).success,
    ).toBe(true);
  });

  it('delivers a push-only source by Webhook without exposing downstream streams', async () => {
    const deliveries: unknown[] = [];
    const { hubUrl, subscribe, params, streamRequests } = await startPrototype(
      (event) => {
        deliveries.push(event);
        return 204;
      },
      undefined,
      undefined,
      'webhook',
    );
    const list = await rpc(hubUrl, 'events/list', {}, bearer);
    expect((await list.json()).result.events[0].delivery).toEqual(['webhook']);
    const denied = await rpc(
      hubUrl,
      'events/stream',
      { name: eventName, arguments: params.arguments },
      bearer,
    );
    expect((await denied.json()).error.code).toBe(-32601);
    expect(streamRequests).toHaveLength(0);
    expect(await (await subscribe()).json()).toHaveProperty('result.id');
    for (let i = 0; i < 50 && !deliveries.length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(deliveries).toHaveLength(1);
    expect(streamRequests).toHaveLength(1);
  });

  it('resumes downstream streaming on a replacement client with the processed cursor', async () => {
    const { hubUrl, params, replaceClient, streamRequests } = await startPrototype(
      () => 204,
      undefined,
      undefined,
      'stream',
    );
    const response = await rpc(
      hubUrl,
      'events/stream',
      { name: eventName, arguments: params.arguments },
      bearer,
    );
    const reader = response.body!.getReader();
    try {
      let body = '';
      while (!body.includes('evt_1')) {
        const part = await reader.read();
        if (part.done) break;
        body += new TextDecoder().decode(part.value);
      }
      expect(body).toContain('evt_1');
      const open = await replaceClient();
      for (let i = 0; i < 125 && streamRequests.length < 2; i++)
        await new Promise((r) => setTimeout(r, 20));
      expect(open).toHaveBeenCalledTimes(2);
      expect(streamRequests[1]).toMatchObject({ cursor: 'c1' });
    } finally {
      await reader.cancel();
    }
  });

  it('resumes from the delivered cursor and stops when the dashboard revokes the stream', async () => {
    const deliveries: unknown[] = [];
    const { streams, streamRequests, baseUrl, subscribe, replaceClient } = await startPrototype(
      (event) => {
        deliveries.push(event);
        return 204;
      },
      undefined,
      undefined,
      'stream',
    );
    const { result } = await (await subscribe()).json();
    const admin = { headers: { 'x-test-admin': 'true' } };
    const subscriptions = async () =>
      (await (await fetch(baseUrl + '/management', admin)).json()).data.subscriptions;
    expect(await subscriptions()).toMatchObject([{ id: result.id, delivery: 'webhook' }]);
    expect(streamRequests[0]).toMatchObject({
      cursor: 'relay-cursor',
      name: eventName,
      arguments: { region: 'seoul' },
    });
    expect(streamRequests[0]).not.toHaveProperty('delivery');
    for (let i = 0; i < 50 && !deliveries.length; i++) await new Promise((r) => setTimeout(r, 20));
    const open = await replaceClient();
    for (let i = 0; i < 125 && streamRequests.length < 2; i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(open).toHaveBeenCalledTimes(2);
    expect(streamRequests[1]).toMatchObject({ cursor: 'c1' });
    const response = await fetch(baseUrl + '/management/' + result.id, {
      ...admin,
      method: 'DELETE',
    });
    await response.text();
    for (let i = 0; i < 50 && streams.size; i++) await new Promise((r) => setTimeout(r, 20));
    expect(streams.size).toBe(0);
    expect(await subscriptions()).toEqual([]);
    expect(deliveries).toHaveLength(1);
    expect((await (await subscribe()).json()).error).toBeDefined();
  });

  it('rechecks the bearer key before retrying a stream-backed webhook', async () => {
    const deliveries: unknown[] = [];
    const { streams, subscribe } = await startPrototype(
      async (event) => {
        deliveries.push(event);
        await getBearerKeyDao().update(keyId, { enabled: false });
        return 503;
      },
      undefined,
      undefined,
      'stream',
    );
    expect((await (await subscribe()).json()).result.id).toBeDefined();
    for (let i = 0; i < 80 && streams.size; i++) await new Promise((r) => setTimeout(r, 20));
    expect(streams.size).toBe(0);
    expect(deliveries).toHaveLength(1);
  });

  it('isolates simultaneous push and signed webhook subscriptions to a push-only upstream', async () => {
    const deliveries: unknown[] = [];
    const { streams, hubUrl, params, subscribe } = await startPrototype(
      (event) => {
        deliveries.push(event);
        return deliveries.length === 1 ? 503 : 204;
      },
      undefined,
      undefined,
      'stream',
    );
    const list = await rpc(hubUrl, 'events/list', {}, bearer);
    expect((await list.json()).result.events[0].delivery).toEqual(['push', 'webhook']);
    const reply = await (await subscribe()).json();
    expect(reply).toHaveProperty('result.id');
    const response = await rpc(
      hubUrl,
      'events/stream',
      { name: eventName, arguments: params.arguments },
      bearer,
    );
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    let body = '';
    while (!body.includes('evt_1')) {
      const part = await reader.read();
      if (part.done) break;
      body += new TextDecoder().decode(part.value);
    }
    expect(body).toContain('notifications/events/active');
    expect(body).toContain('"io.modelcontextprotocol/subscriptionId":1');
    expect(body).toContain('evt_1');
    expect(streams.size).toBe(2);
    await reader.cancel();
    for (let i = 0; i < 80 && (streams.size !== 1 || deliveries.length < 2); i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(streams.size).toBe(1);
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]).toEqual(deliveries[1]);
    expect(deliveries[0]).toMatchObject({ eventId: 'evt_1', subscriptionId: reply.result.id });
    await (await rpc(hubUrl, 'events/unsubscribe', params, bearer)).text();
    for (let i = 0; i < 50 && streams.size; i++) await new Promise((r) => setTimeout(r, 20));
    expect(streams.size).toBe(0);
  });

  it('subscribes through MCPHub, receives a signed event, and stops after the key is disabled', async () => {
    const deliveries: unknown[] = [];
    const { hubUrl, upstream, subscribe } = await startPrototype((event) => {
      deliveries.push(event);
      return 204;
    });
    const discovery = await rpc(hubUrl, 'server/discover', {}, bearer);
    expect(discovery.status).toBe(200);
    expect((await discovery.json()).result.capabilities).toMatchObject(capabilities);
    const catalog = await rpc(hubUrl, 'events/list', {}, bearer);
    expect((await catalog.json()).result.events).toEqual([eventDefinition]);

    const subscribed = await subscribe();
    expect(subscribed.status).toBe(200);
    const { id } = (await subscribed.json()).result;
    expect(id).toBe('prototype-subscription');
    expect(await upstream.publish('before-revocation')).toBe('delivered');
    expect(deliveries).toEqual([
      expect.objectContaining({
        eventId: 'before-revocation',
        name: eventName,
        subscriptionId: id,
        data: { message: 'Synthetic message' },
      }),
    ]);

    expect(await getBearerKeyDao().update(keyId, { enabled: false })).toMatchObject({
      enabled: false,
    });
    expect(await upstream.publish('after-revocation')).toBe('revoked');
    const denied = await subscribe();
    expect(denied.status).toBe(401);
    await denied.text();
    expect(await getBearerKeyDao().update(keyId, { enabled: true })).toMatchObject({
      enabled: true,
    });
    expect(await upstream.publish('after-restoring-access')).toBe('inactive');
    expect(deliveries).toHaveLength(1);
  });

  it('cannot recall an in-flight POST and does not retry it after revocation', async () => {
    const attempts: string[] = [];
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { upstream, subscribe } = await startPrototype(async ({ eventId }) => {
      attempts.push(eventId);
      if (eventId === 'in-flight') {
        arrived.resolve();
        await release.promise;
        return 503;
      }
      return attempts.filter((id) => id === eventId).length === 1 ? 503 : 204;
    });

    const subscribed = await subscribe();
    expect(subscribed.status).toBe(200);
    await subscribed.text();
    expect(await upstream.publish('allowed-retry')).toBe('queued');
    expect(await upstream.retry('allowed-retry')).toBe('delivered');

    const inFlight = upstream.publish('in-flight');
    try {
      await Promise.race([
        arrived.promise,
        inFlight.then(() => {
          throw new Error('Expected the receiver to hold the POST open');
        }),
      ]);
      expect(await getBearerKeyDao().update(keyId, { enabled: false })).toMatchObject({
        enabled: false,
      });
    } finally {
      release.resolve();
      await inFlight;
    }
    expect(await inFlight).toBe('queued');
    expect(await upstream.retry('in-flight')).toBe('revoked');
    expect(attempts).toEqual(['allowed-retry', 'allowed-retry', 'in-flight']);
  });

  it.each(['*.com', '*.co.uk', '*.github.io', '*.*.example.org', 'a*.example.org', '*.127.0.0.1'])(
    'rejects unsafe callback rule %s',
    (host) => {
      expect(
        parseMcpEventsSettings({
          ...defaultMcpEventsSettings,
          callbackOrigins: ['https://' + host],
        }).success,
      ).toBe(false);
    },
  );

  it('only allows ChatGPT rules covered by the callback allowlist', () => {
    const settings = { ...defaultMcpEventsSettings, callbackOrigins: ['https://*.example.org'] };
    for (const origin of ['https://*.example.org', 'https://a.example.org']) {
      expect(
        parseMcpEventsSettings({ ...settings, chatgptCallbackOrigins: [origin] }).success,
      ).toBe(true);
    }
    for (const origin of [
      'https://*.other.org',
      'https://*.a.example.org',
      'https://a.example.org:8443',
      'https://*.127.0.0.1',
    ]) {
      expect(
        parseMcpEventsSettings({ ...settings, chatgptCallbackOrigins: [origin] }).success,
      ).toBe(false);
    }
  });

  it('limits wildcard callbacks to one label and revokes access on rule removal', async () => {
    const { hubUrl, params, subscribe, upstream } = await startPrototype(() => 204);
    const dao = getSystemConfigDao();
    const { routing } = await dao.get();
    const allow = (origin: string) =>
      dao.update({
        routing: { ...routing, events: { ...routing!.events!, callbackOrigins: [origin] } },
      });
    await allow('https://*.example.org');
    for (const host of [
      'example.org',
      'sub.receiver.example.org',
      'receiver.example.org:8443',
      'receiver.example.org.evil.com',
      '*.example.org',
    ]) {
      const response = await rpc(
        hubUrl,
        'events/subscribe',
        { ...params, delivery: { ...params.delivery, url: 'https://' + host + '/callback' } },
        bearer,
      );
      expect((await response.json()).error.code).toBe(-32602);
    }
    expect(await (await subscribe()).json()).toHaveProperty('result.id');
    await allow('https://other.example.org');
    expect(await upstream.publish('after-rule-change')).toBe('revoked');
  });

  it('rejects other callback origins and denies delivery after removal from the group', async () => {
    const { hubUrl, params, subscribe, upstream } = await startPrototype(() => 204);
    const badOrigin = await rpc(
      hubUrl,
      'events/subscribe',
      {
        ...params,
        delivery: { ...params.delivery, url: 'https://other.example.test/callback' },
      },
      bearer,
    );
    expect((await badOrigin.json()).error.code).toBe(-32602);
    expect(await upstream.publish('after-rejection')).toBe('inactive');
    const subscribed = await subscribe();
    expect((await subscribed.json()).result.id).toBe('prototype-subscription');
    expect(await getGroupDao().update(group, { servers: [] })).toMatchObject({ servers: [] });
    expect(await upstream.publish('after-group-change')).toBe('revoked');
  });

  it('allows the admin to revoke a system-key subscription without exposing it to another user', async () => {
    const { baseUrl, subscribe, upstream } = await startPrototype(() => 204);
    expect((await (await subscribe()).json()).result.id).toBe('prototype-subscription');
    const admin = { headers: { 'x-test-admin': 'true' } };
    const list = await fetch(`${baseUrl}/management`, admin);
    const [{ id }] = (await list.json()).data.subscriptions;
    const personal = await fetch(`${baseUrl}/management`);
    expect((await personal.json()).data).toMatchObject({ subscriptions: [] });
    const withoutPermission = await fetch(`${baseUrl}/management/${id}`, { method: 'DELETE' });
    await withoutPermission.text();
    expect(await upstream.publish('after-other-user-action')).toBe('delivered');
    const revoked = await fetch(`${baseUrl}/management/${id}`, { ...admin, method: 'DELETE' });
    expect(revoked.status).toBe(200);
    await revoked.text();
    expect(await upstream.publish('after-dashboard-revocation')).toBe('revoked');
    const renewal = await subscribe();
    expect((await renewal.json()).error.code).toBe(-32602);
  });

  it('cancels upstream delivery when the subscribing client unsubscribes', async () => {
    const { hubUrl, params, subscribe, upstream } = await startPrototype(() => 204);
    expect((await (await subscribe()).json()).result.id).toBe('prototype-subscription');
    const result = await rpc(
      hubUrl,
      'events/unsubscribe',
      {
        name: params.name,
        delivery: { mode: 'webhook', url: params.delivery.url },
      },
      bearer,
    );
    expect((await result.json()).result).toMatchObject({ resultType: 'complete' });
    expect(await upstream.publish('after-unsubscribe')).toBe('inactive');
  });

  it('does not let a delayed unsubscribe cancel a newly enrolled grant', async () => {
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { hubUrl, subscribe, params, upstream } = await startPrototype(
      () => 204,
      undefined,
      async () => {
        arrived.resolve();
        await release.promise;
      },
    );
    expect((await (await subscribe()).json()).result.id).toBe('prototype-subscription');
    const cancellation = rpc(
      hubUrl,
      'events/unsubscribe',
      {
        name: params.name,
        delivery: { mode: 'webhook', url: params.delivery.url },
      },
      bearer,
    );
    try {
      await Promise.race([
        arrived.promise,
        cancellation.then(() => {
          throw new Error('Unsubscribe finished before the upstream held it');
        }),
      ]);
      expect((await (await subscribe()).json()).result.id).toBe('prototype-subscription');
    } finally {
      release.resolve();
    }
    expect((await (await cancellation).json()).result).toMatchObject({ resultType: 'complete' });
    expect(await upstream.publish('after-delayed-cancellation')).toBe('delivered');
  });

  it('stops an OAuth subscription when its resource-bound access token is revoked', async () => {
    await initOAuthServer({ oauthServer: { enabled: true } });
    const { hubUrl, params, upstream } = await startPrototype(() => 204);
    const token = await saveToken({
      username: oauthUser.username,
      sessionVersion: getUserSessionVersion(oauthUser),
      clientId: 'fixture-oauth-client',
      resource: hubUrl,
    });
    const subscribed = await rpc(hubUrl, 'events/subscribe', params, token.accessToken);
    expect(await subscribed.json()).toMatchObject({ result: { id: 'prototype-subscription' } });
    expect(await upstream.publish('oauth-authorized')).toBe('delivered');
    await revokeToken(token.accessToken);
    expect(await upstream.publish('oauth-revoked')).toBe('revoked');
  });

  it('returns a retryable response when live subscription authorization cannot read settings', async () => {
    let grant = '';
    const { subscribe, deliveryStatus } = await startPrototype(
      () => 204,
      async (token) => {
        grant = token;
      },
    );
    expect((await (await subscribe()).json()).result.id).toBe('prototype-subscription');
    const req = { get: () => `Bearer ${grant}` } as Parameters<typeof checkMcpEventDelivery>[0];
    const set = jest.fn().mockReturnThis();
    const sendStatus = jest.fn();
    const res = { set, sendStatus } as unknown as Parameters<typeof checkMcpEventDelivery>[1];
    jest
      .spyOn(getSystemConfigDao(), 'get')
      .mockRejectedValueOnce(new Error('Settings unavailable'));
    await expect(checkMcpEventDelivery(req, res)).resolves.toBeUndefined();
    expect(set).toHaveBeenCalledWith('Retry-After', '5');
    expect(sendStatus).toHaveBeenCalledWith(503);
    expect(await deliveryStatus(grant)).toBe(204);
  });

  it('retains the old grant during a pending and failed renewal', async () => {
    let grantCount = 0;
    let originalToken = '';
    const pending = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const { subscribe, upstream, deliveryStatus } = await startPrototype(
      () => 204,
      async (token) => {
        grantCount += 1;
        if (grantCount === 1) originalToken = token;
        if (grantCount !== 2) return;
        pending.resolve(token);
        await release.promise;
        throw new McpError(-32603, 'Synthetic renewal failure');
      },
    );
    expect((await (await subscribe()).json()).result.id).toBe('prototype-subscription');
    const renewal = subscribe();
    try {
      const pendingToken = await Promise.race([
        pending.promise,
        renewal.then(() => {
          throw new Error('Renewal finished before the upstream held it');
        }),
      ]);
      expect(await deliveryStatus(pendingToken)).toBe(503);
      expect(await upstream.publish('during-renewal')).toBe('delivered');
    } finally {
      release.resolve();
    }
    expect((await (await renewal).json()).error.code).toBe(-32603);
    expect(await upstream.publish('after-failed-renewal')).toBe('delivered');
    expect((await (await subscribe()).json()).result.id).toBe('prototype-subscription');
    expect(await deliveryStatus(originalToken)).toBe(403);
    expect(await upstream.publish('after-successful-renewal')).toBe('delivered');
  });

  it('invalidates the grant when the upstream credentials change at the same URL', async () => {
    const { subscribe, upstream } = await startPrototype(() => 204);
    expect((await (await subscribe()).json()).result.id).toBe('prototype-subscription');
    expect(await upstream.publish('before-upstream-change')).toBe('delivered');
    expect(
      await getServerDao().update(serverName, { headers: { Authorization: 'Bearer replacement' } }),
    ).toMatchObject({ headers: { Authorization: 'Bearer replacement' } });
    expect(await upstream.publish('after-upstream-change')).toBe('revoked');
  });

  it('does not let an in-flight renewal restore a dashboard-revoked subscription', async () => {
    let grantCount = 0;
    const pending = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const { baseUrl, deliveryStatus, subscribe } = await startPrototype(
      () => 204,
      async (token) => {
        grantCount += 1;
        if (grantCount !== 2) return;
        pending.resolve(token);
        await release.promise;
      },
    );
    expect((await (await subscribe()).json()).result.id).toBe('prototype-subscription');
    const admin = { headers: { 'x-test-admin': 'true' } };
    const [{ id }] = (await (await fetch(`${baseUrl}/management`, admin)).json()).data
      .subscriptions;
    const renewal = subscribe();
    try {
      const token = await Promise.race([
        pending.promise,
        renewal.then(() => {
          throw new Error('Renewal finished before the upstream held it');
        }),
      ]);
      const revoked = await fetch(`${baseUrl}/management/${id}`, { ...admin, method: 'DELETE' });
      expect(revoked.status).toBe(200);
      await revoked.text();
      expect(await deliveryStatus(token)).toBe(403);
    } finally {
      release.resolve();
    }
    expect((await (await renewal).json()).error.code).toBe(-32603);
    expect((await (await subscribe()).json()).error.code).toBe(-32602);
  });

  it('relays a standard upstream event and blocks a retry after the subscriber loses access', async () => {
    const deliveries: Array<SyntheticEvent & { subscriptionId?: string }> = [];
    const { hubUrl, subscribe, upstream } = await startPrototype(
      (event) => {
        deliveries.push(event);
        return event.eventId === 'retry-after-revocation' ? 503 : 204;
      },
      undefined,
      undefined,
      true,
    );
    const catalog = await rpc(hubUrl, 'events/list', {}, bearer);
    expect((await catalog.json()).result.events).toEqual([eventDefinition]);
    const response = await subscribe();
    const body = await response.json();
    expect(body).toMatchObject({
      result: { id: expect.stringMatching(/^[a-f0-9]{64}$/), cursor: 'relay-cursor' },
    });
    const id = body.result.id;
    const unsigned = await fetch(upstream.callbackUrl!, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ eventId: 'unsigned-event', name: eventName }),
    });
    expect(unsigned.status).toBe(400);
    await unsigned.text();
    expect(await upstream.publish('relayed')).toBe('delivered');
    expect(deliveries).toEqual([
      expect.objectContaining({ eventId: 'relayed', name: eventName, subscriptionId: id }),
    ]);

    expect(await upstream.publish('retry-after-revocation')).toBe('queued');
    await getBearerKeyDao().update(keyId, { enabled: false });
    expect(await upstream.retry('retry-after-revocation')).toBe('revoked');
    expect(deliveries.map(({ eventId }) => eventId)).toEqual(['relayed', 'retry-after-revocation']);
  });

  it('rotates relay credentials on renewal after upstream authentication changes', async () => {
    const { subscribe, upstream, headers } = await startPrototype(
      () => 204,
      undefined,
      undefined,
      true,
    );
    const first = (await (await subscribe()).json()).result;
    const { callbackUrl, signingKey } = upstream;
    headers.Authorization = 'Bearer replacement';
    await getServerDao().update(serverName, { headers });

    expect((await (await subscribe()).json()).result.id).toBe(first.id);
    expect(upstream.callbackUrl).not.toBe(callbackUrl);
    expect(upstream.signingKey).not.toEqual(signingKey);
    expect(await upstream.publish('renewed')).toBe('delivered');
  });

  it('removes the relay subscription when the receiver returns 410', async () => {
    const receive = jest.fn(() => 410);
    const { baseUrl, subscribe, upstream } = await startPrototype(
      receive,
      undefined,
      undefined,
      true,
    );
    expect((await (await subscribe()).json()).result.id).toBeDefined();
    expect(await upstream.publish('gone')).toBe('revoked');
    const list = await fetch(`${baseUrl}/management`, { headers: { 'x-test-admin': 'true' } });
    expect((await list.json()).data.subscriptions).toEqual([]);
    expect(await upstream.publish('late')).toBe('revoked');
    expect(receive).toHaveBeenCalledTimes(1);
  });

  it('retains the relay routing ID on renewal and cancels using the upstream callback URL', async () => {
    const { hubUrl, params, subscribe, upstream } = await startPrototype(
      () => 204,
      undefined,
      undefined,
      true,
    );
    const first = (await (await subscribe()).json()).result;
    expect(first.id).toBeDefined();
    const callbackUrl = upstream.callbackUrl;
    expect((await (await subscribe()).json()).result.id).toBe(first.id);
    expect(upstream.callbackUrl).toBe(callbackUrl);
    const canceled = await rpc(
      hubUrl,
      'events/unsubscribe',
      {
        name: params.name,
        arguments: params.arguments,
        delivery: { mode: 'webhook', url: params.delivery.url },
      },
      bearer,
    );
    expect((await canceled.json()).result).toMatchObject({ resultType: 'complete' });
    expect(await upstream.publish('after-cancel')).toBe('inactive');
  });

  it('accepts a standard upstream subscription and event without a replay cursor', async () => {
    const deliveries: SyntheticEvent[] = [];
    const { hubUrl, params, upstream } = await startPrototype(
      (event) => {
        deliveries.push(event);
        return 204;
      },
      undefined,
      undefined,
      true,
    );
    const response = await rpc(
      hubUrl,
      'events/subscribe',
      { ...params, cursor: undefined },
      bearer,
    );
    expect((await response.json()).result).toMatchObject({ cursor: null });
    expect(await upstream.publish('without-cursor')).toBe('delivered');
    expect(deliveries[0]).toMatchObject({ eventId: 'without-cursor' });
  });

  it('uses a stable message ID across retries and a distinct ID for a different subscription', async () => {
    const deliveries: Array<{ eventId: string; webhookId?: string; subscriptionId?: string }> = [];
    const { hubUrl, params, subscribe, upstream } = await startPrototype(
      (event) => {
        deliveries.push(event);
        return deliveries.length === 1 ? 503 : 204;
      },
      undefined,
      undefined,
      true,
    );
    const first = (await (await subscribe()).json()).result;
    const eventId = '消息 42';
    expect(await upstream.publish(eventId)).toBe('queued');
    expect(await upstream.retry(eventId)).toBe('delivered');
    expect(deliveries[0]).toMatchObject({
      eventId,
      webhookId: expect.stringMatching(/^msg_[a-f0-9]{64}$/),
      subscriptionId: first.id,
    });
    expect(deliveries[1].webhookId).toBe(deliveries[0].webhookId);

    const second = await rpc(
      hubUrl,
      'events/subscribe',
      {
        ...params,
        delivery: { ...params.delivery, url: `${params.delivery.url}?subscriber=2` },
      },
      bearer,
    );
    expect((await second.json()).result.id).not.toBe(first.id);
    expect(await upstream.publish(eventId)).toBe('delivered');
    expect(deliveries[2]).toMatchObject({ eventId });
    expect(deliveries[2].webhookId).not.toBe(deliveries[0].webhookId);
  });

  it('validates the standard name and annotated argument headers before changing subscriptions', async () => {
    const { hubUrl, params, upstream } = await startPrototype(
      () => 204,
      undefined,
      undefined,
      true,
    );
    const errors = [
      { 'mcp-name': null },
      { 'mcp-name': 'different.event' },
      { 'mcp-param-region': null },
      { 'mcp-param-region': 'elsewhere' },
      { 'mcp-param-region': '=?base64?invalid?=' },
    ];
    for (const headers of errors) {
      const response = await rpc(hubUrl, 'events/subscribe', params, bearer, headers);
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe(-32020);
      expect(upstream.callbackUrl).toBeUndefined();
    }
    for (const args of [undefined, { region: null }]) {
      const response = await rpc(
        hubUrl,
        'events/subscribe',
        { ...params, arguments: args },
        bearer,
        { 'mcp-param-region': 'header-only' },
      );
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe(-32020);
      expect(upstream.callbackUrl).toBeUndefined();
    }
    const subscribed = await rpc(
      hubUrl,
      'events/subscribe',
      { ...params, arguments: { region: '首尔' } },
      bearer,
    );
    expect(subscribed.status).toBe(200);
    expect((await subscribed.json()).result.id).toBeDefined();

    const canceled = await rpc(
      hubUrl,
      'events/unsubscribe',
      {
        ...params,
        arguments: { region: '首尔' },
      },
      bearer,
      { 'mcp-param-region': 'mismatch' },
    );
    expect(canceled.status).toBe(400);
    expect((await canceled.json()).error.code).toBe(-32020);
    expect(await upstream.publish('still-subscribed')).toBe('delivered');
    const unmatched = await rpc(
      hubUrl,
      'events/unsubscribe',
      { ...params, arguments: undefined },
      bearer,
      { 'mcp-param-region': 'header-only' },
    );
    expect(unmatched.status).toBe(400);
    expect((await unmatched.json()).error.code).toBe(-32020);

    const listed = await rpc(hubUrl, 'events/list', {}, bearer, { 'mcp-name': eventName });
    expect(listed.status).toBe(400);
    expect((await listed.json()).error.code).toBe(-32020);
  });

  it('uses the ChatGPT webhook format only for an explicitly configured origin', async () => {
    const deliveries: Array<{ eventId: string; webhookId?: string; cursor?: null }> = [];
    const { hubUrl, params, upstream } = await startPrototype(
      (event) => {
        deliveries.push(event);
        return 204;
      },
      undefined,
      undefined,
      'chatgpt',
    );
    const missingHeaders = { 'mcp-name': null, 'mcp-param-region': null };
    const differentOrigin = await rpc(
      hubUrl,
      'events/subscribe',
      {
        ...params,
        delivery: { ...params.delivery, url: 'https://127.0.0.1/callback' },
      },
      bearer,
      missingHeaders,
    );
    expect(differentOrigin.status).toBe(400);
    expect((await differentOrigin.json()).error.code).toBe(-32020);

    const conflicting = await rpc(
      hubUrl,
      'events/subscribe',
      { ...params, arguments: { region: null } },
      bearer,
      { ...missingHeaders, 'mcp-param-region': 'header-only' },
    );
    expect(conflicting.status).toBe(400);
    expect((await conflicting.json()).error.code).toBe(-32020);

    const subscribed = await rpc(hubUrl, 'events/subscribe', params, bearer, missingHeaders);
    expect(subscribed.status).toBe(200);
    expect((await subscribed.json()).result.id).toBeDefined();
    expect(await upstream.publish('chatgpt-event')).toBe('delivered');
    expect(deliveries[0]).toMatchObject({
      eventId: 'chatgpt-event',
      webhookId: 'chatgpt-event',
      cursor: null,
    });
    expect(await upstream.publish('消息 42')).toBe('delivered');
    expect(deliveries[1].eventId).toMatch(/^evt_mcphub_[a-f0-9]{64}$/);
    expect(deliveries[1].webhookId).toBe(deliveries[1].eventId);
  });

  it('verifies a pending relay renewal after the previous lease expires', async () => {
    let verificationCount = 0;
    let advanceClock = () => {};
    const { hubUrl, params, subscribe, upstream } = await startPrototype(
      () => 204,
      async () => {
        if (++verificationCount === 2) advanceClock();
      },
      undefined,
      true,
    );
    const response = await rpc(hubUrl, 'events/subscribe', { ...params, ttlMs: 5000 }, bearer);
    const first = (await response.json()).result;
    expect(first.id).toBeDefined();
    const realNow = Date.now;
    advanceClock = () => {
      const offset = Date.parse(first.refreshBefore) - realNow() + 1;
      jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    };
    expect((await (await subscribe()).json()).result).toMatchObject({ id: first.id });
    expect(await upstream.publish('after-lease-renewal')).toBe('delivered');
  });

  it('rejects private relay receivers even when the origin is configured', async () => {
    const { hubUrl, params, upstream } = await startPrototype(
      () => 204,
      undefined,
      undefined,
      true,
    );
    const response = await rpc(
      hubUrl,
      'events/subscribe',
      {
        ...params,
        delivery: { ...params.delivery, url: 'https://127.0.0.1/callback' },
      },
      bearer,
    );
    expect((await response.json()).error.code).toBe(-32603);
    expect(upstream.callbackUrl).toBeUndefined();
  });

  it('supports an imported bearer key longer than the HKDF context limit', async () => {
    const { hubUrl, params } = await startPrototype(() => 204);
    const importedToken = 'legacy-'.padEnd(1200, 'a');
    await getBearerKeyDao().update(keyId, { token: importedToken });
    const response = await rpc(hubUrl, 'events/subscribe', params, importedToken);
    expect((await response.json()).result).toMatchObject({ id: 'prototype-subscription' });
  });
});
