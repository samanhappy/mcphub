// Must match OAUTH_CALLBACK_CHANNEL in src/controllers/oauthCallbackController.ts.
export const OAUTH_CALLBACK_CHANNEL = 'mcphub-oauth-callback';

/**
 * Calls onComplete when an OAuth callback page in another tab or popup
 * finishes, so the dashboard can refetch server status right away (#1754).
 * Returns an unsubscribe function. A no-op where BroadcastChannel is missing.
 */
export const subscribeToOAuthCallbacks = (onComplete: () => void): (() => void) => {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  const channel = new BroadcastChannel(OAUTH_CALLBACK_CHANNEL);
  channel.onmessage = (event: MessageEvent) => {
    if (event.data?.type === 'oauth-callback-complete') onComplete();
  };
  return () => channel.close();
};
