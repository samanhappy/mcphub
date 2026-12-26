import type { Request } from 'express';
import type { SystemConfig } from '../types/index.js';
import config from '../config/index.js';
import {
  getConfiguredPublicPathPrefix,
  getDefaultInstallBaseUrl,
  resolveInstallBaseUrl,
} from './installBaseUrl.js';
import { stripPathPrefix, stripTrailingSlashes } from './basePath.js';
import { ADMIN_MCP_PATH, resolveAdminMcpSettings } from '../services/adminMcp/settings.js';

export const getPublicInstallBaseUrl = (
  req: Request,
  systemConfig?: SystemConfig | null,
): string | undefined => {
  // Express resolves protocol according to the deployment's trust proxy setting.
  const protocol = req.protocol || 'http';
  const host =
    req.headers?.host ||
    (typeof req.get === 'function' ? req.get('host') : undefined) ||
    (req.headers?.[':authority'] as string | undefined);
  const basePath = stripTrailingSlashes(config.basePath || '');
  const resolved = resolveInstallBaseUrl(
    systemConfig,
    host ? `${protocol}://${host}${basePath}` : undefined,
  );
  return resolved ? stripTrailingSlashes(resolved) : undefined;
};

export const getPublicResourceUrl = (req: Request, systemConfig?: SystemConfig | null): string => {
  // This value is used as the audience of OAuth bearer tokens and in the 401
  // challenge's metadata URL, so it must never throw. When no host or configured
  // base URL resolves (internal calls, Host stripped by a proxy), fall back to
  // the instance default; a bound token then fails closed on a mismatch.
  const baseUrl = getPublicInstallBaseUrl(req, systemConfig) ?? getDefaultInstallBaseUrl();
  const path = (req.originalUrl || req.path || '/').split('?')[0];
  const basePath = stripTrailingSlashes(config.basePath || '');
  // Express matches the mount path case-insensitively, so strip it the same way;
  // otherwise `/HUB/mcp` would yield the audience `/hub/HUB/mcp`.
  const resourcePath = stripPathPrefix(path, basePath) || path;
  const publicBase = new URL(baseUrl);
  // Without a configured public URL, the request already contains the deployment prefix.
  const prefix = getConfiguredPublicPathPrefix(systemConfig) ?? basePath;
  return `${publicBase.origin}${prefix}${resourcePath}`;
};

export const getResourceMetadataUrl = (resource: string): string => {
  const url = new URL(resource);
  return `${url.origin}/.well-known/oauth-protected-resource${url.pathname}${url.search}`;
};

const PROTECTED_RESOURCE_WELL_KNOWN_PREFIX = '/.well-known/oauth-protected-resource';

export const getProtectedResourceUrlFromMetadataRequest = (
  req: Request,
  systemConfig?: SystemConfig | null,
): string | undefined => {
  const baseUrl = getPublicInstallBaseUrl(req, systemConfig);
  if (!baseUrl || !req.params?.resourcePath) return baseUrl;
  const publicBase = new URL(baseUrl);
  const prefix = stripTrailingSlashes(publicBase.pathname);
  const basePath = stripTrailingSlashes(config.basePath || '');
  const basePathPrefix = basePath ? `${basePath}${PROTECTED_RESOURCE_WELL_KNOWN_PREFIX}` : '';

  let rawPath: string;
  let mountedUnderBasePath = false;
  if (basePathPrefix && req.path.startsWith(basePathPrefix)) {
    rawPath = req.path.slice(basePathPrefix.length);
    mountedUnderBasePath = true;
  } else if (req.path.startsWith(PROTECTED_RESOURCE_WELL_KNOWN_PREFIX)) {
    rawPath = req.path.slice(PROTECTED_RESOURCE_WELL_KNOWN_PREFIX.length);
  } else {
    return undefined;
  }

  let effectivePath: string;
  if (mountedUnderBasePath) {
    effectivePath = prefix && !rawPath.startsWith(`${prefix}/`) ? `${prefix}${rawPath}` : rawPath;
  } else {
    if (prefix && !rawPath.startsWith(`${prefix}/`)) return undefined;
    effectivePath = rawPath;
  }

  const transportPath = effectivePath.slice(prefix.length);
  if (transportPath === ADMIN_MCP_PATH) {
    // The admin MCP endpoint is its own protected resource (ADR 0007 §4),
    // advertised only while it is served.
    return resolveAdminMcpSettings(systemConfig).enabled
      ? `${publicBase.origin}${effectivePath}`
      : undefined;
  }
  if (
    !/^\/(?:mcp(?:\/.*)?|sse(?:\/.*)?|messages)$/.test(transportPath) &&
    !/^\/[^/]+\/(?:mcp(?:\/.*)?|sse(?:\/.*)?|messages)$/.test(transportPath)
  )
    return undefined;
  return `${publicBase.origin}${effectivePath}`;
};
