import { apiPost } from '../utils/fetchInterceptor';

export type OAuthDisconnectScope = 'tokens' | 'all';

export const disconnectServerOAuth = (
  serverName: string,
  scope: OAuthDisconnectScope = 'tokens',
) =>
  apiPost(`/servers/${encodeURIComponent(serverName)}/oauth/disconnect`, {
    scope,
  });

export type SharedOAuthAuthorization =
  | {
      status: 'authorization_required';
      authorizationUrl: string;
      expiresAt?: number;
      clientIdConfigured?: boolean;
    }
  | { status: 'connected' };

/** Ask the hub for a shared OAuth authorization URL the callback will still accept. */
export const authorizeServerOAuth = (serverName: string) =>
  apiPost<{ success: boolean; message?: string; data?: SharedOAuthAuthorization }>(
    `/servers/${encodeURIComponent(serverName)}/oauth/authorize`,
    {},
  );
