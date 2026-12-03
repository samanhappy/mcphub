import type { Client, StreamableHTTPClientTransportOptions } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { JWTPayload } from 'jose';
import type { RequestPrincipal } from './authorizationService.js';
import type { ServerConfig } from '../types/index.js';
import { CredentialBindingError, hasPersonalAuthentication } from '../utils/credentialTemplate.js';
import { logger } from '../utils/logger.js';
import { createRedirectValidatingFetch } from '../utils/ssrf.js';

export type RequestScopedOperation = 'list' | 'tools-list' | 'tool' | 'prompt' | 'resource';

const DEFAULT_SUPPORTED_OPERATIONS: readonly RequestScopedOperation[] = ['tools-list', 'tool'];

/** A bearer credential that authorizes upstream connections for a single request. */
export interface RequestScopedCredential {
  value: string;
  expiresAt: number;
  signal: AbortSignal;
}

/** Opaque per-strategy grants collected from a verified request credential. */
export type RequestScopedGrantSet = ReadonlyMap<string, unknown>;

/**
 * Supplies per-request credentials for servers whose upstream connections
 * exist only while an authorized request is in flight.
 */
export interface RequestScopedRuntimeStrategy {
  /** Unique identifier used to bind grants to their issuing strategy. */
  readonly id: string;
  /**
   * Operations supported by this strategy. Defaults to `['tools-list', 'tool']`
   * when omitted; unsupported operations fail closed.
   */
  readonly supportedOperations?: readonly RequestScopedOperation[];
  /**
   * When true, upstream tool responses with `isError: true` are converted into a
   * generic unavailable error rather than forwarded to the caller. Credential
   * echo blocking is always enforced regardless of this flag.
   */
  readonly suppressUpstreamToolErrors?: boolean;
  /** Whether a server configuration is governed by this strategy. */
  isTarget(config: ServerConfig): boolean;
  /** Maps a verified Forward Auth token to an opaque grant carried by the request. */
  grantFromToken(payload: JWTPayload, token: string): unknown;
  /** Turns a grant into a credential for one upstream connection, failing closed. */
  authorize(
    serverName: string,
    definition: ServerConfig,
    principal: RequestPrincipal,
    grant: unknown,
    signal: AbortSignal,
  ): Promise<RequestScopedCredential>;
}

const strategies = new Map<string, RequestScopedRuntimeStrategy>();

export const registerRequestScopedRuntimeStrategy = (
  strategy: RequestScopedRuntimeStrategy,
): (() => void) => {
  if (!strategy.id || !strategy.id.trim()) {
    throw new Error('Request-scoped runtime strategy requires a non-empty id');
  }
  if (strategies.has(strategy.id)) {
    throw new Error(`Request-scoped runtime strategy '${strategy.id}' is already registered`);
  }
  strategies.set(strategy.id, strategy);
  return () => {
    if (strategies.get(strategy.id) === strategy) {
      strategies.delete(strategy.id);
    }
  };
};

const matchingStrategies = (config?: ServerConfig): RequestScopedRuntimeStrategy[] => {
  if (!config || strategies.size === 0) return [];
  const matches: RequestScopedRuntimeStrategy[] = [];
  for (const strategy of strategies.values()) {
    if (strategy.isTarget(config)) matches.push(strategy);
  }
  return matches;
};

/**
 * Returns the unique strategy governing `config`, or `undefined` when none or
 * more than one strategy matches (ambiguous targets fail closed).
 */
export const findRequestScopedStrategy = (
  config?: ServerConfig,
): RequestScopedRuntimeStrategy | undefined => {
  const matches = matchingStrategies(config);
  return matches.length === 1 ? matches[0] : undefined;
};

/** Whether any request-scoped runtime strategy is currently registered. */
export const hasRegisteredRequestScopedStrategies = (): boolean => strategies.size > 0;

