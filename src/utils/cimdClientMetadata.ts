/**
 * Client ID Metadata Document (CIMD) that MCPHub publishes about *itself*, as an
 * OAuth client of upstream MCP servers.
 *
 * Counterpart of `services/cimdClientService.ts`, which resolves the documents of
 * clients presenting a URL `client_id` to MCPHub's own authorization server. Here
 * MCPHub is the client: draft-ietf-oauth-client-id-metadata-document (SEP-991)
 * lets it identify itself with the HTTPS URL of this document instead of
 * registering through RFC 7591 Dynamic Client Registration, which the MCP
 * revision 2026-07-28 deprecated. Authorization servers that never implemented
 * DCR, or dropped it, are otherwise unreachable.
 *
 * The document is deliberately static and server-independent: it names the hub
 * and its own callback URL, nothing else, so publishing it at an unauthenticated
 * URL discloses nothing about the configured upstream servers. A server whose
 * callback differs from the published one keeps using dynamic registration.
 */

import type { OAuthClientMetadata } from '@modelcontextprotocol/client';
import { validateClientMetadataUrl } from '../clients/mcpSdkClient.js';
import { buildRedirectUriFromBase, DEFAULT_OAUTH_REDIRECT_URI } from './oauthRedirectUri.js';

/** Path of the published document, relative to the installation base URL. */
export const CIMD_CLIENT_METADATA_PATH = 'oauth/client-metadata.json';

/** Name of the hub as a client; individual servers are never named. */
export const CIMD_CLIENT_NAME = 'MCPHub';

export type CimdClientMetadataDocument = OAuthClientMetadata & { client_id: string };

const resolveAgainstBaseUrl = (baseUrl: string | undefined, path: string): string | undefined => {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    return new URL(path, trimmed.endsWith('/') ? trimmed : `${trimmed}/`).toString();
  } catch {
    return undefined;
  }
};

/** URL the document is served from, whatever its scheme. */
export const buildCimdClientMetadataUrl = (baseUrl?: string): string | undefined =>
  resolveAgainstBaseUrl(baseUrl, CIMD_CLIENT_METADATA_PATH);

/**
 * URL MCPHub may present as its `client_id`, or `undefined` when the document
 * cannot serve as one. The authorization server dereferences it, so the SDK
 * requires HTTPS with a non-root path; an installation reachable only over HTTP
 * (the default `http://localhost:3000`) keeps using dynamic registration.
 */
export const resolveCimdClientId = (baseUrl?: string): string | undefined => {
  const url = buildCimdClientMetadataUrl(baseUrl);
  if (!url) {
    return undefined;
  }

  try {
    validateClientMetadataUrl(url);
  } catch {
    return undefined;
  }

  return url;
};

/** Callback URI the published document registers. */
export const cimdRedirectUri = (baseUrl?: string): string =>
  buildRedirectUriFromBase(baseUrl) ?? DEFAULT_OAUTH_REDIRECT_URI;

/**
 * The document itself. `client_id` must equal the URL it is served from, and the
 * authentication method must stay asymmetric: a CIMD client cannot establish a
 * shared secret, so the spec prohibits `client_secret_*` methods.
 */
export const buildCimdClientMetadataDocument = (
  baseUrl?: string,
): CimdClientMetadataDocument | undefined => {
  const clientId = buildCimdClientMetadataUrl(baseUrl);
  if (!clientId) {
    return undefined;
  }

  return {
    client_id: clientId,
    client_name: CIMD_CLIENT_NAME,
    redirect_uris: [cimdRedirectUri(baseUrl)],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
};
