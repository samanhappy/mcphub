import { findRouteGroup, isGroupRouteId } from '../utils/routeGroup.js';
import { Request, Response } from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from '@modelcontextprotocol/node';
import { SSEServerTransport } from '@modelcontextprotocol/server-legacy/sse';
import {
  SERVER_INFO_META_KEY,
  SUBSCRIPTION_ID_META_KEY,
  Transport,
  createMcpHandler,
  isInitializeRequest,
  isLegacyRequest,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  deleteMcpServer,
  getMcpServer,
  subscribeResourceForClient,
  withKeyAllowedServers,
  withPersonalKeyServers,
} from './mcpService.js';
import type { ResourceSubscriptionHandle } from './mcpResourceSubscriptions.js';
import { listVisiblePersonalKeyServers } from './personalKeyServerScope.js';
import { mcpEventBus } from './mcpEventBus.js';
import config from '../config/index.js';
import { JWT_SECRET } from '../config/jwt.js';
import { safeCompare } from '../utils/safeCompare.js';
import {
  getBearerKeyDao,
  getOAuthTokenDao,
  getServerDao,
  getSystemConfigDao,
  getUserDao,
} from '../dao/index.js';
import { UserContextService } from './userContextService.js';
import { RequestContextService, type RequestContext } from './requestContextService.js';
import { IUser, IGroup, BearerKey, BearerKeyKind } from '../types/index.js';
import type { SystemConfig } from '../types/index.js';
import { isOAuthServerEnabled } from './oauthServerService.js';
import { getVerifiedOAuthActorForUser, resolveOAuthUserFromToken } from '../utils/oauthBearer.js';
import type { AuthMethod, AuthorizationRouteKind, VerifiedActor } from './authorization/types.js';
import { bearerKeyMatches } from '../utils/bearerKeyToken.js';
import { isBearerKeyExpired } from '../utils/bearerKeyExpiry.js';
import { scheduleBearerKeyUsage } from '../utils/bearerKeyUsage.js';
import {
  getBearerAuthHeaderValue,
  getBearerTokenFromHeaders,
  getForwardAuthTokenFromHeaders,
  parseBearerAuthorization,
  resolveBearerAuthHeaderName,
} from '../utils/bearerAuth.js';
import {
  HostedAuthUnavailableError,
  isHostedApiKey,
  validateHostedBearer,
} from './hostedAuthService.js';
import type { HostedAuthContext } from './hostedAuthService.js';
import { isHostedModeEnabled } from './hostedMode.js';
import type { McpEventsPrincipal, McpEventsRequestAuthorization } from './mcpEventsService.js';
import { authenticateForwardAuthToken } from './forwardAuthService.js';
import { authenticateInboundIdentity } from './inboundIdentity.js';
import { grantRequestScopedAccess, type RequestScopedGrantSet } from './requestScopedRuntime.js';
import { getPublicResourceUrl, getResourceMetadataUrl } from '../utils/protectedResource.js';
import { logger } from '../utils/logger.js';
import { isUserAccessAllowed } from '../utils/userSession.js';
import { isReplicaMode } from '../utils/replicaMode.js';

export interface SessionOwner {
  username?: string;
  keyId?: string;
  hostedUserId?: string;
  hostedApiKeyId?: string;
}

export interface SessionContext {
  transport: Transport;
  group: string;
  needsInitialization?: boolean;
  owner?: SessionOwner;
  keyId?: string;
  keyName?: string;
  excludedServerNames?: string[];
  hostedAuth?: HostedAuthContext;
  /**
   * Protected-resource URI resolved on the request that opened the session.
   * Legacy SSE authenticates the GET on `/sse/:group` and then sends MCP
   * traffic to a different URL (`/messages`), so the follow-up POST must be
   * validated against the URI that actually authorized the session.
   */
  resourceUri?: string;
}

export const transports: {
  [sessionId: string]: SessionContext;
} = {};

const SESSION_NOT_FOUND_CODE = -32001;
const SESSION_NOT_FOUND_MESSAGE = 'Session not found. Please reinitialize the session.';

/**
 * Label recorded in the activity log's API key field when a request was
 * authenticated via an OAuth bearer token (no static API key was presented).
 * OAuth requests have no keyId/keyName of their own, so this surfaces the
 * authentication method instead of leaving the field blank.
 */
const OAUTH_AUTH_METHOD_LABEL = 'OAuth';
const FORWARD_AUTH_METHOD_LABEL = 'Forward auth';

type RehydratableWebStandardTransport = {
  sessionId?: string;
  _initialized?: boolean;
};

// Session creation locks to prevent concurrent session creation conflicts
const sessionCreationLocks: { [sessionId: string]: Promise<NodeStreamableHTTPServerTransport> } =
  {};

const MAX_MODERN_RESOURCE_SUBSCRIPTIONS = 1024;
const MODERN_SSE_KEEP_ALIVE_MS = 15_000;

const modernSubscriptionFilterSchema = z.object({
  toolsListChanged: z.boolean().optional(),
  promptsListChanged: z.boolean().optional(),
  resourcesListChanged: z.boolean().optional(),
  resourceSubscriptions: z.array(z.string()).optional(),
});

interface ActiveModernResourceStream {
  scopeKey: string;
  subscriptionId: string | number;
  teardown: (graceful: boolean) => void;
}

interface ModernResourceStreamBucket {
  streams: Set<ActiveModernResourceStream>;
  /** True once two+ concurrent streams shared this (scopeKey, subscriptionId). */
  ambiguous: boolean;
}

const activeModernResourceStreams = new Set<ActiveModernResourceStream>();
const activeModernResourceStreamsByKey = new Map<string, ModernResourceStreamBucket>();
// Propagates Node HTTP/socket disconnect signals into serveModernResourceSubscription
// without modifying the SDK's toNodeHandler adapter signature.
const modernRequestDisconnectSignal = new AsyncLocalStorage<AbortSignal>();

const createCombinedAbortSignal = (
  primary: AbortSignal,
  secondary?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } => {
  if (!secondary || secondary === primary) {
    return { signal: primary, cleanup: () => undefined };
  }
  // Avoid AbortSignal.any(), which retains registry entries on Node 22/24.
  const controller = new AbortController();
  const onAbort = (event: Event) => {
    cleanup();
    const target = event.target as AbortSignal | null;
    controller.abort(target?.reason);
  };
  const cleanup = () => {
    primary.removeEventListener('abort', onAbort);
    secondary.removeEventListener('abort', onAbort);
  };
  if (primary.aborted) {
    controller.abort(primary.reason);
  } else if (secondary.aborted) {
    controller.abort(secondary.reason);
  } else {
    primary.addEventListener('abort', onAbort, { once: true });
    secondary.addEventListener('abort', onAbort, { once: true });
  }
  return { signal: controller.signal, cleanup };
};

const getModernStreamKey = (scopeKey: string, subscriptionId: string | number): string =>
  `${scopeKey}\0${String(subscriptionId)}`;

const cancelModernResourceSubscription = (
  scopeKey: string,
  requestId: unknown,
): void => {
  if (typeof requestId !== 'string' && typeof requestId !== 'number') return;
  const bucket = activeModernResourceStreamsByKey.get(getModernStreamKey(scopeKey, requestId));
  // Multiple independent stateless clients sharing the same bearer key can reuse
  // the same JSON-RPC listen id (e.g. "listen:0"). Once two streams collide on
  // the same key, a delayed notifications/cancelled from the first client can
  // arrive after its HTTP disconnect already removed it from the bucket—never
  // cancel the surviving sibling by id; rely on HTTP stream abort instead.
  if (bucket && !bucket.ambiguous && bucket.streams.size === 1) {
    const [only] = bucket.streams;
    only.teardown(false);
  }
};