/**
 * Whether any registered strategy claims `config`. Ambiguous matches still
 * return true so the server never falls back to a shared unauthenticated runtime.
 */
export const isRequestScopedTarget = (config?: ServerConfig): boolean =>
  matchingStrategies(config).length > 0;

/** Whether upstream access requires per-principal or per-request credentials (no shared connection). */
export const requiresRequestCredentials = (config?: ServerConfig): boolean =>
  hasPersonalAuthentication(config) || isRequestScopedTarget(config);

export const isRequestScopedOperationSupported = (
  config: ServerConfig,
  operation: RequestScopedOperation,
): boolean => {
  const strategy = findRequestScopedStrategy(config);
  if (!strategy) return false;
  const supported = strategy.supportedOperations ?? DEFAULT_SUPPORTED_OPERATIONS;
  return supported.includes(operation);
};

export const grantRequestScopedAccess = (
  payload: JWTPayload,
  token: string,
): RequestScopedGrantSet | undefined => {
  if (strategies.size === 0) return undefined;
  const granted = new Map<string, unknown>();
  for (const strategy of strategies.values()) {
    const data = strategy.grantFromToken(payload, token);
    if (data !== undefined) {
      granted.set(strategy.id, data);
    }
  }
  return granted.size > 0 ? granted : undefined;
};

export const authorizeRequestScopedAccess = (
  serverName: string,
  definition: ServerConfig,
  principal: RequestPrincipal,
  grants: RequestScopedGrantSet | undefined,
  signal: AbortSignal | undefined,
  operation: RequestScopedOperation = 'tool',
): Promise<RequestScopedCredential> => {
  const matches = matchingStrategies(definition);
  if (matches.length !== 1) {
    if (matches.length > 1) {
      logger.warn('Request-scoped target matched multiple strategies', {
        serverName,
        strategyIds: matches.map((item) => item.id),
      });
    }
    throw new CredentialBindingError('Request-scoped access denied');
  }
  const strategy = matches[0];
  const supported = strategy.supportedOperations ?? DEFAULT_SUPPORTED_OPERATIONS;
  if (!supported.includes(operation) || !grants || !signal || signal.aborted) {
    throw new CredentialBindingError('Request-scoped access denied');
  }
  const grant = grants.get(strategy.id);
  if (grant === undefined) {
    throw new CredentialBindingError('Request-scoped access denied');
  }
  return strategy.authorize(serverName, definition, principal, grant, signal);
};

/**
 * Wraps a request-scoped MCP client so it enforces request cancellation,
 * credential expiry, credential-echo blocking, and non-sensitive structured
 * failure logging without leaking upstream error details.
 */
