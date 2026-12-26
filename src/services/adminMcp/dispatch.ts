import { EventEmitter } from 'node:events';
import type { Request, Router } from 'express';
import defaultConfig from '../../config/index.js';
import { setManagementRequestOrigin } from '../../middlewares/managementPermission.js';
import { userContextMiddleware } from '../../middlewares/userContext.js';
import { logger } from '../../utils/logger.js';
import { setAuditSurface } from '../auditService.js';
import type { AdminMcpPrincipal } from './authenticator.js';

/**
 * In-process dispatch of a management call through the authenticated REST
 * router (ADR 0007 §5). The call runs the same `requireManagementPermission`
 * gate, the same request-scoped configuration transaction, the same
 * controller validation and the same audit write as the dashboard API, so the
 * admin MCP surface cannot be more permissive than the API it mirrors.
 */

export interface ManagementCall {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Path relative to `${basePath}/api`, already percent-encoded. */
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

export interface ManagementCallResult {
  status: number;
  body: any;
}

export interface ManagementCallContext {
  principal: AdminMcpPrincipal;
  /** The incoming MCP HTTP request, for client address, protocol and locale. */
  sourceRequest: Request;
  router: Router;
}

const DISPATCH_TIMEOUT_MS = 120_000;

// Request headers a management handler may legitimately read. Credentials the
// MCP client presented are never forwarded: the principal is already resolved.
const FORWARDED_HEADERS = [
  'host',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'forwarded',
  'accept-language',
  'user-agent',
];

/** Minimal response sink compatible with the Express handlers and middleware on the management router. */
class CapturedResponse extends EventEmitter {
  statusCode = 200;
  headersSent = false;
  writableEnded = false;
  finished = false;
  destroyed = false;
  locals: Record<string, unknown> = {};
  private readonly headerMap = new Map<string, unknown>();
  private readonly chunks: string[] = [];

  constructor(private readonly onEnd: (status: number, payload: string) => void) {
    super();
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  sendStatus(code: number): this {
    this.statusCode = code;
    return this.end(String(code));
  }

  setHeader(name: string, value: unknown): this {
    this.headerMap.set(name.toLowerCase(), value);
    return this;
  }

  getHeader(name: string): unknown {
    return this.headerMap.get(name.toLowerCase());
  }

  getHeaders(): Record<string, unknown> {
    return Object.fromEntries(this.headerMap);
  }

  hasHeader(name: string): boolean {
    return this.headerMap.has(name.toLowerCase());
  }

  removeHeader(name: string): void {
    this.headerMap.delete(name.toLowerCase());
  }

  set(field: string | Record<string, unknown>, value?: unknown): this {
    if (typeof field === 'string') {
      this.setHeader(field, value);
    } else {
      for (const [key, entry] of Object.entries(field)) this.setHeader(key, entry);
    }
    return this;
  }

  header(field: string | Record<string, unknown>, value?: unknown): this {
    return this.set(field, value);
  }

  append(name: string, value: unknown): this {
    return this.setHeader(name, value);
  }

  type(contentType: string): this {
    return this.setHeader('content-type', contentType);
  }

  writeHead(code: number, headers?: Record<string, unknown>): this {
    this.statusCode = code;
    if (headers) this.set(headers);
    return this;
  }

  flushHeaders(): void {}

  write(chunk: unknown): boolean {
    if (chunk !== undefined && chunk !== null) this.chunks.push(String(chunk));
    return true;
  }

  json(body: unknown): this {
    if (!this.hasHeader('content-type')) this.setHeader('content-type', 'application/json');
    // Look `end` up on the instance: the configuration-transaction middleware
    // replaces it to commit before the response completes.
    return this.end(JSON.stringify(body));
  }

  send(body?: unknown): this {
    if (body !== null && typeof body === 'object' && !Buffer.isBuffer(body)) {
      return this.json(body);
    }
    return this.end(body === undefined || body === null ? '' : String(body));
  }

  end(chunk?: unknown): this {
    if (this.writableEnded) return this;
    if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    }
    this.writableEnded = true;
    this.finished = true;
    this.headersSent = true;
    this.emit('finish');
    this.onEnd(this.statusCode, this.chunks.join(''));
    return this;
  }
}

const parsePayload = (payload: string): unknown => {
  if (!payload) return null;
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
};

const buildRequest = (context: ManagementCallContext, call: ManagementCall): Request => {
  const source = context.sourceRequest;
  const search = call.query ? new URLSearchParams(call.query).toString() : '';
  const url = `${call.path}${search ? `?${search}` : ''}`;
  // The app's request prototype gives the handlers the usual helpers (get,
  // protocol, ip) evaluated against the original connection.
  const req = Object.create((source.app as unknown as { request: object }).request) as Request &
    Record<string, unknown>;
  const headers: Record<string, string | string[]> = { 'content-type': 'application/json' };
  for (const name of FORWARDED_HEADERS) {
    const value = source.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  Object.assign(req, {
    method: call.method,
    url,
    originalUrl: `${defaultConfig.basePath}/api${url}`,
    baseUrl: '',
    headers,
    query: call.query ?? {},
    params: {},
    body: call.body ?? {},
    _body: true,
    socket: source.socket,
    connection: source.socket,
    t: (source as any).t,
    language: (source as any).language,
    requestId: (source as any).requestId,
    user: context.principal.user,
    authVia: context.principal.authVia,
    ...(context.principal.bearerKey ? { bearerKey: context.principal.bearerKey } : {}),
    ...(context.principal.forwardAuthUser
      ? { forwardAuthUser: context.principal.forwardAuthUser }
      : {}),
    ...(context.principal.actor ? { verifiedActor: context.principal.actor } : {}),
  });
  setManagementRequestOrigin(req, {
    routeKind: 'mcp_admin',
    authMethod: context.principal.authMethod,
    ...(context.principal.actor ? { actor: context.principal.actor } : {}),
  });
  setAuditSurface(req, 'admin_mcp');
  return req;
};

export const dispatchManagementCall = (
  context: ManagementCallContext,
  call: ManagementCall,
): Promise<ManagementCallResult> => {
  if (defaultConfig.readonly && call.method !== 'GET') {
    return Promise.resolve({
      status: 403,
      body: { success: false, message: 'MCPHub is running in read-only mode' },
    });
  }

  return new Promise<ManagementCallResult>((resolve) => {
    let settled = false;
    const settle = (result: ManagementCallResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      logger.warn('Admin MCP management call timed out', { method: call.method, path: call.path });
      settle({ status: 504, body: { success: false, message: 'Management call timed out' } });
    }, DISPATCH_TIMEOUT_MS);
    timer.unref?.();

    const req = buildRequest(context, call);
    const res = new CapturedResponse((status, payload) =>
      settle({ status, body: parsePayload(payload) }),
    );
    const done = (error?: unknown) => {
      if (error) {
        const status = (error as { status?: unknown })?.status;
        const expose = (error as { expose?: unknown })?.expose === true;
        if (!expose) logger.error('Admin MCP management call failed', error);
        settle({
          status: typeof status === 'number' && expose ? status : 500,
          body: {
            success: false,
            message: expose ? (error as Error).message : 'Internal server error',
          },
        });
        return;
      }
      settle({ status: 404, body: { success: false, message: 'Not found' } });
    };

    void userContextMiddleware(req, res as any, (error?: unknown) => {
      if (error) {
        done(error);
        return;
      }
      try {
        (context.router as any).handle(req, res, done);
      } catch (error) {
        done(error);
      }
    });
  });
};
