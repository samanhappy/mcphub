import type { SystemConfig } from '../types/index.js';
import { normalizeBasePath, stripPathPrefix } from './basePath.js';
import { getConfiguredPublicPathPrefix } from './installBaseUrl.js';
import { normalizeSmartRoutingGroup } from './smartRoutingPath.js';

/**
 * Human-readable description of an RFC 8707 `resource` URI for the OAuth
 * consent screen. The resource tells the user which MCPHub target the client
 * is asking to access (e.g. the aggregated `/mcp` endpoint or a single server
 * behind `/mcp/{name}`).
 */
export type ResourceTargetKind =
  | 'all'
  | 'smart'
  | 'target'
  | 'server'
  | 'group'
  | 'admin'
  | 'unknown';

export interface ResourceTarget {
  /** The raw `resource` URI as sent by the client. */
  raw: string;
  /** URL pathname (trailing slashes stripped), or the raw string when unparseable. */
  path: string;
  kind: ResourceTargetKind;
  /** Target name for `/mcp/{name}` resources (e.g. a server or group name). */
  name?: string;
  /** Group name for explicit `$smart/{group}` resources. */
  smartGroup?: string;
  /** Optional user prefix for `/{user}/mcp/{name}` resources. */
  user?: string;
}

/**
 * Parse a `resource` URI into a ResourceTarget. Best-effort: an unparseable
 * URI is surfaced as `unknown` rather than failing the authorization request,
 * so a malformed-but-harmless parameter can never block consent.
 *
 * Mapping follows the routing surface (see AGENTS.md):
 * - `/` or `/mcp` (the aggregate endpoint) -> `all`
 * - `/mcp/$smart` (smart routing) -> `smart`
 * - `/mcp/{name}` -> `target` (caller may resolve to `server`/`group`)
 * - `/mcp-admin` (the admin MCP endpoint) -> `admin`
 * - anything else -> `unknown`
 *
 * The deployment prefix is the path of the configured public URL, as in
 * `getPublicResourceUrl`, or BASE_PATH. The prefix and the fixed route segments
 * match case-insensitively because Express routes do; names keep their case.
 */
export function parseResourceTarget(
  raw: string,
  systemConfig?: Pick<SystemConfig, 'install'> | null,
): ResourceTarget {
  let pathname: string;
  try {
    pathname = new URL(raw).pathname;
  } catch {
    pathname = raw;
  }

  // Strip trailing slashes without a regex: `/\/+$/` is quadratic on a long
  // run of slashes followed by a non-slash (user-controlled `resource`), i.e.
  // an unauthenticated ReDoS on GET /oauth/authorize (CWE-1333).
  let clean = pathname;
  while (clean.endsWith('/')) clean = clean.slice(0, -1);

  const routePath =
    stripPathPrefix(clean, getConfiguredPublicPathPrefix(systemConfig) ?? '') ??
    stripPathPrefix(clean, normalizeBasePath(process.env.BASE_PATH)) ??
    clean;
  const fixedRoute = routePath.toLowerCase();

  if (!fixedRoute || fixedRoute === '/mcp') {
    return { raw, path: clean, kind: 'all' };
  }
  if (fixedRoute === '/mcp-admin') {
    // The admin MCP endpoint (ADR 0007): the consent screen must make the
    // elevated access explicit, since no dedicated OAuth scope marks it.
    return { raw, path: clean, kind: 'admin' };
  }

  const directTransportMatch = routePath.match(/^\/(?:mcp|sse)\/(.+)$/i);
  const scopedTransportMatch = directTransportMatch
    ? null
    : routePath.match(/^\/([^/]+)\/(?:mcp|sse)\/(.+)$/i);
  let group = directTransportMatch?.[1] ?? scopedTransportMatch?.[2];
  let user = scopedTransportMatch?.[1];
  try {
    if (group) group = decodeURIComponent(group);
  } catch {
    // Keep malformed encodings unchanged for best-effort display.
  }
  try {
    if (user) user = decodeURIComponent(user);
  } catch {
    // Keep malformed encodings unchanged for best-effort display.
  }
  const normalizedGroup = normalizeSmartRoutingGroup(group);
  if (normalizedGroup === '$smart' || normalizedGroup?.startsWith('$smart/')) {
    const smartGroup = normalizedGroup.startsWith('$smart/')
      ? normalizedGroup.slice('$smart/'.length)
      : undefined;
    return {
      raw,
      path: clean,
      kind: 'smart',
      ...(smartGroup ? { smartGroup } : {}),
      ...(user ? { user } : {}),
    };
  }

  const mcpMatch = routePath.match(/^\/(?:mcp|sse)\/([^/]+)$/i);
  if (mcpMatch) {
    let name = mcpMatch[1];
    try {
      name = decodeURIComponent(name);
    } catch {
      // Leave the raw name as-is if it is not valid percent-encoding.
    }
    return { raw, path: clean, kind: 'target', name };
  }

  const scopedMatch = routePath.match(/^\/([^/]+)\/(?:mcp|sse)\/([^/]+)$/i);
  if (scopedMatch) {
    let user = scopedMatch[1];
    let name = scopedMatch[2];
    try {
      user = decodeURIComponent(user);
    } catch {
      // Leave raw user segment unchanged if not valid percent-encoding.
    }
    try {
      name = decodeURIComponent(name);
    } catch {
      // Leave the raw name as-is if it is not valid percent-encoding.
    }
    return { raw, path: clean, kind: 'target', name, user };
  }

  // Fail safe: an unrecognized prefix must not hide the elevated-access warning.
  if (fixedRoute.endsWith('/mcp-admin')) {
    return { raw, path: clean, kind: 'admin' };
  }

  return { raw, path: clean, kind: 'unknown' };
}
