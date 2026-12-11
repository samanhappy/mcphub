import type { Request } from 'express';
import type { SystemConfig } from '../types/index.js';
import config from '../config/index.js';
import { getDefaultInstallBaseUrl, resolveInstallBaseUrl } from './installBaseUrl.js';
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
  return resolveInstallBaseUrl(systemConfig, host ? `${protocol}://${host}` : undefined);
};

export const getPublicResourceUrl = (req: Request, systemConfig?: SystemConfig | null): string => {
  // This value is used as the audience of OAuth bearer tokens and in the 401
  // challenge's metadata URL, so it must never throw. When no host or configured
  // base URL resolves (internal calls, Host stripped by a proxy), fall back to
  // the instance default; a bound token then fails closed on a mismatch.
  const baseUrl = getPublicInstallBaseUrl(req, systemConfig) ?? getDefaultInstallBaseUrl();
  const path = (req.originalUrl || req.path || '/').split('?')[0];
  const basePath = (config.basePath || '').replace(/\/+$/, '');
  const resourcePath =
    basePath && path.startsWith(`${basePath}/`) ? path.slice(basePath.length) : path;
  const publicBase = new URL(baseUrl);
  // Without a configured public URL, the request already contains the deployment prefix.
  const prefix =
    systemConfig?.install?.baseUrl?.trim() || process.env.INSTALL_BASE_URL?.trim()
      ? publicBase.pathname.replace(/\/+$/, '')
      : basePath;
  return `${publicBase.origin}${prefix}${resourcePath}`;
};

export const getResourceMetadataUrl = (resource: string): string => {
  const url = new URL(resource);
  return `${url.origin}/.well-known/oauth-protected-resource${url.pathname}${url.search}`;
};

export const getProtectedResourceUrlFromMetadataRequest = (
  req: Request,
  systemConfig?: SystemConfig | null,
): string | undefined => {
  const baseUrl = getPublicInstallBaseUrl(req, systemConfig);
  if (!baseUrl || !req.params?.resourcePath) return baseUrl;
  const publicBase = new URL(baseUrl);
  const prefix =
    systemConfig?.install?.baseUrl?.trim() || process.env.INSTALL_BASE_URL?.trim()
      ? publicBase.pathname.replace(/\/+$/, '')
      : (config.basePath || '').replace(/\/+$/, '');
  const path = req.path.slice('/.well-known/oauth-protected-resource'.length);
  if (prefix && !path.startsWith(`${prefix}/`)) return undefined;
  const transportPath = path.slice(prefix.length);
  if (transportPath === ADMIN_MCP_PATH) {
    // The admin MCP endpoint is its own protected resource (ADR 0007 §4),
    // advertised only while it is served.
    return resolveAdminMcpSettings(systemConfig).enabled
      ? `${publicBase.origin}${path}`
      : undefined;
  }
  if (
    !/^\/(?:mcp(?:\/.*)?|sse(?:\/.*)?|messages)$/.test(transportPath) &&
    !/^\/[^/]+\/(?:mcp(?:\/.*)?|sse(?:\/.*)?|messages)$/.test(transportPath)
  )
    return undefined;
  return `${publicBase.origin}${path}`;
};
