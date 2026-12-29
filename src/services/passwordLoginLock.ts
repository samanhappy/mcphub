/**
 * Pure helpers about the password-login lock, kept apart from config loading so
 * the settings API and the SSO administrator guard share one definition.
 */
import type { BetterAuthRuntimeConfig } from './betterAuthConfig.js';

/**
 * Password login is refused now, or will be as soon as an enabled provider's
 * route is mounted (after a restart). Guards that keep an SSO administrator
 * around use this rather than `disablePasswordLogin`, so a switch that comes
 * back into force later cannot find nobody able to sign in.
 */
export const isPasswordLoginLockArmed = (
  runtime: Pick<
    BetterAuthRuntimeConfig,
    'disablePasswordLogin' | 'passwordLoginLockRequested' | 'enabled'
  >,
): boolean =>
  runtime.disablePasswordLogin === true ||
  (runtime.passwordLoginLockRequested === true && runtime.enabled === true);

/**
 * Provider ids, as stored on Better Auth `account` rows, of the SSO providers
 * enabled in the configuration.
 */
export const getEnabledSsoProviderIds = (
  runtime: Pick<BetterAuthRuntimeConfig, 'providers'>,
): string[] => {
  const providers = runtime.providers;
  if (!providers) return [];
  return [
    ...(providers.google?.enabled ? ['google'] : []),
    ...(providers.github?.enabled ? ['github'] : []),
    ...(providers.oidc?.enabled ? [providers.oidc.providerId] : []),
  ];
};
