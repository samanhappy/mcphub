/**
 * Identify OAuth errors that require interactive user re-authorization rather
 * than background reconnect retries (for example, an expired access token with
 * no refresh token, a missing refresh token/issuer, or a rejected refresh grant).
 */
export const isOAuthReauthorizationError = (error: unknown): boolean => {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof (error as { message?: unknown })?.message === 'string'
          ? (error as { message: string }).message
          : '';
  return (
    message.includes('OAuth authorization required') ||
    message.includes('Authorization required') ||
    message.includes('OAuth access token expired') ||
    message.includes('Missing OAuth issuer or refresh token')
  );
};
