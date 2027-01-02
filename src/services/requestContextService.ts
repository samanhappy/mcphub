import { AsyncLocalStorage } from 'node:async_hooks';
import { Request } from 'express';
import ipaddr from 'ipaddr.js';
import type { BearerKeyKind } from '../types/index.js';
import type { HostedAuthContext } from './hostedAuthService.js';
import type { RequestScopedGrantSet } from './requestScopedRuntime.js';
import type { McpEventsRequestAuthorization } from './mcpEventsService.js';
import type { AuthMethod, AuthorizationRouteKind, VerifiedActor } from './authorization/types.js';

/**
 * Request context interface for MCP request handling
 */
export interface RequestContext {
  headers: Record<string, string | string[] | undefined>;
  /** Repository preview must not persist configuration or authentication changes. */
  readOnlyPreview?: boolean;
  sessionId?: string;
  /** Set only after HTTP authentication and modern-protocol classification. */
  clientStateScope?: string;
  stateless?: boolean;
  eventsAuthorization?: McpEventsRequestAuthorization;
  /** Re-evaluates inbound HTTP authentication when delivering resource updates or reconnecting. */
  subscriptionAuthRecheck?: () => Promise<
    | {
        valid: true;
        user?: import('../types/index.js').IUser;
        keyId?: string;
        keyName?: string;
        kind?: BearerKeyKind;
        authMethod?: AuthMethod;
        verifiedActor?: VerifiedActor;
        excludedServerNames?: string[];
        allowedServerNames?: readonly string[];
        allowedServerIds?: readonly string[];
        hostedAuth?: HostedAuthContext;
      }
    | { valid: false }
  >;
  /** Per-request client capabilities declared by 2026-07-28 stateless clients. */
  clientCapabilities?: unknown;
  userAgent?: string;
  remoteAddress?: string;
  group?: string;
  username?: string;
  keyId?: string;
  keyName?: string;
  keyKind?: BearerKeyKind;
  /** Server names hidden from a system bearer key with accessType 'exclude'. */
  excludedServers?: string[];
  /** Set when the request is bounded to a bearer key's explicit server allowlist. */
  serverScopedKey?: boolean;
  hostedAuth?: HostedAuthContext;
  /** Opaque per-strategy grants derived from a verified inbound token. */
  requestScopedGrants?: RequestScopedGrantSet;
  /** Verified authentication method for the current request. */
  authMethod?: AuthMethod;
  /** Non-sensitive verified calling client/actor metadata (never raw tokens). */
  verifiedActor?: VerifiedActor;
  /** Route classification for unified authorization context. */
  routeKind?: AuthorizationRouteKind;
  /** Per-request authorization snapshot memoization store. */
  authorizationMemo?: Map<string, unknown>;
}

const normalizeRemoteAddress = (remoteAddress?: string): string | undefined => {
  if (!remoteAddress) {
    return undefined;
  }

  const trimmedRemoteAddress = remoteAddress.trim();
  if (!trimmedRemoteAddress) {
    return undefined;
  }

  if (ipaddr.isValid(trimmedRemoteAddress)) {
    const parsedAddress = ipaddr.parse(trimmedRemoteAddress);
    if (parsedAddress instanceof ipaddr.IPv6 && parsedAddress.isIPv4MappedAddress()) {
      return parsedAddress.toIPv4Address().toString();
    }
  }

  return trimmedRemoteAddress;
};

/**
 * Service for managing request context during MCP request processing
 * This allows MCP request handlers to access HTTP headers and other request metadata
 */
export class RequestContextService {
  private static instance: RequestContextService;
  private readonly asyncLocalStorage = new AsyncLocalStorage<RequestContext | null>();

  private constructor() {}

  public static getInstance(): RequestContextService {
    if (!RequestContextService.instance) {
      RequestContextService.instance = new RequestContextService();
    }
    return RequestContextService.instance;
  }

  private createRequestContext(req: Request): RequestContext {
    return {
      headers: req.headers,
      sessionId: (req.headers['mcp-session-id'] as string) || undefined,
      userAgent: req.headers['user-agent'] as string,
      remoteAddress: normalizeRemoteAddress(req.ip || req.socket?.remoteAddress),
    };
  }