const serveModernResourceSubscription = async (
  message: { id: string | number; method: string; params?: { notifications?: unknown } },
  requestSignal: AbortSignal,
  disconnectSignal?: AbortSignal,
): Promise<globalThis.Response | undefined> => {
  const { signal, cleanup: cleanupCombinedSignal } = createCombinedAbortSignal(
    requestSignal,
    disconnectSignal,
  );
  const parsed = modernSubscriptionFilterSchema.safeParse(message.params?.notifications);
  if (!parsed.success) {
    cleanupCombinedSignal();
    // Let the SDK handler return the standard -32602 error response.
    return undefined;
  }
  const filter = parsed.data;
  if (!filter.resourceSubscriptions || filter.resourceSubscriptions.length === 0) {
    cleanupCombinedSignal();
    return undefined;
  }

  const subscriptionId = message.id;
  if (activeModernResourceStreams.size >= MAX_MODERN_RESOURCE_SUBSCRIPTIONS) {
    cleanupCombinedSignal();
    return globalThis.Response.json(
      {
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Subscription limit reached' },
        id: subscriptionId,
      },
      { status: 200 },
    );
  }

  const requestContext = RequestContextService.getInstance().getRequestContext();
  const group = requestContext?.group;
  const scopeKey = `${requestContext?.clientStateScope ?? ''}\0${group ?? ''}`;
  const server = await getMcpServer(undefined, group);
  const capabilities = server.getCapabilities();
  const serverInfo = {
    name: (server as unknown as { _serverInfo?: { name?: string; version?: string } })._serverInfo
      ?.name ?? config.mcpHubName,
    version:
      (server as unknown as { _serverInfo?: { name?: string; version?: string } })._serverInfo
        ?.version ?? config.mcpHubVersion,
  };
  await server.close().catch(() => undefined);

  const honoredListChanged = {
    ...(filter.toolsListChanged === true && capabilities?.tools?.listChanged === true
      ? { toolsListChanged: true }
      : {}),
    ...(filter.promptsListChanged === true && capabilities?.prompts?.listChanged === true
      ? { promptsListChanged: true }
      : {}),
    ...(filter.resourcesListChanged === true && capabilities?.resources?.listChanged === true
      ? { resourcesListChanged: true }
      : {}),
  };
  const hasListChanged = Object.keys(honoredListChanged).length > 0;

  const encoder = new TextEncoder();
  const uniqueUris = [...new Set(filter.resourceSubscriptions)];
  const activeHandles = new Map<string, ResourceSubscriptionHandle>();
  const pendingFrames: string[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let ackSent = false;
  let closed = false;
  let unsubscribeBus: (() => void) | undefined;
  let keepAliveTimer: NodeJS.Timeout | undefined;
  let abortCleanup: (() => void) | undefined;
  let streamEntry: ActiveModernResourceStream | undefined;

  const formatNotificationFrame = (method: string, params?: Record<string, unknown>): string =>
    `event: message\ndata: ${JSON.stringify({
      jsonrpc: '2.0',
      method,
      params: {
        ...params,
        _meta: {
          ...(params?._meta && typeof params._meta === 'object' ? params._meta : {}),
          [SUBSCRIPTION_ID_META_KEY]: subscriptionId,
        },
      },
    })}\n\n`;

  const writeFrame = (frame: string): void => {
    if (closed || !controller) return;
    try {
      controller.enqueue(encoder.encode(frame));
    } catch (error) {
      logger.warn('[MCP 2026] Failed to enqueue subscription SSE frame:', error);
    }
  };

  const teardown = (graceful: boolean): void => {
    if (closed) return;
    if (graceful && ackSent) {
      writeFrame(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: subscriptionId,
          result: {
            resultType: 'complete',
            _meta: {
              [SUBSCRIPTION_ID_META_KEY]: subscriptionId,
              [SERVER_INFO_META_KEY]: serverInfo,
            },
          },
        })}\n\n`,
      );
    }
    closed = true;
    try {
      unsubscribeBus?.();
    } catch {
      // Ignore bus cleanup errors on teardown.
    }
    unsubscribeBus = undefined;
    if (keepAliveTimer !== undefined) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = undefined;
    }
    abortCleanup?.();
    abortCleanup = undefined;
    if (streamEntry) {
      activeModernResourceStreams.delete(streamEntry);
      const key = getModernStreamKey(streamEntry.scopeKey, streamEntry.subscriptionId);
      const bucket = activeModernResourceStreamsByKey.get(key);
      if (bucket) {
        bucket.streams.delete(streamEntry);
        if (bucket.streams.size === 0) {
          activeModernResourceStreamsByKey.delete(key);
        }
      }
      streamEntry = undefined;
    }
    const handles = [...activeHandles.values()];
    activeHandles.clear();
    for (const handle of handles) {
      void handle.unsubscribe().catch(() => undefined);
    }
    try {
      controller?.close();
    } catch {
      // Stream may already be closed by the client.
    }
  };

  const streamKey = getModernStreamKey(scopeKey, subscriptionId);
  streamEntry = { scopeKey, subscriptionId, teardown };
  activeModernResourceStreams.add(streamEntry);
  let bucket = activeModernResourceStreamsByKey.get(streamKey);
  if (!bucket) {
    bucket = { streams: new Set(), ambiguous: false };
    activeModernResourceStreamsByKey.set(streamKey, bucket);
  }
  bucket.streams.add(streamEntry);
  if (bucket.streams.size > 1) {
    bucket.ambiguous = true;
  }

  if (signal.aborted) {
    teardown(false);
    return new globalThis.Response(null, { status: 499 });
  }
  const onAbort = () => teardown(false);
  signal.addEventListener('abort', onAbort, { once: true });
  abortCleanup = () => {
    signal.removeEventListener('abort', onAbort);
    cleanupCombinedSignal();
  };

  if (capabilities?.resources?.subscribe === true) {
    for (const uri of uniqueUris) {
      if (closed || signal.aborted) break;
      try {
        const handle = await subscribeResourceForClient({
          uri,
          extra: {
            group: group ?? '',
            requestInfo: requestContext,
          },
          sessionId: `modern:${randomUUID()}`,
          protocol: 'modern',
          downstreamSubscriptionId: subscriptionId,
          signal,
          deliver: (event) => {
            if (closed) return;
            const frame = formatNotificationFrame('notifications/resources/updated', {
              uri: event.downstreamUri,
              ...(event.meta ? { _meta: event.meta } : {}),
            });
            if (!ackSent) {
              pendingFrames.push(frame);
            } else {
              writeFrame(frame);
            }
          },
          onRevoked: () => {
            activeHandles.delete(uri);
            if (ackSent && !hasListChanged && activeHandles.size === 0) {
              teardown(true);
            }
          },
        });
        if (closed || signal.aborted) {
          await handle.unsubscribe().catch(() => undefined);
          break;
        }
        activeHandles.set(uri, handle);
      } catch {
        // Unauthorized, missing, or unsupported URIs are omitted from the ack per spec.
      }
    }
  }

  if (closed || signal.aborted) {
    teardown(false);
    return new globalThis.Response(null, { status: 499 });
  }

  const readable = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      const honoredUris = [...activeHandles.keys()];
      const honored: Record<string, unknown> = {
        ...honoredListChanged,
        ...(honoredUris.length > 0 ? { resourceSubscriptions: honoredUris } : {}),
      };
      writeFrame(
        formatNotificationFrame('notifications/subscriptions/acknowledged', {
          notifications: honored,
        }),
      );
      ackSent = true;
      for (const frame of pendingFrames.splice(0)) {
        writeFrame(frame);
      }
      if (Object.keys(honored).length === 0) {
        teardown(true);
        return;
      }
      if (hasListChanged) {
        unsubscribeBus = mcpEventBus.subscribe((event) => {
          if (closed) return;
          if (event.kind === 'tools_list_changed' && honoredListChanged.toolsListChanged) {
            writeFrame(formatNotificationFrame('notifications/tools/list_changed'));
          } else if (
            event.kind === 'prompts_list_changed' &&
            honoredListChanged.promptsListChanged
          ) {
            writeFrame(formatNotificationFrame('notifications/prompts/list_changed'));
          } else if (
            event.kind === 'resources_list_changed' &&
            honoredListChanged.resourcesListChanged
          ) {
            writeFrame(formatNotificationFrame('notifications/resources/list_changed'));
          }
        });
      }
      keepAliveTimer = setInterval(() => writeFrame(': keepalive\n\n'), MODERN_SSE_KEEP_ALIVE_MS);
      keepAliveTimer.unref?.();
    },
    cancel() {
      teardown(false);
    },
  });

  return new globalThis.Response(readable, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
};

let modernMcpHandler: ReturnType<typeof createMcpHandler> | undefined;
let modernMcpNodeHandler: ReturnType<typeof toNodeHandler> | undefined;

const getModernMcpNodeHandler = (): ReturnType<typeof toNodeHandler> => {
  if (modernMcpNodeHandler) {
    return modernMcpNodeHandler;
  }

  modernMcpHandler = createMcpHandler(
    async () => {
      const requestContextService = RequestContextService.getInstance();
      return getMcpServer(undefined, requestContextService.getGroupContext());
    },
    {
      legacy: 'reject',
      bus: mcpEventBus,
      onerror: (error) => {
        logger.error('[MCP 2026] Modern handler error:', error);
      },
    },
  );
  const { fetch } = modernMcpHandler;
  modernMcpNodeHandler = toNodeHandler(
    {
      fetch: async (request, options) => {
        const body = options?.parsedBody as
          | {
              id?: string | number;
              method?: string;
              params?: { requestId?: unknown; notifications?: unknown };
            }
          | undefined;
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          if (body.method === 'notifications/cancelled') {
            const requestContext = RequestContextService.getInstance().getRequestContext();
            const scopeKey = `${requestContext?.clientStateScope ?? ''}\0${requestContext?.group ?? ''}`;
            cancelModernResourceSubscription(scopeKey, body.params?.requestId);
          } else if (body.method === 'subscriptions/listen' && body.id !== undefined) {
            const response = await serveModernResourceSubscription(
              { id: body.id, method: body.method, params: body.params },
              request.signal,
              modernRequestDisconnectSignal.getStore(),
            );
            if (response) {
              return response;
            }
          }
        }
        const response = await fetch(request, options);
        const events = RequestContextService.getInstance().getRequestContext()?.eventsAuthorization;
        return events?.headerMismatch && response.status === 200
          ? new globalThis.Response(response.body, { status: 400, headers: response.headers })
          : response;
      },
    },
    {
      onerror: (error) => {
        logger.error('[MCP 2026] Node adapter error:', error);
      },
    },
  );

  return modernMcpNodeHandler;
};

export const closeModernMcpHandler = async (): Promise<void> => {
  for (const stream of [...activeModernResourceStreams]) {
    stream.teardown(true);
  }
  if (modernMcpHandler) {
    await modernMcpHandler.close();
  }
  modernMcpHandler = undefined;
  modernMcpNodeHandler = undefined;
};

export const getGroup = (sessionId: string): string => {
  return transports[sessionId]?.group || '';
};

export const getSessionContext = (
  sessionId: string,
): { group: string; keyId?: string; keyName?: string } => {
  const session = transports[sessionId];
  return {
    group: session?.group || '',
    keyId: session?.keyId,
    keyName: session?.keyName,
  };
};

const cleanupSessionState = (sessionId: string): void => {
  const session = transports[sessionId];
  if (session?.transport && typeof session.transport.close === 'function') {
    session.transport.close().catch((err) => {
      logger.error('[SESSION] Error closing transport during cleanup for %s:', sessionId, err);
    });
  }
  delete transports[sessionId];
  deleteMcpServer(sessionId);
};

const HTTP_SESSION_IDLE_MS = 60 * 60 * 1000;
const httpActivity = new WeakMap<Transport, { active: number; idleSince: number }>();

// The SDK can return before the response stream ends. Count concurrent responses
// until Node closes them, including standalone GET streams and aborted requests.
const trackHttpResponse = (transport: Transport, res: Response): void => {
  if (!(transport instanceof NodeStreamableHTTPServerTransport)) return;
  const activity = httpActivity.get(transport) ?? { active: 0, idleSince: Date.now() };
  httpActivity.set(transport, activity);
  if (res.destroyed) return;
  activity.active++;
  res.once('close', () => {
    if (--activity.active === 0) activity.idleSince = Date.now();
  });
};

export const sweepIdleHttpSessions = (now = Date.now()): void => {
  for (const [id, session] of Object.entries(transports)) {
    const activity = httpActivity.get(session.transport);
    if (activity && activity.active === 0 && now - activity.idleSince >= HTTP_SESSION_IDLE_MS) {
      cleanupSessionState(id);
    }
  }
};

setInterval(sweepIdleHttpSessions, 60_000).unref();

const sendSessionNotFoundJsonRpc = (res: Response): void => {
  res.status(404).json({
    jsonrpc: '2.0',
    error: {
      code: SESSION_NOT_FOUND_CODE,
      message: SESSION_NOT_FOUND_MESSAGE,
    },
    id: null,
  });
};

const sendSessionNotFoundText = (res: Response): void => {
  res.status(404).send(SESSION_NOT_FOUND_MESSAGE);
};

const rehydrateRebuiltTransport = (
  transport: NodeStreamableHTTPServerTransport,
  sessionId: string,
): boolean => {
  const transportRecord = transport as unknown as Record<string, unknown>;
  const internalTransport = transportRecord._webStandardTransport as
    | RehydratableWebStandardTransport
    | undefined;

  if (!internalTransport) {
    return false;
  }

  internalTransport.sessionId = sessionId;
  internalTransport._initialized = true;

  return true;
};

type BearerAuthResult =
  | {
      valid: true;
      user?: IUser;
      keyId?: string;
      keyName?: string;
      kind?: BearerKeyKind;
      authMethod?: AuthMethod;
      verifiedActor?: VerifiedActor;
      excludedServerNames?: string[];
      allowedServerNames?: readonly string[];
      allowedServerIds?: readonly string[];
      hostedAuth?: HostedAuthContext;
      requestScopedGrants?: RequestScopedGrantSet;
      credentialFingerprint?: string;
    }
  | {
      valid: false;
      reason: 'missing' | 'invalid' | 'forbidden' | 'unavailable';
    };

const resolveMcpRouteKind = (group?: string): AuthorizationRouteKind | undefined => {
  if (!group) {
    return 'mcp_global';
  }
  if (group === '$smart' || group.startsWith('$smart/')) {
    return 'mcp_smart';
  }
  return undefined;
};

const normalizeBearerScopeParam = (groupParam?: string): string | undefined => {
  if (!groupParam) {
    return undefined;
  }

  if (groupParam.startsWith('$smart/')) {
    const targetGroup = groupParam.substring(7).trim();
    return targetGroup || undefined;
  }

  if (groupParam === '$smart') {
    return undefined;
  }

  return groupParam;
};

const getRequestSessionId = (req: Request): string | undefined =>
  (req.headers['mcp-session-id'] || req.query.sessionId) as string | undefined;

const attachSessionGroupToRequest = (req: Request): void => {
  const sessionId = getRequestSessionId(req);
  const sessionGroup = sessionId ? transports[sessionId]?.group : undefined;
  if (sessionGroup && !req.params.group) {
    req.params.group = sessionGroup;
  }
};

/**
 * Resolve the protected-resource URI an OAuth bearer token must be bound to.
 *
 * A legacy SSE client authenticates `GET /sse/:group` and is then handed a
 * `POST /messages?sessionId=...` endpoint. Those are different URLs, so the
 * follow-up request must reuse the URI recorded when the session was opened
 * instead of deriving a new one from its own path. Sessions created by static
 * bearer keys are unaffected because key auth never consults the resource.
 */
const resolveExpectedResourceForRequest = (
  req: Request,
  systemConfig: SystemConfig | null,
  allowLegacySseSessionResource = false,
): string => {
  const sessionId = allowLegacySseSessionResource ? getRequestSessionId(req) : undefined;
  const sessionResourceUri = sessionId ? transports[sessionId]?.resourceUri : undefined;
  return sessionResourceUri || getPublicResourceUrl(req, systemConfig);
};

const groupRouteReferencesMatch = async (
  requestedGroup?: string,
  sessionGroup?: string,
): Promise<boolean> => {
  const normalizedRequestedGroup = normalizeBearerScopeParam(requestedGroup);
  const normalizedSessionGroup = normalizeBearerScopeParam(sessionGroup);
  if (normalizedRequestedGroup === normalizedSessionGroup) return true;
  if (!normalizedRequestedGroup || !normalizedSessionGroup) return false;

  const [requested, session] = await Promise.all([
    findRouteGroup(normalizedRequestedGroup),
    findRouteGroup(normalizedSessionGroup),
  ]);
  return Boolean(requested && session && requested.id === session.id);
};

const getGroupServerNames = (servers: unknown): string[] => {
  if (!Array.isArray(servers)) return [];
  return servers
    .map((server) => (typeof server === 'string' ? server : (server as { name?: string })?.name))
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
};

// 'exclude'-scoped keys deny named servers plus every member of a named group.
// Stale references fail safe: they only deny something that no longer exists.
const resolveExcludedServerNames = async (key: BearerKey): Promise<string[]> => {
  const excluded = new Set<string>(key.excludedServers ?? []);
  const excludedGroups = key.excludedGroups ?? [];
  if (excludedGroups.length === 0) return [...excluded];

  for (const reference of excludedGroups) {
    const group = await findBearerScopeGroup(reference);
    for (const name of getGroupServerNames(group?.servers)) {
      excluded.add(name);
    }
  }
  return [...excluded];
};

export const findBearerScopeGroup = findRouteGroup;

const isSmartRoutingRoute = (groupParam?: string): boolean =>
  groupParam === '$smart' || Boolean(groupParam?.startsWith('$smart/'));

// A personal 'servers' key names server IDs, so the route target is resolved
// against the owner's live visible servers instead of the raw parameter. Server
// routes are name-based everywhere else, so only a name match is accepted.
const isPersonalServerRouteAllowed = async (
  key: BearerKey,
  owner: IUser | null | undefined,
  routeParam: string,
): Promise<boolean> => {
  if (await findBearerScopeGroup(routeParam)) {
    return false;
  }
  const visible = await listVisiblePersonalKeyServers(owner ?? null);
  const matched = visible.find(({ name }) => name === routeParam);
  return Boolean(matched && key.allowedServers?.includes(matched.id));
};

const isBearerKeyAllowedForRequest = async (
  req: Request,
  key: BearerKey,
  resolvedGroup: IGroup | null | undefined,
  allowPersonalServerScope: boolean,
  allowServerScopedGlobalRoute: boolean,
  owner?: IUser | null,
): Promise<boolean> => {
  if (key.kind === 'user' && key.accessType === 'servers') {
    if (!allowPersonalServerScope || !key.allowedServers?.length) {
      return false;
    }
    // This key grants named servers only: the shared endpoint and per-server
    // routes are allowed, group and smart-routing routes are not.
    if (isSmartRoutingRoute(req.params?.group)) {
      return false;
    }
    const routeParam = normalizeBearerScopeParam(req.params?.group);
    return routeParam ? isPersonalServerRouteAllowed(key, owner, routeParam) : true;
  }
  if (key.kind === 'user' && key.accessType !== 'all' && key.accessType !== 'groups') {
    return false;
  }

  const paramValue =
    resolvedGroup !== undefined ? req.params.group : normalizeBearerScopeParam(req.params?.group);

  // accessType 'all' allows all requests
  if (key.accessType === 'all') {
    return true;
  }

  // No parameter value means global route. 'exclude' keys may use it; the
  // per-server exclusions are applied to the listings and calls themselves.
  // A 'servers' allowlist may use it too, bounded by the request scope that
  // filters every listing and call to the named servers.
  if (!paramValue) {
    if (key.accessType === 'exclude') {
      return true;
    }
    return (
      allowServerScopedGlobalRoute &&
      key.accessType === 'servers' &&
      Boolean(key.allowedServers?.length) &&
      !isSmartRoutingRoute(req.params?.group)
    );
  }

  try {
    const serverDao = getServerDao();
    const isExcludeScope = key.accessType === 'exclude';
    const excludedGroups = isExcludeScope ? (key.excludedGroups ?? []) : [];
    const excludedServers = isExcludeScope ? new Set(await resolveExcludedServerNames(key)) : null;

    // Step 1: Try to match as a group (by name or id), since group has higher priority
    const matchedGroup =
      resolvedGroup !== undefined ? resolvedGroup : await findBearerScopeGroup(paramValue);

    if (matchedGroup) {
      // Matched as a group
      if (isExcludeScope) {
        if (
          excludedGroups.includes(matchedGroup.name) ||
          excludedGroups.includes(matchedGroup.id)
        ) {
          return false;
        }
        const groupServerNames = getGroupServerNames(matchedGroup.servers);
        // Reject when nothing would remain, rather than exposing an empty catalog.
        if (
          groupServerNames.length > 0 &&
          groupServerNames.every((name) => excludedServers!.has(name))
        ) {
          return false;
        }
        return true;
      }

      // A UUID scope denotes an ID even when a legacy group uses it as a name.
      const allowedGroups = key.allowedGroups ?? [];
      const groupAllowed =
        allowedGroups.includes(matchedGroup.id) ||
        (key.kind !== 'user' &&
          !isGroupRouteId(matchedGroup.name) &&
          allowedGroups.includes(matchedGroup.name));
      if (key.accessType === 'groups') return groupAllowed;

      if (key.accessType === 'servers') {
        // For server-scoped keys, the group is only accessible when every
        // server in it is allowed (full containment). A key scoped to one
        // group member must not gain access to the whole group (GHSA-454m-4vm6-842f).
        const allowedServers = key.allowedServers || [];
        if (allowedServers.length === 0) {
          return false;
        }

        if (!Array.isArray(matchedGroup.servers)) {
          return false;
        }

        const groupServerNames = matchedGroup.servers.map((server) =>
          typeof server === 'string' ? server : server.name,
        );
        if (groupServerNames.length === 0) {
          return false;
        }
        return groupServerNames.every((name) => allowedServers.includes(name));
      }

      if (key.accessType === 'custom') {
        // For custom-scoped keys, check if the group is allowed OR if any server in the group is allowed
        const allowedServers = key.allowedServers || [];
        if (groupAllowed) {
          return true;
        }

        // Check if any server in the group is allowed. Require full
        // containment: a key scoped to one group member must not gain access
        // to the whole group (GHSA-454m-4vm6-842f).
        if (allowedServers.length > 0 && Array.isArray(matchedGroup.servers)) {
          const groupServerNames = matchedGroup.servers.map((server) =>
            typeof server === 'string' ? server : server.name,
          );
          if (groupServerNames.length === 0) {
            return false;
          }
          return groupServerNames.every((name) => allowedServers.includes(name));
        }

        return false;
      }

      // Unknown accessType with matched group
      return false;
    }

    // Step 2: Not a group, try to match as a server name
    const matchedServer = await serverDao.findById(paramValue);

    if (matchedServer) {
      // Matched as a server
      if (isExcludeScope) {
        return !excludedServers!.has(matchedServer.name);
      }

      if (key.accessType === 'groups') {
        // For group-scoped keys, server access is not allowed
        return false;
      }

      if (key.accessType === 'servers' || key.accessType === 'custom') {
        // For server-scoped or custom-scoped keys, check if the server is in allowedServers
        const allowedServers = key.allowedServers || [];
        return allowedServers.includes(matchedServer.name);
      }

      // Unknown accessType with matched server
      return false;
    }

    // Step 3: Not a valid group or server, deny access
    logger.warn(
      `Bearer key access denied: parameter '${paramValue}' does not match any group or server`,
    );
    return false;
  } catch (error) {
    logger.error('Error checking bearer key request access:', error);
    return false;
  }
};

const attachExcludedServerNames = async (
  key: BearerKey,
  result: Extract<BearerAuthResult, { valid: true }>,
): Promise<Extract<BearerAuthResult, { valid: true }>> => {
  if (key.kind === 'user' || key.accessType !== 'exclude') {
    return result;
  }
  return { ...result, excludedServerNames: await resolveExcludedServerNames(key) };
};

// 'servers'-scoped system keys expose only the servers named on the key.
const attachAllowedServerNames = (
  key: BearerKey,
  result: Extract<BearerAuthResult, { valid: true }>,
): Extract<BearerAuthResult, { valid: true }> => {
  if (key.kind === 'user' || key.accessType !== 'servers' || !key.allowedServers?.length) {
    return result;
  }
  return { ...result, allowedServerNames: [...key.allowedServers] };
};

const resolveUserLevelKeyUser = async (req: Request, key: BearerKey): Promise<BearerAuthResult> => {
  if (key.kind !== 'user') {
    return {
      valid: true,
      keyId: key.id,
      keyName: key.name,
      kind: key.kind || 'system',
      authMethod: 'bearer_key_system',
    };
  }

  if (!key.owner) {
    return { valid: false, reason: 'invalid' };
  }

  const user = await getUserDao().findByUsername(key.owner);
  if (!user || !(await isUserAccessAllowed(user))) {
    return { valid: false, reason: 'invalid' };
  }

  const requestedUsername = req.params.user;
  if (requestedUsername && requestedUsername !== user.username) {
    return { valid: false, reason: 'forbidden' };
  }

  return {
    valid: true,
    user,
    keyId: key.id,
    keyName: key.name,
    kind: 'user',
    authMethod: 'bearer_key_user',
    ...(key.accessType === 'servers' ? { allowedServerIds: key.allowedServers ?? [] } : {}),
  };
};

// User routes only accept the matching user, whichever credential selected it.
const oauthUserResult = (req: Request, user: IUser): BearerAuthResult => {
  const requestedUsername = req.params.user;
  if (requestedUsername && requestedUsername !== user.username) {
    return { valid: false, reason: 'forbidden' };
  }
  const actor =
    typeof getVerifiedOAuthActorForUser === 'function'
      ? getVerifiedOAuthActorForUser(user)
      : undefined;
  return {
    valid: true,
    user,
    keyName: OAUTH_AUTH_METHOD_LABEL,
    authMethod: 'oauth_server',
    ...(actor ? { verifiedActor: actor } : {}),
  };
};

// A resolved group (or null) binds REST callers to literal route names instead
// of interpreting MCP smart-routing aliases or re-resolving the route.
export const validateBearerAuth = async (
  req: Request,
  resolvedGroup?: IGroup | null,
  {
    stateless = false,
    allowPersonalServerScope = false,
    allowServerScopedGlobalRoute = false,
    allowLegacySseSessionResource = false,
  }: {
    stateless?: boolean;
    allowPersonalServerScope?: boolean;
    allowServerScopedGlobalRoute?: boolean;
    allowLegacySseSessionResource?: boolean;
  } = {},
): Promise<BearerAuthResult> => {
  const systemConfigDao = getSystemConfigDao();
  const systemConfig = await systemConfigDao.get();
  const enableBearerAuth = systemConfig?.routing?.enableBearerAuth ?? true;

  const bearerKeyDao = getBearerKeyDao();
  const enabledKeys = (await bearerKeyDao.findEnabled()).filter((key) => !isBearerKeyExpired(key));

  const authHeader = getBearerAuthHeaderValue(req.headers, systemConfig);
  const hasBearerHeader = parseBearerAuthorization(authHeader) !== null;
  const standardAuthHeader = getBearerAuthHeaderValue(req.headers, null);
  const hostedAuthHeader =
    parseBearerAuthorization(standardAuthHeader) !== null ? standardAuthHeader : authHeader;
  const presentedToken = hasBearerHeader
    ? getBearerTokenFromHeaders(req.headers, systemConfig)
    : null;

  if (isHostedModeEnabled()) {
    const hostedToken = parseBearerAuthorization(hostedAuthHeader);

    if (!hostedToken) {
      return { valid: false, reason: 'missing' };
    }
    if (!isHostedApiKey(hostedToken)) {
      return { valid: false, reason: 'invalid' };
    }

    try {
      const hostedAuth = await validateHostedBearer(hostedToken);
      if (!hostedAuth) {
        return { valid: false, reason: 'invalid' };
      }

      return {
        valid: true,
        user: { username: hostedAuth.userId, password: '', isAdmin: true },
        keyId: hostedAuth.apiKeyId,
        keyName: hostedAuth.apiKeyPrefix,
        kind: 'system',
        authMethod: 'hosted_key',
        hostedAuth,
      };
    } catch (error) {
      if (error instanceof HostedAuthUnavailableError) {
        return { valid: false, reason: 'unavailable' };
      }
      throw error;
    }
  }

  // Forward auth runs before keys and OAuth tokens: a JWT from the configured
  // issuer either authenticates here or is rejected, with no fallback.
  let requestScopedGrants: RequestScopedGrantSet | undefined;
  const forwardAuthResult = await authenticateForwardAuthToken(
    getForwardAuthTokenFromHeaders(req.headers, systemConfig),
    systemConfig,
    stateless
      ? (payload, token) => {
          requestScopedGrants = grantRequestScopedAccess(payload, token);
        }
      : undefined,
  );
  if (forwardAuthResult.status === 'rejected') {
    return { valid: false, reason: 'invalid' };
  }
  if (forwardAuthResult.status === 'authenticated') {
    const requestedUsername = req.params.user;
    if (requestedUsername && requestedUsername !== forwardAuthResult.user.username) {
      return { valid: false, reason: 'forbidden' };
    }
    logger.log('Authenticated request using forward-auth JWT');
    return {
      valid: true,
      user: forwardAuthResult.user,
      keyName: FORWARD_AUTH_METHOD_LABEL,
      authMethod: 'forward_auth',
      ...(forwardAuthResult.actor ? { verifiedActor: forwardAuthResult.actor } : {}),
      requestScopedGrants,
    };
  }

  // Pluggable inbound identity strategies run after built-in JWKS forward auth
  // and before bearer keys/OAuth: a claimed request never falls back.
  const inboundIdentityResult = await authenticateInboundIdentity({
    headers: req.headers,
    systemConfig,
    surface: 'mcp',
  });
  if (inboundIdentityResult.status === 'rejected') {
    return { valid: false, reason: 'invalid' };
  }
  if (inboundIdentityResult.status === 'authenticated') {
    const requestedUsername = req.params.user;
    if (requestedUsername && requestedUsername !== inboundIdentityResult.user.username) {
      return { valid: false, reason: 'forbidden' };
    }
    logger.log(
      `Authenticated request using inbound identity strategy "${inboundIdentityResult.strategyId}"`,
    );
    return {
      valid: true,
      user: inboundIdentityResult.user,
      keyName: `${FORWARD_AUTH_METHOD_LABEL} (${inboundIdentityResult.strategyId})`,
      authMethod: 'forward_auth',
      ...(inboundIdentityResult.actor ? { verifiedActor: inboundIdentityResult.actor } : {}),
      ...(inboundIdentityResult.credentialFingerprint
        ? { credentialFingerprint: inboundIdentityResult.credentialFingerprint }
        : {}),
    };
  }

  if (!enableBearerAuth) {
    if (!hasBearerHeader) {
      return { valid: true };
    }

    const token = presentedToken;
    if (!token) {
      return { valid: true };
    }

    const matchingKey = enabledKeys.find((key) => bearerKeyMatches(key, token));
    if (matchingKey) {
      const userKeyResult = await resolveUserLevelKeyUser(req, matchingKey);
      if (!userKeyResult.valid) {
        return matchingKey.kind === 'user' ? userKeyResult : { valid: true };
      }
      const allowed = await isBearerKeyAllowedForRequest(
        req,
        matchingKey,
        resolvedGroup,
        allowPersonalServerScope,
        allowServerScopedGlobalRoute,
        userKeyResult.user,
      );
      if (allowed) {
        scheduleBearerKeyUsage(matchingKey.id);
        logger.log(
          `Bearer key recognized (auth disabled): id=${matchingKey.id}, name=${matchingKey.name}, accessType=${matchingKey.accessType}`,
        );
        return attachAllowedServerNames(
          matchingKey,
          await attachExcludedServerNames(matchingKey, userKeyResult),
        );
      }

      logger.warn(
        `Bearer key matched but rejected due to scope restrictions (auth disabled): id=${matchingKey.id}, name=${matchingKey.name}, accessType=${matchingKey.accessType}`,
      );
      return matchingKey.kind === 'user' || resolvedGroup !== undefined
        ? { valid: false, reason: 'invalid' }
        : { valid: true };
    }

    const oauthUser = await resolveOAuthUserFromToken(
      token,
      resolveExpectedResourceForRequest(req, systemConfig, allowLegacySseSessionResource),
    );
    if (oauthUser) {
      logger.log('Recognized OAuth bearer token (auth disabled)');
      return oauthUserResult(req, oauthUser);
    }

    if (isOAuthServerEnabled()) {
      const grant = await getOAuthTokenDao().findByAccessToken(token);
      if (grant && (await getUserDao().findByUsername(grant.username))?.disabled) {
        return { valid: false, reason: 'invalid' };
      }
    }
    return { valid: true };
  }

  if (!hasBearerHeader) {
    return { valid: false, reason: 'missing' };
  }

  const token = presentedToken;
  if (!token) {
    return { valid: false, reason: 'missing' };
  }

  if (enabledKeys.length === 0) {
    const oauthUser = await resolveOAuthUserFromToken(
      token,
      resolveExpectedResourceForRequest(req, systemConfig, allowLegacySseSessionResource),
    );
    if (oauthUser) {
      logger.log('Authenticated request using OAuth bearer token without configured keys');
      return oauthUserResult(req, oauthUser);
    }

    logger.warn(
      'Bearer authentication failed: no configured keys and token is not a valid OAuth token',
    );
    return { valid: false, reason: 'invalid' };
  }

  const matchingKey = enabledKeys.find((key) => bearerKeyMatches(key, token));
  if (matchingKey) {
    const userKeyResult = await resolveUserLevelKeyUser(req, matchingKey);
    if (!userKeyResult.valid) {
      return userKeyResult;
    }
    const allowed = await isBearerKeyAllowedForRequest(
      req,
      matchingKey,
      resolvedGroup,
      allowPersonalServerScope,
      allowServerScopedGlobalRoute,
      userKeyResult.user,
    );
    if (!allowed) {
      logger.warn(
        `Bearer key rejected due to scope restrictions: id=${matchingKey.id}, name=${matchingKey.name}, accessType=${matchingKey.accessType}`,
      );
      return { valid: false, reason: 'invalid' };
    }

    scheduleBearerKeyUsage(matchingKey.id);
    logger.log(
      `Bearer key authenticated: id=${matchingKey.id}, name=${matchingKey.name}, accessType=${matchingKey.accessType}`,
    );
    return attachAllowedServerNames(
      matchingKey,
      await attachExcludedServerNames(matchingKey, userKeyResult),
    );
  }

  const oauthUser = await resolveOAuthUserFromToken(
    token,
    resolveExpectedResourceForRequest(req, systemConfig, allowLegacySseSessionResource),
  );
  if (oauthUser) {
    logger.log('Authenticated request using OAuth bearer token (no matching static key)');
    return oauthUserResult(req, oauthUser);
  }

  logger.warn('Bearer authentication failed: token did not match any key or OAuth user');
  return { valid: false, reason: 'invalid' };
};

const buildSessionOwner = (
  username: string | undefined,
  bearerAuthResult: Extract<BearerAuthResult, { valid: true }>,
): SessionOwner => ({
  username,
  keyId: bearerAuthResult.keyId,
  hostedUserId: bearerAuthResult.hostedAuth?.userId,
  hostedApiKeyId: bearerAuthResult.hostedAuth?.apiKeyId,
});

const sessionOwnerMatches = (
  sessionOwner: SessionOwner | undefined,
  currentOwner: SessionOwner,
): boolean => {
  if (!sessionOwner) {
    return true;
  }
  return (
    sessionOwner.username === currentOwner.username &&
    sessionOwner.keyId === currentOwner.keyId &&
    sessionOwner.hostedUserId === currentOwner.hostedUserId &&
    sessionOwner.hostedApiKeyId === currentOwner.hostedApiKeyId
  );
};

const getSessionOwnerHmacKey = (): Buffer =>
  createHmac('sha256', JWT_SECRET).update('mcphub:legacy-session-owner:v1').digest();

const signSessionOwnerTag = (nonce: string, owner?: SessionOwner): string => {
  const token = jwt.sign(
    {
      n: nonce,
      u: owner?.username ?? '',
      k: owner?.keyId ?? '',
      hu: owner?.hostedUserId ?? '',
      hk: owner?.hostedApiKeyId ?? '',
    },
    getSessionOwnerHmacKey(),
    { algorithm: 'HS256', noTimestamp: true },
  );
  return token.split('.')[2];
};

/**
 * Create a legacy Streamable HTTP session ID cryptographically bound to its
 * original authenticated owner so recovery (`enableSessionRebuild`) can verify
 * ownership without keeping session state in memory.
 */
export const createOwnerBoundSessionId = (owner?: SessionOwner): string => {
  const nonce = randomUUID();
  const tag = signSessionOwnerTag(nonce, owner);
  return `${nonce}.${tag}`;
};

const verifySessionRebuildOwner = (sessionId: string, currentOwner?: SessionOwner): boolean => {
  const dotIndex = sessionId.indexOf('.');
  if (dotIndex <= 0 || dotIndex !== sessionId.lastIndexOf('.')) {
    return false;
  }
  const nonce = sessionId.slice(0, dotIndex);
  const providedTag = sessionId.slice(dotIndex + 1);
  if (!providedTag) {
    return false;
  }
  const expectedTag = signSessionOwnerTag(nonce, currentOwner);
  return safeCompare(providedTag, expectedTag);
};

// Recheck every request, including existing sessions and smart group routes.
const authorizeGroupRoute = async (
  req: Request,
  res: Response,
  legacySession = true,
  currentOwner?: SessionOwner,
): Promise<boolean> => {
  const sessionId = legacySession ? getRequestSessionId(req) : undefined;
  const session = sessionId ? transports[sessionId] : undefined;
  if (session && currentOwner && !sessionOwnerMatches(session.owner, currentOwner)) {
    res.status(403).json({ error: 'forbidden', error_description: 'Session owner mismatch' });
    return false;
  }
  if (session && !(await groupRouteReferencesMatch(req.params.group, session.group))) {
    res.status(403).json({ error: 'forbidden', error_description: 'Session route mismatch' });
    return false;
  }
  const key = normalizeBearerScopeParam(req.params.group);
  if (!key) return true;
  const group = await findBearerScopeGroup(key);
  // Legacy imports can contain both a group and a server at one path. Do not
  // silently redirect either caller. The group remains addressable by its ID.
  if (
    group &&
    (!canAccessGroupRoute(group) || (group.name === key && (await getServerDao().findById(key))))
  ) {
    res.status(403).json({ error: 'forbidden', error_description: 'Group access denied' });
    return false;
  }
  return true;
};

const attachUserContextFromBearer = (result: BearerAuthResult, res: Response): void => {
  if (!result.valid || !result.user) {
    return;
  }

  const userContextService = UserContextService.getInstance();
  if (userContextService.hasUser()) {
    return;
  }

  userContextService.setCurrentUser(result.user);

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    userContextService.clearCurrentUser();
  };

  res.on('finish', cleanup);
  res.on('close', cleanup);
};

// Event grants are process-local. Key the identity derivation so subscription IDs
// cannot be used to guess a subscriber's credentials offline.
const eventsPrincipalKey = randomBytes(32);

const eventsPrincipal = (
  result: BearerAuthResult,
  token: string,
): McpEventsPrincipal | undefined => {
  if (!result.valid) return undefined;
  const { authMethod, keyId, user, verifiedActor, allowedServerNames, excludedServerNames } =
    result;
  let identity: string[];
  if (authMethod === 'oauth_server' && user && verifiedActor?.type === 'oauth_client') {
    identity = [authMethod, user.id ?? user.username, verifiedActor.id];
  } else if ((authMethod === 'bearer_key_system' || authMethod === 'bearer_key_user') && keyId) {
    identity = [authMethod, keyId, token];
  } else {
    return undefined;
  }
  return {
    id: Buffer.from(
      hkdfSync(
        'sha256',
        eventsPrincipalKey,
        JSON.stringify(identity),
        'mcphub:events-principal:v1',
        32,
      ),
    ).toString('hex'),
    user,
    allowedServerNames,
    excludedServerNames,
  };
};

const SUBSCRIPTION_RECHECK_EXCLUDED_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-type',
  'content-encoding',
  'expect',
]);

function createSubscriptionAuthRecheck(
  req: Request,
  owner: SessionOwner,
  systemConfig: SystemConfig | null,
  options: { stateless: boolean; allowLegacySseSessionResource?: boolean },
): NonNullable<RequestContext['subscriptionAuthRecheck']> {
  const excludedHeaders = new Set(SUBSCRIPTION_RECHECK_EXCLUDED_HEADERS);
  const connectionHeader = req.headers.connection;
  const connectionValues = Array.isArray(connectionHeader)
    ? connectionHeader
    : typeof connectionHeader === 'string'
      ? [connectionHeader]
      : [];
  for (const raw of connectionValues) {
    for (const token of raw.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized) excludedHeaders.add(normalized);
    }
  }
  // Retain all non-hop-by-hop, non-framing inbound headers (cloned as plain values)
  // so pluggable inbound identity strategies and forwarded-host checks see the same
  // auth inputs on delivery/reconnect without retaining the HTTP request or body.
  const retainedHeaders: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lowerName = name.toLowerCase();
    if (excludedHeaders.has(lowerName)) continue;
    retainedHeaders[lowerName] = Array.isArray(value) ? [...value] : value;
  }
  const authHeaderName = resolveBearerAuthHeaderName(systemConfig).toLowerCase();
  if (req.headers[authHeaderName] !== undefined) {
    const value = req.headers[authHeaderName];
    retainedHeaders[authHeaderName] = Array.isArray(value) ? [...value] : value;
  }
  if (authHeaderName !== 'authorization' && req.headers.authorization !== undefined) {
    const value = req.headers.authorization;
    retainedHeaders.authorization = Array.isArray(value) ? [...value] : value;
  }
  const forwardAuthHeader = systemConfig?.auth?.forwardAuth?.jwks?.tokenHeader?.toLowerCase();
  if (forwardAuthHeader && req.headers[forwardAuthHeader] !== undefined) {
    const value = req.headers[forwardAuthHeader];
    retainedHeaders[forwardAuthHeader] = Array.isArray(value) ? [...value] : value;
  }
  if (req.headers.host !== undefined) {
    retainedHeaders.host = req.headers.host;
  }
  const authRequest = {
    headers: retainedHeaders,
    params: { ...req.params },
    query:
      options.allowLegacySseSessionResource && req.query.sessionId
        ? { sessionId: req.query.sessionId }
        : {},
    protocol: req.protocol,
    originalUrl: req.originalUrl.split('?')[0],
  } as unknown as Request;

  return async () => {
    const result = await validateBearerAuth(authRequest, undefined, {
      stateless: options.stateless,
      allowPersonalServerScope: true,
      allowServerScopedGlobalRoute: true,
      allowLegacySseSessionResource: options.allowLegacySseSessionResource,
    });
    if (!result.valid) {
      return { valid: false };
    }
    const freshOwner = buildSessionOwner(result.user?.username, result);
    if (!sessionOwnerMatches(owner, freshOwner)) {
      return { valid: false };
    }
    return result;
  };
}

function createEventsAuthorization(
  req: Request,
  headers: Headers,
  original: BearerAuthResult,
  settings: SystemConfig,
): McpEventsRequestAuthorization | undefined {
  if (
    !settings.routing?.events?.enabled ||
    settings.routing.enableBearerAuth === false ||
    !req.params.group
  ) {
    return undefined;
  }
  const token = getBearerTokenFromHeaders(req.headers, settings);
  if (!token) return undefined;
  const principal = eventsPrincipal(original, token);
  if (!principal) return undefined;
  const header = resolveBearerAuthHeaderName(settings).toLowerCase();
  // Retain only the original credential and route data, never the HTTP request or subscription body.
  const authorizationRequest = {
    headers: { [header]: req.headers[header], host: req.headers.host },
    params: { ...req.params },
    protocol: req.protocol,
    originalUrl: req.originalUrl.split('?')[0],
  } as Request;
  return {
    principal,
    headers,
    recheck: async (groupId) => {
      const current = await getSystemConfigDao().get();
      if (!current.routing?.events?.enabled || current.routing.enableBearerAuth === false)
        return undefined;
      const group = normalizeBearerScopeParam(authorizationRequest.params.group);
      if (group && current.routing.enableGroupNameRoute === false && group !== groupId)
        return undefined;
      const resolvedGroup = group ? await findBearerScopeGroup(group) : undefined;
      if (resolvedGroup?.id !== groupId) return undefined;
      const result = await validateBearerAuth(authorizationRequest, resolvedGroup, {
        stateless: true,
      });
      return eventsPrincipal(result, token);
    },
  };
}

const escapeHeaderValue = (value: string): string => {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
};

const sendBearerAuthError = async (
  req: Request,
  res: Response,
  reason: 'missing' | 'invalid' | 'forbidden' | 'unavailable',
): Promise<void> => {
  if (reason === 'forbidden') {
    res.status(403).json({
      error: 'forbidden',
      error_description: 'Bearer key owner does not match the requested user',
    });
    return;
  }

  if (reason === 'unavailable') {
    res.setHeader('Retry-After', '30');
    res.status(503).json({
      error: 'temporarily_unavailable',
      error_description: 'Hosted control plane is unavailable',
    });
    return;
  }

  const errorDescription =
    reason === 'missing' ? 'No authorization provided' : 'Invalid bearer token';

  const systemConfig = await getSystemConfigDao().get();
  const resourceMetadataUrl = getResourceMetadataUrl(getPublicResourceUrl(req, systemConfig));
  const headerParts = [
    'error="invalid_token"',
    `error_description="${escapeHeaderValue(errorDescription)}"`,
  ];

  if (resourceMetadataUrl) {
    headerParts.push(`resource_metadata="${escapeHeaderValue(resourceMetadataUrl)}"`);
  }

  logger.warn(
    reason === 'missing'
      ? 'Bearer authentication required but no authorization header was provided'
      : 'Bearer authentication failed due to invalid bearer token',
  );

  res.setHeader('WWW-Authenticate', `Bearer ${headerParts.join(', ')}`);

  const responseBody: {
    error: string;
    error_description: string;
    resource_metadata?: string;
  } = {
    error: 'invalid_token',
    error_description: errorDescription,
  };

  if (resourceMetadataUrl) {
    responseBody.resource_metadata = resourceMetadataUrl;
  }

  res.status(401).json(responseBody);
};

export const handleSseConnection = async (req: Request, res: Response): Promise<void> => {
  // User context is now set by sseUserContextMiddleware
  const userContextService = UserContextService.getInstance();

  // Check bearer auth using filtered settings
  const bearerAuthResult = await validateBearerAuth(req);
  if (!bearerAuthResult.valid) {
    await sendBearerAuthError(req, res, bearerAuthResult.reason);
    return;
  }

  attachUserContextFromBearer(bearerAuthResult, res);
  const currentUser = userContextService.getCurrentUser();
  const username = currentUser?.username;
  const currentOwner = buildSessionOwner(username, bearerAuthResult);
  if (!(await authorizeGroupRoute(req, res, true, currentOwner))) return;

  const systemConfigDao = getSystemConfigDao();
  const systemConfig = await systemConfigDao.get();
  const routingConfig = systemConfig?.routing || {
    enableGlobalRoute: true,
    enableGroupNameRoute: true,
    enableBearerAuth: true,
    bearerAuthKey: '',
  };
  const group = req.params.group;

  // Check if this is a global route (no group) and if it's allowed
  if (!group && !routingConfig.enableGlobalRoute) {
    logger.warn('Global routes are disabled, group ID is required');
    res.status(403).send('Global routes are disabled. Please specify a group ID.');
    return;
  }

  // For user-scoped routes, validate that the user has access to the requested group
  if (username && group) {
    // Additional validation can be added here to check if user has access to the group
    logger.log(`User ${username} accessing group: ${group}`);
  }

  // Construct the appropriate messages path based on user context
  const messagesPath = username
    ? `${config.basePath}/${username}/messages`
    : `${config.basePath}/messages`;

  logger.log(`Creating SSE transport with messages path: ${messagesPath}`);

  const transport = new SSEServerTransport(messagesPath, res);
  transports[transport.sessionId] = {
    transport,
    group: group,
    owner: currentOwner,
    keyId: bearerAuthResult.keyId,
    keyName: bearerAuthResult.keyName,
    excludedServerNames: bearerAuthResult.excludedServerNames,
    hostedAuth: bearerAuthResult.hostedAuth,
    // The follow-up POST targets `/messages`, so persist the protected-resource
    // URI this GET authenticated against and reuse it for the session.
    resourceUri: getPublicResourceUrl(req, systemConfig),
  };

  res.on('close', () => {
    delete transports[transport.sessionId];
    deleteMcpServer(transport.sessionId);
    logger.log(`SSE connection closed: ${transport.sessionId}`);
  });

  logger.log(
    `New SSE connection established: ${transport.sessionId} with group: ${group || 'global'}${username ? ` for user: ${username}` : ''}`,
  );
  const server = await getMcpServer(transport.sessionId, group);
  await server.connect(transport);
};

export const handleSseMessage = async (req: Request, res: Response): Promise<void> => {
  // User context is now set by sseUserContextMiddleware
  const userContextService = UserContextService.getInstance();

  // Pre-populate group from session context BEFORE auth validation.
  // When a group-scoped bearer key is used to connect via /sse/:group, the session
  // stores the group. Subsequent /messages requests arrive on the global route
  // (no :group param), so isBearerKeyAllowedForRequest would see an empty paramValue
  // and reject the key with 401. Injecting the group here lets the validator use
  // the correct scope from the already-authenticated session.
  attachSessionGroupToRequest(req);

  // Check bearer auth using filtered settings
  const bearerAuthResult = await validateBearerAuth(req, undefined, {
    allowLegacySseSessionResource: true,
  });
  if (!bearerAuthResult.valid) {
    await sendBearerAuthError(req, res, bearerAuthResult.reason);
    return;
  }

  attachUserContextFromBearer(bearerAuthResult, res);
  const currentUser = userContextService.getCurrentUser();
  const username = currentUser?.username;
  const currentOwner = buildSessionOwner(username, bearerAuthResult);
  if (!(await authorizeGroupRoute(req, res, true, currentOwner))) return;

  const sessionId = req.query.sessionId as string;

  // Validate sessionId
  if (!sessionId) {
    logger.error('Missing sessionId in query parameters');
    res.status(400).send('Missing sessionId parameter');
    return;
  }

  // Check if transport exists before destructuring
  const transportData = transports[sessionId];
  if (!transportData) {
    logger.warn(`No transport found for sessionId: ${sessionId}`);
    res.status(404).send('No transport found for sessionId');
    return;
  }

  const { transport, group } = transportData;
  req.params.group = group;
  req.query.group = group;
  logger.log(
    `Received message for sessionId: ${sessionId} in group: ${group}${username ? ` for user: ${username}` : ''}`,
  );

  const requestContextService = RequestContextService.getInstance();

  await requestContextService.runWithRequestContext(req, async () => {
    // Use only the freshly authenticated request context; never inherit session credentials.
    requestContextService.setBearerKeyContext(bearerAuthResult.keyId, bearerAuthResult.keyName);
    requestContextService.setGroupContext(group);
    requestContextService.setUsernameContext(username);
    requestContextService.setHostedAuthContext(bearerAuthResult.hostedAuth);
    requestContextService.setKeyKindContext(bearerAuthResult.kind);
    requestContextService.setBearerKeyExclusions(bearerAuthResult.excludedServerNames);
    requestContextService.setAuthMethod(bearerAuthResult.authMethod);
    requestContextService.setVerifiedActor(bearerAuthResult.verifiedActor);
    requestContextService.setRouteKind(resolveMcpRouteKind(group));
    const sseRequestContext = requestContextService.getRequestContext();
    if (sseRequestContext) {
      sseRequestContext.subscriptionAuthRecheck = createSubscriptionAuthRecheck(
        req,
        currentOwner,
        await getSystemConfigDao().get(),
        { stateless: false, allowLegacySseSessionResource: true },
      );
    }

    await (transport as SSEServerTransport).handlePostMessage(req, res);
  });
};

// Helper function to create a session with a specific sessionId
async function createSessionWithId(
  sessionId: string,
  group: string,
  username?: string,
  hostedAuth?: HostedAuthContext,
  owner?: SessionOwner,
): Promise<NodeStreamableHTTPServerTransport> {
  logger.log(
    `[SESSION REBUILD] Starting session rebuild for ID: ${sessionId}${username ? ` for user: ${username}` : ''}`,
  );

  // Create a new server instance to ensure clean state
  const server = await getMcpServer(sessionId, group);

  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: () => sessionId, // Use the specified sessionId
    onsessioninitialized: (initializedSessionId) => {
      logger.log(
        `[SESSION REBUILD] onsessioninitialized triggered for ID: ${initializedSessionId}`,
      ); // New log
      if (initializedSessionId === sessionId) {
        transports[sessionId] = { transport, group, owner, hostedAuth };
        logger.log(
          `[SESSION REBUILD] Session ${sessionId} initialized successfully${username ? ` for user: ${username}` : ''}`,
        );
      } else {
        logger.warn(
          `[SESSION REBUILD] Session ID mismatch: expected ${sessionId}, got ${initializedSessionId}`,
        );
      }
    },
  });

  transport.onclose = () => {
    if (transports[sessionId] && transports[sessionId].transport !== transport) return;
    logger.log(`[SESSION REBUILD] Transport closed: ${sessionId}`);
    delete transports[sessionId];
    deleteMcpServer(sessionId);
  };

  // Connect to MCP server
  await server.connect(transport);

  if (!rehydrateRebuiltTransport(transport, sessionId)) {
    logger.error(`[SESSION REBUILD] Failed to rehydrate transport state for session ${sessionId}`);
    await transport.close();
    throw new Error('Failed to rebuild session transport state');
  }

  transports[sessionId] = { transport, group, owner, hostedAuth };

  logger.log(`[SESSION REBUILD] Rehydrated session ${sessionId} for immediate request handling.`);

  logger.log(`[SESSION REBUILD] Successfully rebuilt session ${sessionId} in group: ${group}`);
  return transport;
}
// Helper function to create a completely new session
async function createNewSession(
  group: string,
  username?: string,
  hostedAuth?: HostedAuthContext,
  owner?: SessionOwner,
): Promise<NodeStreamableHTTPServerTransport> {
  const newSessionId = createOwnerBoundSessionId(owner);
  logger.log(
    `[SESSION NEW] Creating new session with ID: ${newSessionId}${username ? ` for user: ${username}` : ''}`,
  );

  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: () => newSessionId,
    onsessioninitialized: (sessionId) => {
      transports[sessionId] = { transport, group, owner, hostedAuth };
      logger.log(
        `[SESSION NEW] New session ${sessionId} initialized successfully${username ? ` for user: ${username}` : ''}`,
      );
    },
  });

  transport.onclose = () => {
    if (transports[newSessionId] && transports[newSessionId].transport !== transport) return;
    logger.log(`[SESSION NEW] Transport closed: ${newSessionId}`);
    delete transports[newSessionId];
    deleteMcpServer(newSessionId);
  };

  const mcpServer = await getMcpServer(newSessionId, group);
  await mcpServer.connect(transport);
  logger.log(`[SESSION NEW] Successfully created new session ${newSessionId} in group: ${group}`);
  return transport;
}

// An unknown route target yields a valid but empty MCP server. Warn once per
// request instead of leaving clients connected with zero tools and no clue.
const warnOnUnknownRouteTarget = async (groupParam?: string): Promise<void> => {
  const target = normalizeBearerScopeParam(groupParam);
  if (!target) {
    return;
  }
  try {
    if (await findBearerScopeGroup(target)) return;
    if (await getServerDao().findById(target)) return;
    logger.warn(
      `MCP route target '${target}' does not match any group or server; the endpoint exposes an empty catalog`,
    );
  } catch (error) {
    logger.error('Error resolving MCP route target:', error);
  }
};

export const handleMcpPostRequest = async (req: Request, res: Response): Promise<void> => {
  // User context is now set by sseUserContextMiddleware
  const userContextService = UserContextService.getInstance();

  // Classify before restoring legacy session scope. Modern routing and auth must
  // depend on the request URL, not on an unrelated legacy session ID.
  const webRequest = await toWebRequest(req, req.body);
  const legacyRequest = await isLegacyRequest(webRequest, req.body);
  if (legacyRequest) {
    // Legacy clients may continue a group session through the global route.
    attachSessionGroupToRequest(req);
  }

  // Check bearer auth using filtered settings
  const bearerAuthResult = await validateBearerAuth(req, undefined, {
    stateless: !legacyRequest,
    allowPersonalServerScope: true,
    allowServerScopedGlobalRoute: true,
  });
  if (!bearerAuthResult.valid) {
    await sendBearerAuthError(req, res, bearerAuthResult.reason);
    return;
  }

  const allowedServerIds = bearerAuthResult.allowedServerIds;
  const allowedServerNames = bearerAuthResult.allowedServerNames;
  const withKeyScope = <T>(action: () => Promise<T>): Promise<T> => {
    if (allowedServerIds) return withPersonalKeyServers(allowedServerIds, action);
    if (allowedServerNames) {
      // Route-scoped requests already resolve to a validated target and keep
      // their hub built-ins; the shared endpoint exposes only the allowlist.
      return withKeyAllowedServers(allowedServerNames, action, {
        suppressHubBuiltins: !req.params.group,
      });
    }
    return action();
  };

  attachUserContextFromBearer(bearerAuthResult, res);
  const currentUser = userContextService.getCurrentUser();
  const username = currentUser?.username;
  const currentOwner = buildSessionOwner(username, bearerAuthResult);
  if (!(await authorizeGroupRoute(req, res, legacyRequest, currentOwner))) return;

  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  const group = req.params.group;
  logger.log(
    `Handling MCP post request for sessionId: ${sessionId} and group: ${group}${username ? ` for user: ${username}` : ''}`,
  );
  await warnOnUnknownRouteTarget(group);

  // Get filtered settings based on user context (after setting user context)
  const systemConfigDao = getSystemConfigDao();
  const systemConfig = await systemConfigDao.get();
  const routingConfig = {
    enableGlobalRoute: systemConfig?.routing?.enableGlobalRoute ?? true,
    enableGroupNameRoute: systemConfig?.routing?.enableGroupNameRoute ?? true,
  };
  if (!group && !routingConfig.enableGlobalRoute) {
    res.status(403).send('Global routes are disabled. Please specify a group ID.');
    return;
  }

  // MCP 2026-07-28 is stateless over HTTP. Keep the existing sessionful
  // Streamable HTTP path for 2025-era clients, and let the SDK's own
  // classifier route modern (or malformed-modern) traffic to createMcpHandler.
  if (!legacyRequest) {
    logger.log(
      `[MCP 2026] Handling stateless request in group: ${group || 'global'}${username ? ` for user: ${username}` : ''}`,
    );

    const requestContextService = RequestContextService.getInstance();
    await requestContextService.runWithRequestContext(req, async () => {
      requestContextService.setBearerKeyContext(bearerAuthResult.keyId, bearerAuthResult.keyName);
      requestContextService.setGroupContext(group);
      requestContextService.setUsernameContext(username);
      requestContextService.setKeyKindContext(bearerAuthResult.kind);
      requestContextService.setBearerKeyExclusions(bearerAuthResult.excludedServerNames);
      requestContextService.setHostedAuthContext(bearerAuthResult.hostedAuth);
      requestContextService.setAuthMethod(bearerAuthResult.authMethod);
      requestContextService.setVerifiedActor(bearerAuthResult.verifiedActor);
      requestContextService.setRouteKind(resolveMcpRouteKind(group));

      const context = requestContextService.getRequestContext()!;
      context.stateless = true;
      context.subscriptionAuthRecheck = createSubscriptionAuthRecheck(
        req,
        currentOwner,
        systemConfig,
        { stateless: true },
      );
      if (systemConfig)
        context.eventsAuthorization = createEventsAuthorization(
          req,
          webRequest.headers,
          bearerAuthResult,
          systemConfig,
        );
      context.requestScopedGrants = bearerAuthResult.requestScopedGrants;
      context.sessionId = undefined;
      const requestMeta = (Array.isArray(req.body) ? req.body[0] : req.body)?.params?._meta;
      context.clientCapabilities = requestMeta?.['io.modelcontextprotocol/clientCapabilities'];
      // Bind application state to the authenticated credential, user and route.
      // Never treat caller-provided correlation metadata as identity.
      const token =
        bearerAuthResult.credentialFingerprint ??
        (bearerAuthResult.keyName === FORWARD_AUTH_METHOD_LABEL
          ? getForwardAuthTokenFromHeaders(req.headers, systemConfig)
          : getBearerTokenFromHeaders(req.headers, systemConfig));
      if (
        token &&
        (context.requestScopedGrants ||
          bearerAuthResult.credentialFingerprint ||
          (systemConfig?.routing?.enableBearerAuth ?? true))
      ) {
        context.clientStateScope = createHash('sha256')
          .update(JSON.stringify([token, username || '', group || '']))
          .digest('hex');
      }

      // Watch both response close and socket end/close (with !res.writableEnded) because
      // Node's http.Server keeps allowHalfOpen sockets open after a client TCP FIN when
      // an SSE response has not ended yet. Never listen on req.on('close'), which fires
      // as soon as the POST body finishes reading.
      const disconnectController = new AbortController();
      const socket = res.socket ?? req.socket;
      const abortOnDisconnect = () => {
        if (!res.writableEnded) {
          disconnectController.abort();
        }
      };
      res.once('close', abortOnDisconnect);
      req.once('aborted', abortOnDisconnect);
      socket?.once('close', abortOnDisconnect);
      socket?.once('end', abortOnDisconnect);
      if (res.destroyed || req.aborted || socket?.destroyed) {
        abortOnDisconnect();
      }
      try {
        await withKeyScope(() =>
          modernRequestDisconnectSignal.run(disconnectController.signal, () =>
            getModernMcpNodeHandler()(req, res, req.body),
          ),
        );
      } finally {
        res.removeListener('close', abortOnDisconnect);
        req.removeListener('aborted', abortOnDisconnect);
        socket?.removeListener('close', abortOnDisconnect);
        socket?.removeListener('end', abortOnDisconnect);
      }
    });
    return;
  }

  let transport: NodeStreamableHTTPServerTransport;
  let transportInfo: (typeof transports)[string] | undefined;

  if (sessionId) {
    transportInfo = transports[sessionId];
  }

  if (sessionId && transportInfo) {
    // Case 1: Session exists and is valid, reuse it
    logger.log(
      `[SESSION REUSE] Reusing existing session: ${sessionId}${username ? ` for user: ${username}` : ''}`,
    );
    transport = transportInfo.transport as NodeStreamableHTTPServerTransport;
  } else if (sessionId) {
    // Case 2: SessionId exists but transport is missing (server restart), check if session rebuild is enabled
    const enableSessionRebuild = !isReplicaMode() && (systemConfig?.enableSessionRebuild || false);

    if (enableSessionRebuild) {
      if (!verifySessionRebuildOwner(sessionId, currentOwner)) {
        logger.warn(
          `[SESSION AUTO-REBUILD] Rejecting rebuild for session ${sessionId}: original owner binding is unavailable or does not match caller`,
        );
        sendSessionNotFoundJsonRpc(res);
        return;
      }

      logger.log(
        `[SESSION AUTO-REBUILD] Session ${sessionId} not found, initiating transparent rebuild${username ? ` for user: ${username}` : ''}`,
      );
      const ownsSessionCreationLock = sessionCreationLocks[sessionId] === undefined;

      if (ownsSessionCreationLock) {
        sessionCreationLocks[sessionId] = createSessionWithId(
          sessionId,
          group,
          username,
          bearerAuthResult.hostedAuth,
          currentOwner,
        );
      } else {
        logger.log(
          `[SESSION AUTO-REBUILD] Session creation in progress for ${sessionId}, waiting...`,
        );
      }

      try {
        transport = await sessionCreationLocks[sessionId];

        if (ownsSessionCreationLock) {
          logger.log(
            `[SESSION AUTO-REBUILD] Successfully transparently rebuilt session: ${sessionId}`,
          );
        }
      } catch (error) {
        logger.error('[SESSION AUTO-REBUILD] Failed to rebuild session', {
          sessionId,
          error,
        });
        cleanupSessionState(sessionId);
        sendSessionNotFoundJsonRpc(res);
        return;
      } finally {
        if (ownsSessionCreationLock) {
          delete sessionCreationLocks[sessionId];
        }
      }

      // Get the updated transport info after rebuild and verify owner on raced rebuilds
      if (sessionId) {
        transportInfo = transports[sessionId];
        if (transportInfo && !sessionOwnerMatches(transportInfo.owner, currentOwner)) {
          res.status(403).json({ error: 'forbidden', error_description: 'Session owner mismatch' });
          return;
        }
      }
    } else {
      // Session rebuild is disabled, return error
      logger.warn(
        `[SESSION ERROR] Session ${sessionId} not found and session rebuild is disabled${username ? ` for user: ${username}` : ''}`,
      );
      sendSessionNotFoundJsonRpc(res);
      return;
    }
  } else if (isInitializeRequest(req.body)) {
    // Case 3: No sessionId and this is an initialize request, create new session
    logger.log(
      `[SESSION CREATE] No session ID provided for initialize request, creating new session${username ? ` for user: ${username}` : ''}`,
    );
    transport = await createNewSession(group, username, bearerAuthResult.hostedAuth, currentOwner);
  } else if (
    req.body &&
    typeof req.body.method === 'string' &&
    req.body.method.startsWith('notifications/')
  ) {
    // Case 4: Session-less notification requests should be acknowledged and ignored
    logger.log(
      `[SESSION SKIP] Ignoring session-less notification request (method: ${req.body.method})${username ? ` for user: ${username}` : ''}`,
    );
    res.status(200).end();
    return;
  } else {
    // Case 5: No sessionId and not an initialize/notification request, return error
    logger.warn(
      `[SESSION ERROR] No session ID provided for non-initialize request (method: ${req.body?.method})${username ? ` for user: ${username}` : ''}`,
    );
    res.status(400).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Bad Request: No valid session ID provided',
      },
      id: null,
    });
    return;
  }

  logger.log(`Handling request using transport with type ${transport.constructor.name}`);

  const requestContextService = RequestContextService.getInstance();
  await requestContextService.runWithRequestContext(req, async () => {
    // Use only the freshly authenticated request context; never inherit session credentials.
    requestContextService.setBearerKeyContext(bearerAuthResult.keyId, bearerAuthResult.keyName);
    requestContextService.setGroupContext(group);
    requestContextService.setUsernameContext(username);
    requestContextService.setKeyKindContext(bearerAuthResult.kind);
    requestContextService.setBearerKeyExclusions(bearerAuthResult.excludedServerNames);
    requestContextService.setHostedAuthContext(bearerAuthResult.hostedAuth);
    requestContextService.setAuthMethod(bearerAuthResult.authMethod);
    requestContextService.setVerifiedActor(bearerAuthResult.verifiedActor);
    requestContextService.setRouteKind(resolveMcpRouteKind(group));
    const legacyHttpRequestContext = requestContextService.getRequestContext();
    if (legacyHttpRequestContext) {
      legacyHttpRequestContext.subscriptionAuthRecheck = createSubscriptionAuthRecheck(
        req,
        currentOwner,
        systemConfig,
        { stateless: false },
      );
    }

    try {
      trackHttpResponse(transport, res);
      await withKeyScope(() => transport.handleRequest(req, res, req.body));
    } catch (error: any) {
      if (sessionId && error?.message?.includes('Server not initialized')) {
        logger.warn(
          `[SESSION AUTO-REBUILD] Rebuilt session ${sessionId} is not initialized. Returning explicit session-not-found response.`,
        );
        cleanupSessionState(sessionId);
        if (!res.headersSent) {
          sendSessionNotFoundJsonRpc(res);
        }
        return;
      } else {
        // If it's a different error, just re-throw it
        throw error;
      }
    }
  });
};

export const handleMcpOtherRequest = async (req: Request, res: Response) => {
  // User context is now set by sseUserContextMiddleware
  const userContextService = UserContextService.getInstance();

  // Streamable HTTP clients may continue an existing session on the global route.
  // Reuse the session's group before bearer-scope validation in that case.
  attachSessionGroupToRequest(req);

  // Check bearer auth using filtered settings
  const bearerAuthResult = await validateBearerAuth(req, undefined, {
    allowPersonalServerScope: true,
    allowServerScopedGlobalRoute: true,
  });
  if (!bearerAuthResult.valid) {
    await sendBearerAuthError(req, res, bearerAuthResult.reason);
    return;
  }

  attachUserContextFromBearer(bearerAuthResult, res);
  const currentUser = userContextService.getCurrentUser();
  const username = currentUser?.username;
  const currentOwner = buildSessionOwner(username, bearerAuthResult);
  if (!(await authorizeGroupRoute(req, res, true, currentOwner))) return;

  logger.log(`Handling MCP other request${username ? ` for user: ${username}` : ''}`);
  await warnOnUnknownRouteTarget(req.params.group);

  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  if (!sessionId) {
    res.status(400).send('Invalid or missing session ID');
    return;
  }

  let transportEntry = transports[sessionId];

  // If session doesn't exist, attempt transparent rebuild if enabled
  if (!transportEntry) {
    const systemConfigDao = getSystemConfigDao();
    const systemConfig = await systemConfigDao.get();
    const enableSessionRebuild = !isReplicaMode() && (systemConfig?.enableSessionRebuild || false);

    if (enableSessionRebuild) {
      if (!verifySessionRebuildOwner(sessionId, currentOwner)) {
        logger.warn(
          `[SESSION AUTO-REBUILD] Rejecting auxiliary rebuild for session ${sessionId}: original owner binding is unavailable or does not match caller`,
        );
        sendSessionNotFoundText(res);
        return;
      }

      logger.log(
        `[SESSION AUTO-REBUILD] Session ${sessionId} not found in handleMcpOtherRequest, initiating transparent rebuild`,
      );

      try {
        // Check if user context exists
        if (!currentUser) {
          res.status(401).send('User context not found');
          return;
        }

        // Create session with same ID using existing function
        const group = req.params.group;
        const rebuiltSession = await createSessionWithId(
          sessionId,
          group,
          currentUser.username,
          bearerAuthResult.hostedAuth,
          currentOwner,
        );
        if (rebuiltSession) {
          logger.log(
            `[SESSION AUTO-REBUILD] Successfully transparently rebuilt session: ${sessionId}`,
          );
          transportEntry = transports[sessionId];
          if (transportEntry && !sessionOwnerMatches(transportEntry.owner, currentOwner)) {
            res
              .status(403)
              .json({ error: 'forbidden', error_description: 'Session owner mismatch' });
            return;
          }
        }
      } catch (error) {
        logger.error('[SESSION AUTO-REBUILD] Failed to rebuild session', {
          sessionId,
          error,
        });
        cleanupSessionState(sessionId);
        sendSessionNotFoundText(res);
        return;
      }
    } else {
      logger.warn(
        `[SESSION ERROR] Session ${sessionId} not found and session rebuild is disabled in handleMcpOtherRequest`,
      );
      sendSessionNotFoundText(res);
      return;
    }
  }

  if (!transportEntry) {
    sendSessionNotFoundText(res);
    return;
  }

  const { transport } = transportEntry;

  try {
    trackHttpResponse(transport, res);
    await (transport as NodeStreamableHTTPServerTransport).handleRequest(req, res);
  } catch (error: any) {
    if (error?.message?.includes('Server not initialized')) {
      logger.warn(
        `[SESSION AUTO-REBUILD] Rebuilt session ${sessionId} is not initialized for auxiliary request. Returning explicit session-not-found response.`,
      );
      cleanupSessionState(sessionId);
      if (!res.headersSent) {
        sendSessionNotFoundText(res);
      }
      return;
    }

    throw error;
  }
};

export const getConnectionCount = (): number => {
  return Object.keys(transports).length;
};
