import { ServerConfigValidationError } from './serverConfigValidation.js';

// Only fixed, non-secret values are allowed in the front-channel URL.
// Protocol fields and extensions that need dedicated handling are excluded.
export const validateAuthorizationParams = (input: unknown): Record<string, string> | undefined => {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ServerConfigValidationError('oauth.authorizationParams must be an object');
  }
  const params: Record<string, string> = {};
  for (const [name, value] of Object.entries(input)) {
    if (name === 'access_type') {
      if (value !== 'offline' && value !== 'online')
        throw new ServerConfigValidationError(
          'oauth.authorizationParams.access_type must be offline or online',
        );
    } else if (name === 'prompt') {
      if (
        value !== 'consent' &&
        value !== 'login' &&
        value !== 'select_account' &&
        value !== 'none'
      )
        throw new ServerConfigValidationError(
          'oauth.authorizationParams.prompt must be consent, login, select_account or none',
        );
    } else {
      throw new ServerConfigValidationError(
        'oauth.authorizationParams supports only access_type and prompt',
      );
    }
    params[name] = value;
  }
  return Object.keys(params).length ? params : undefined;
};

export const applyAuthorizationParams = (url: URL, input: unknown): URL => {
  const params = validateAuthorizationParams(input);
  if (!params) return url;
  const result = new URL(url);
  for (const [name, value] of Object.entries(params)) {
    for (const [existingName, existingValue] of result.searchParams) {
      if (existingName.toLowerCase() !== name) continue;
      if (existingName === name && existingValue === value) continue;
      // The SDK adds prompt=consent when offline_access is in scope; let an
      // explicitly configured prompt replace that default while still rejecting
      // conflicts with any other prompt value.
      if (name === 'prompt' && existingName === name && existingValue === 'consent') continue;
      throw new ServerConfigValidationError(
        `oauth.authorizationParams.${name} conflicts with the authorization URL`,
      );
    }
    result.searchParams.set(name, value);
  }
  return result;
};

// With nothing configured or detected, only scopes the issuer advertises may be requested:
// inventing one makes servers that don't offer it reject the request (#1622). The SDK adds
// offline_access only to a non-empty scope, so an issuer offering it is asked here.
export const defaultOfflineScope = (
  advertised: string[] | undefined,
  grantTypes: string[],
): string | undefined =>
  grantTypes.includes('refresh_token') && advertised?.includes('offline_access')
    ? ['openid', 'offline_access'].filter((value) => advertised.includes(value)).join(' ')
    : undefined;