  private cloneRequestContext(context: RequestContext): RequestContext {
    const { authorizationMemo: _ignoredMemo, ...rest } = context;
    return {
      ...rest,
      headers: { ...context.headers },
      remoteAddress: normalizeRemoteAddress(context.remoteAddress),
    };
  }

  public runWithRequestContext<T>(req: Request, callback: () => T): T;
  public runWithRequestContext<T>(req: Request, callback: () => Promise<T>): Promise<T>;
  public runWithRequestContext<T>(req: Request, callback: () => T | Promise<T>): T | Promise<T> {
    return this.asyncLocalStorage.run(this.createRequestContext(req), callback);
  }

  public runWithCustomRequestContext<T>(context: RequestContext, callback: () => T): T;
  public runWithCustomRequestContext<T>(
    context: RequestContext,
    callback: () => Promise<T>,
  ): Promise<T>;
  public runWithCustomRequestContext<T>(
    context: RequestContext,
    callback: () => T | Promise<T>,
  ): T | Promise<T> {
    return this.asyncLocalStorage.run(this.cloneRequestContext(context), callback);
  }

  /**
   * Run background work that a request happened to start, without its headers or
   * credentials.
   */
  public runWithoutRequestContext<T>(callback: () => T): T {
    return this.asyncLocalStorage.run(null, callback);
  }

  /**
   * Set the current request context from Express request
   */
  public setRequestContext(req: Request): void {
    this.asyncLocalStorage.enterWith(this.createRequestContext(req));
  }

  /**
   * Set request context from custom data
   */
  public setCustomRequestContext(context: RequestContext): void {
    this.asyncLocalStorage.enterWith(this.cloneRequestContext(context));
  }

  /**
   * Get the current request context
   */
  public getRequestContext(): RequestContext | null {
    return this.asyncLocalStorage.getStore() ?? null;
  }

  public runAsReadOnlyPreview<T>(callback: () => T): T {
    const context = this.getRequestContext();
    if (context?.readOnlyPreview) return callback();
    return this.asyncLocalStorage.run({ headers: {}, ...context, readOnlyPreview: true }, callback);
  }

  /**
   * Get headers from the current request context
   */
  public getHeaders(): Record<string, string | string[] | undefined> | null {
    return this.getRequestContext()?.headers || null;
  }

  /**
   * Get a specific header value (case-insensitive)
   */
  public getHeader(name: string): string | string[] | undefined {
    const requestContext = this.getRequestContext();
    if (!requestContext?.headers) {
      return undefined;
    }

    // Try exact match first
    if (requestContext.headers[name]) {
      return requestContext.headers[name];
    }

    // Try lowercase match (Express normalizes headers to lowercase)
    const lowerName = name.toLowerCase();
    if (requestContext.headers[lowerName]) {
      return requestContext.headers[lowerName];
    }

    // Try case-insensitive search
    for (const [key, value] of Object.entries(requestContext.headers)) {
      if (key.toLowerCase() === lowerName) {
        return value;
      }
    }

    return undefined;
  }

  /**
   * Clear the current request context
   */
  public clearRequestContext(): void {
    this.asyncLocalStorage.enterWith(null);
  }

  /**
   * Get session ID from current request context
   */
  public getSessionId(): string | undefined {
    return this.getRequestContext()?.sessionId;
  }

  /**
   * Set bearer key context for activity logging
   */
  public setBearerKeyContext(keyId?: string, keyName?: string): void {
    const requestContext = this.getRequestContext();
    if (requestContext) {
      requestContext.keyId = keyId;
      requestContext.keyName = keyName;
    }
  }

  /**
   * Set hosted auth context for hosted data-plane authorization and usage.
   */
  public setHostedAuthContext(hostedAuth?: HostedAuthContext): void {
    const requestContext = this.getRequestContext();
    if (requestContext) {
      requestContext.hostedAuth = hostedAuth;
    }
  }

  /**
   * Set group context for activity logging
   */
  public setGroupContext(group?: string): void {
    const requestContext = this.getRequestContext();
    if (requestContext) {
      requestContext.group = group;
    }
  }