export const protectRequestScopedClient = (
  client: Client,
  serverName: string,
  config: ServerConfig,
  credential: RequestScopedCredential,
  guardedMethods: ReadonlySet<string>,
): Client => {
  const strategy = findRequestScopedStrategy(config);
  const suppressToolErrors = strategy?.suppressUpstreamToolErrors === true;
  return new Proxy(client, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value !== 'function') return value;
      const method = String(property);
      if (!guardedMethods.has(method)) return value.bind(target);
      return async (...args: unknown[]) => {
        try {
          if (credential.signal.aborted) {
            logger.warn('Request-scoped upstream call rejected', {
              serverName,
              method,
              reason: 'request_aborted',
            });
            throw new CredentialBindingError('Request-scoped upstream unavailable');
          }
          if (credential.expiresAt <= Date.now()) {
            logger.warn('Request-scoped upstream call rejected', {
              serverName,
              method,
              reason: 'credential_expired',
            });
            throw new CredentialBindingError('Request-scoped upstream unavailable');
          }
          const result = await value.apply(target, args);
          if (credential.signal.aborted) {
            logger.warn('Request-scoped upstream response discarded', {
              serverName,
              method,
              reason: 'request_aborted',
            });
            throw new CredentialBindingError('Request-scoped upstream unavailable');
          }
          if (credential.expiresAt <= Date.now()) {
            logger.warn('Request-scoped upstream response discarded', {
              serverName,
              method,
              reason: 'credential_expired',
            });
            throw new CredentialBindingError('Request-scoped upstream unavailable');
          }
          let serialized: string | undefined;
          try {
            serialized = JSON.stringify(result);
          } catch {
            logger.warn('Request-scoped upstream response discarded', {
              serverName,
              method,
              reason: 'response_inspection_failed',
            });
            throw new CredentialBindingError('Request-scoped upstream unavailable');
          }
          if (serialized?.includes(credential.value)) {
            logger.warn('Request-scoped upstream response blocked', {
              serverName,
              method,
              reason: 'credential_leak_blocked',
            });
            throw new CredentialBindingError('Request-scoped upstream unavailable');
          }
          if (suppressToolErrors && (result as { isError?: unknown } | undefined)?.isError) {
            logger.warn('Request-scoped upstream tool error suppressed', {
              serverName,
              method,
              reason: 'upstream_tool_error_suppressed',
            });
            throw new CredentialBindingError('Request-scoped upstream unavailable');
          }
          return result;
        } catch (error) {
          if (error instanceof CredentialBindingError) {
            throw error;
          }
          logger.warn('Request-scoped upstream call failed', {
            serverName,
            method,
            reason: credential.signal.aborted
              ? 'request_aborted'
              : credential.expiresAt <= Date.now()
                ? 'credential_expired'
                : 'upstream_error',
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
          throw new CredentialBindingError('Request-scoped upstream unavailable');
        }
      };
    },
  });
};

/** Sends the credential to one URL and rejects anything that could forward it elsewhere. */
export const createRequestScopedTransport = (
  config: ServerConfig,
  credential: RequestScopedCredential,
  allowInternal: boolean,
): StreamableHTTPClientTransport => {
  const targetUrl = new URL(config.url!);
  const deadlineController = new AbortController();
  let expiryTimer: NodeJS.Timeout | undefined;
  const clearExpiryTimer = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  };
  const remainingMs = credential.expiresAt - Date.now();
  if (remainingMs <= 0) {
    deadlineController.abort(new Error('Request-scoped credential expired'));
  } else {
    expiryTimer = setTimeout(
      () => {
        expiryTimer = undefined;
        deadlineController.abort(new Error('Request-scoped credential expired'));
      },
      Math.min(remainingMs, 2_147_483_647),
    );
    expiryTimer.unref?.();
    if (credential.signal.aborted) {
      clearExpiryTimer();
    } else {
      credential.signal.addEventListener('abort', clearExpiryTimer, { once: true });
    }
  }
  const effectiveSignal = AbortSignal.any([credential.signal, deadlineController.signal]);
  const guardedFetch = createRedirectValidatingFetch(
    async (url, init) => {
      const signal = init?.signal
        ? AbortSignal.any([effectiveSignal, init.signal])
        : effectiveSignal;
      signal.throwIfAborted();
      if (credential.expiresAt <= Date.now()) throw new Error('Request-scoped credential expired');
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${credential.value}`);
      const response = await fetch(url, { ...init, headers, signal });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new Error('Request-scoped upstream redirected');
      }
      return response;
    },
    allowInternal,
    undefined,
    undefined,
    config.id,
  );
  const options: StreamableHTTPClientTransportOptions = {
    fetch: async (url, init) => {
      if (new URL(url).href !== targetUrl.href) throw new Error('Request-scoped target denied');
      return guardedFetch(url, init);
    },
  };
  const transport = new StreamableHTTPClientTransport(targetUrl, options);
  const close = transport.close.bind(transport);
  let closing: Promise<void> | undefined;
  transport.close = () =>
    (closing ??= close().finally(() => {
      clearExpiryTimer();
      credential.signal.removeEventListener('abort', clearExpiryTimer);
      return guardedFetch.dispose();
    }));
  return transport;
};
