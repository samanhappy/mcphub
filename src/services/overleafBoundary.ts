import type { AuthorizationRequest } from './authorization/types.js';

const shadow = /^ol_[a-f0-9]{24}$/i;
export const isOverleafPrincipal = (user: { username?: unknown } | null | undefined): boolean =>
  typeof user?.username === 'string' && shadow.test(user.username);

const origin = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
};

export const overleafOrigins = () => {
  if (process.env.OVERLEAF_AUTO_PROVISION_ENABLED !== '1') return undefined;
  const hub = origin(process.env.PUBLIC_HUB_ORIGIN);
  const overleaf = origin(process.env.OVERLEAF_BASE_URL);
  return hub && overleaf && hub !== overleaf ? { hub, overleaf } : undefined;
};

export const isOverleafResource = (resource: unknown, issuer: string | undefined): boolean =>
  Boolean(issuer && resource === issuer.replace(/\/$/, '') + '/mcp/overleaf');

const oauthFields = new Set([
  'client_id', 'redirect_uri', 'response_type', 'scope', 'state',
  'resource', 'code_challenge', 'code_challenge_method',
]);

export const parseOverleafReturn = (value: unknown, issuer: string): Record<string, string> | null => {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const url = new URL(value);
    if (url.origin !== issuer || url.username || url.password || url.hash ||
        url.pathname !== '/oauth/authorize') return null;
    const params: Record<string, string> = {};
    for (const [key, val] of url.searchParams) {
      if (!oauthFields.has(key) || Object.hasOwn(params, key)) return null;
      params[key] = val;
    }
    if (!params.client_id || !params.redirect_uri || params.response_type !== 'code' ||
        !isOverleafResource(params.resource, issuer)) return null;
    return params;
  } catch {
    return null;
  }
};

const actions = new Set([
  'server.discover', 'server.invoke', 'tool.discover', 'tool.invoke',
  'prompt.discover', 'prompt.get', 'resource.discover', 'resource.read',
]);

// An intersection with existing policy, never a new grant. Restrict even when
// provisioning is off so existing identities do not gain broader visibility.
export const overleafDenied = (request: AuthorizationRequest): boolean =>
  isOverleafPrincipal(request.subject.principal) &&
  (request.resource.serverName !== 'overleaf' || !actions.has(request.action));

export const shadowDashboardAllowed = (method: string, pathname: string, basePath: string): boolean =>
  (method === 'GET' && pathname === basePath + '/api/auth/user') ||
  (method === 'PUT' && pathname === basePath + '/api/credentials/overleaf');
