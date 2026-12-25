import { ServerConfig } from '../types/index.js';

export const DEFAULT_OAUTH_REDIRECT_URI = 'http://localhost:3000/oauth/callback';

const isHttpProtocol = (protocol: string): boolean => protocol === 'http:' || protocol === 'https:';

export const sanitizeRedirectUri = (input?: unknown): string | null => {
  if (typeof input !== 'string') {
    return null;
  }

  const trimmed = input.trim();
  if (!trimmed || trimmed.includes('#')) {
    return null;
  }

  try {
    const url = new URL(trimmed);
    if (!isHttpProtocol(url.protocol)) {
      return null;
    }
    // Drop only the `server` pairs and keep the rest as written: re-serializing
    // through URLSearchParams would re-encode them (`/` -> `%2F`, `:` -> `%3A`),
    // and a redirect_uri has to match the registered one exactly.
    const kept = url.search
      .slice(1)
      .split('&')
      .filter((pair) => pair === '' || new URLSearchParams(pair).keys().next().value !== 'server');
    const query = kept.join('&');
    url.search = query ? `?${query}` : '';
    return url.toString();
  } catch {
    return null;
  }
};

export const buildRedirectUriFromBase = (baseUrl?: string): string | null => {
  if (typeof baseUrl !== 'string') {
    return null;
  }

  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const base = new URL(trimmed);
    if (!isHttpProtocol(base.protocol)) {
      return null;
    }
    base.search = '';
    base.hash = '';
    if (!base.pathname.endsWith('/')) {
      base.pathname = `${base.pathname}/`;
    }
    const redirect = new URL('oauth/callback', base);
    return sanitizeRedirectUri(redirect.toString());
  } catch {
    return null;
  }
};

export const getConfiguredRedirectUris = (serverConfig: ServerConfig): string[] => {
  const explicitRedirectUri = sanitizeRedirectUri(serverConfig.oauth?.redirectUri);
  const rawMetadataRedirectUris = serverConfig.oauth?.dynamicRegistration?.metadata?.redirect_uris;
  const metadataRedirectUris = Array.isArray(rawMetadataRedirectUris)
    ? rawMetadataRedirectUris
        .map((uri) => sanitizeRedirectUri(uri))
        .filter((uri): uri is string => Boolean(uri))
    : [];

  const redirectUris: string[] = [];

  if (explicitRedirectUri) {
    redirectUris.push(explicitRedirectUri);
  }

  for (const uri of metadataRedirectUris) {
    if (!redirectUris.includes(uri)) {
      redirectUris.push(uri);
    }
  }

  return redirectUris;
};

export const resolvePreferredRedirectUris = (
  serverConfig: ServerConfig,
  systemInstallBaseUrl?: string,
): string[] => {
  const configuredRedirectUris = getConfiguredRedirectUris(serverConfig);
  if (configuredRedirectUris.length > 0) {
    return configuredRedirectUris;
  }

  return [buildRedirectUriFromBase(systemInstallBaseUrl) ?? DEFAULT_OAUTH_REDIRECT_URI];
};
