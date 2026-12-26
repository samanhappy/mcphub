/**
 * Transport-level credential handling shared by the OpenAPI and GraphQL
 * clients (#1657). Both wrap an arbitrary HTTP endpoint and accept the same
 * `OpenAPISecurityConfig` shape, so the encoding rules and the OAuth2
 * client-credentials request live here instead of being duplicated per client.
 */
import type { AxiosInstance } from 'axios';
import type { OpenAPISecurityConfig } from '../types/index.js';
import { assertSafeUrl, ssrfConnectionOptions } from './ssrf.js';

export type OAuth2SecurityConfig = NonNullable<OpenAPISecurityConfig['oauth2']>;

function isPrintableAscii(value: string): boolean {
  return /^[\x20-\x7E]*$/.test(value);
}

// Strict base64 check: the alphabet plus canonical padding must round-trip
// through decode → encode unchanged. Buffer.from alone is too lenient (it
// silently drops invalid characters), which would misread raw secrets as
// encoded ones.
function tryDecodeBase64Utf8(value: string): string | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    return null;
  }
  const decoded = Buffer.from(value, 'base64').toString('utf8');
  const stripPadding = (input: string) => input.replace(/=+$/, '');
  return stripPadding(Buffer.from(decoded, 'utf8').toString('base64')) === stripPadding(value)
    ? decoded
    : null;
}

// HTTP Basic transmits base64("user:password"), but users reasonably enter the
// raw `user:pass` pair into the credentials field (#1079). Encode such values
// automatically; keep a value only when it decodes to printable
// `user:pass`-shaped text (contains ':'), the conservative test for a
// credential that was pre-encoded upstream. Anything ambiguous (e.g. a token
// without a colon) is treated as raw and encoded.
export function toBasicAuthCredentials(credentials: string): string {
  const decoded = tryDecodeBase64Utf8(credentials);
  if (decoded !== null && isPrintableAscii(decoded) && decoded.includes(':')) {
    return credentials;
  }
  return Buffer.from(credentials, 'utf8').toString('base64');
}

export function setAuthorizationHeader(client: AxiosInstance, token?: string): void {
  if (token) {
    client.defaults.headers.common['Authorization'] = 'Bearer ' + token;
    return;
  }

  delete client.defaults.headers.common['Authorization'];
}

/**
 * Apply one security config onto a specific axios instance: default headers
 * for header-based credentials, a request interceptor for query params, and a
 * returned static cookie for the caller to manage (cookies cannot live in axios
 * defaults).
 */
export function applySecurityToClient(
  client: AxiosInstance,
  securityConfig?: OpenAPISecurityConfig,
): { staticCookieHeader?: string } {
  if (!securityConfig || securityConfig.type === 'none') {
    return {};
  }

  switch (securityConfig.type) {
    case 'apiKey': {
      if (securityConfig.apiKey) {
        const { name, in: location, value } = securityConfig.apiKey;
        // An empty/absent value means the credential has not been supplied
        // yet ("needs credentials"); skip injection rather than sending a
        // broken empty header/param/cookie (#1077).
        if (location === 'header' && value) {
          client.defaults.headers.common[name] = value;
        } else if (location === 'query' && value) {
          client.interceptors.request.use((config: any) => {
            config.params = { ...config.params, [name]: value };
            return config;
          });
        } else if (location === 'cookie' && value) {
          return { staticCookieHeader: `${name}=${value}` };
        }
      }
      return {};
    }

    case 'http': {
      if (securityConfig.http) {
        const { scheme, credentials } = securityConfig.http;
        if (scheme === 'bearer' && credentials) {
          client.defaults.headers.common['Authorization'] = `Bearer ${credentials}`;
        } else if (scheme === 'basic' && credentials) {
          // Accept the raw `user:pass` form and pre-encoded base64 alike (#1079).
          const trimmed = credentials.trim();
          if (trimmed) {
            client.defaults.headers.common['Authorization'] =
              `Basic ${toBasicAuthCredentials(trimmed)}`;
          }
        }
      }
      return {};
    }

    case 'oauth2':
      setAuthorizationHeader(client, securityConfig.oauth2?.token);
      return {};

    case 'openIdConnect':
      setAuthorizationHeader(client, securityConfig.openIdConnect?.token);
      return {};
  }
}

export function hasValidOAuth2Token(oauth2: OAuth2SecurityConfig): boolean {
  if (!oauth2.token) {
    return false;
  }

  if (typeof oauth2.expiresAt !== 'number') {
    return true;
  }

  return oauth2.expiresAt > Date.now() + 30_000;
}

/**
 * Run the OAuth2 client-credentials exchange. The token endpoint is validated
 * with the same owner-scoped SSRF policy as tool requests, which matters for
 * the unsaved preview endpoint that accepts a complete server config.
 */
export async function fetchOAuth2ClientCredentialsToken(params: {
  oauth2: OAuth2SecurityConfig;
  httpClient: AxiosInstance;
  allowInternal: boolean;
}): Promise<{ token: string; expiresAt?: number }> {
  const { oauth2, httpClient, allowInternal } = params;
  if (!oauth2.tokenUrl || !oauth2.clientId) {
    throw new Error('OAuth2 client credentials require both tokenUrl and clientId');
  }

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: oauth2.clientId,
  });

  if (oauth2.clientSecret) {
    body.set('client_secret', oauth2.clientSecret);
  }

  if (Array.isArray(oauth2.scopes) && oauth2.scopes.length > 0) {
    body.set('scope', oauth2.scopes.join(' '));
  }

  const safeTokenUrl = await assertSafeUrl(oauth2.tokenUrl, { allowInternal });

  const response = await httpClient.request({
    ...ssrfConnectionOptions(allowInternal),
    method: 'post',
    url: safeTokenUrl,
    baseURL: undefined,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    data: body.toString(),
  });

  const tokenResponse = response.data as {
    access_token?: string;
    expires_in?: number;
  };

  if (!tokenResponse?.access_token) {
    throw new Error('OAuth2 token endpoint did not return an access_token');
  }

  const expiresAt =
    typeof tokenResponse.expires_in === 'number' && tokenResponse.expires_in > 0
      ? Date.now() + tokenResponse.expires_in * 1000
      : undefined;

  return { token: tokenResponse.access_token, expiresAt };
}