  /**
   * Set username context for activity logging
   */
  public setUsernameContext(username?: string): void {
    const requestContext = this.getRequestContext();
    if (requestContext) {
      requestContext.username = username;
    }
  }

  /**
   * Set key kind context for activity logging
   */
  public setKeyKindContext(keyKind?: BearerKeyKind): void {
    const requestContext = this.getRequestContext();
    if (requestContext) {
      requestContext.keyKind = keyKind;
    }
  }

  /**
   * Set the upstream servers hidden by an 'exclude'-scoped bearer key.
   */
  public setBearerKeyExclusions(excludedServers?: string[]): void {
    const requestContext = this.getRequestContext();
    if (requestContext) {
      requestContext.excludedServers = excludedServers;
    }
  }

  /**
   * Get the upstream servers hidden by the current bearer key, if any.
   */
  public getBearerKeyExclusions(): string[] | undefined {
    return this.getRequestContext()?.excludedServers;
  }

  /**
   * Get bearer key context
   */
  public getBearerKeyContext(): { keyId?: string; keyName?: string } {
    const requestContext = this.getRequestContext();
    return {
      keyId: requestContext?.keyId,
      keyName: requestContext?.keyName,
    };
  }

  /**
   * Get group context
   */
  public getGroupContext(): string | undefined {
    return this.getRequestContext()?.group;
  }

  /**
   * Get username context
   */
  public getUsernameContext(): string | undefined {
    return this.getRequestContext()?.username;
  }

  /**
   * Get key kind context
   */
  public getKeyKindContext(): BearerKeyKind | undefined {
    return this.getRequestContext()?.keyKind;
  }

  public getHostedAuthContext(): HostedAuthContext | undefined {
    return this.getRequestContext()?.hostedAuth;
  }

  public setAuthMethod(authMethod?: AuthMethod): void {
    const requestContext = this.getRequestContext();
    if (requestContext) {
      requestContext.authMethod = authMethod;
    }
  }

  public getAuthMethod(): AuthMethod | undefined {
    return this.getRequestContext()?.authMethod;
  }

  public setVerifiedActor(actor?: VerifiedActor): void {
    const requestContext = this.getRequestContext();
    if (requestContext) {
      requestContext.verifiedActor = actor;
    }
  }

  public getVerifiedActor(): VerifiedActor | undefined {
    return this.getRequestContext()?.verifiedActor;
  }

  public setRouteKind(routeKind?: AuthorizationRouteKind): void {
    const requestContext = this.getRequestContext();
    if (requestContext) {
      requestContext.routeKind = routeKind;
      // A REST caller cannot resume an MCP transport session via request headers.
      if (
        routeKind === 'dashboard_api' ||
        routeKind === 'openapi_legacy' ||
        routeKind === 'openapi_scoped'
      ) {
        requestContext.sessionId = undefined;
      }
    }
  }

  public getRouteKind(): AuthorizationRouteKind | undefined {
    return this.getRequestContext()?.routeKind;
  }

  public getAuthorizationMemo(): Map<string, unknown> | undefined {
    const requestContext = this.getRequestContext();
    if (!requestContext) {
      return undefined;
    }
    if (!requestContext.authorizationMemo) {
      requestContext.authorizationMemo = new Map();
    }
    return requestContext.authorizationMemo;
  }

  public clearAuthorizationMemo(): void {
    const requestContext = this.getRequestContext();
    requestContext?.authorizationMemo?.clear();
  }

  public runWithFreshAuthorizationMemo<T>(callback: () => T): T;
  public runWithFreshAuthorizationMemo<T>(callback: () => Promise<T>): Promise<T>;
  public runWithFreshAuthorizationMemo<T>(callback: () => T | Promise<T>): T | Promise<T> {
    const current = this.getRequestContext();
    if (!current) {
      return callback();
    }
    return this.asyncLocalStorage.run(
      {
        ...current,
        authorizationMemo: new Map(),
      },
      callback,
    );
  }
}

export const isReadOnlyPreview = (): boolean =>
  RequestContextService.getInstance().getRequestContext()?.readOnlyPreview === true;
