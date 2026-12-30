import { loadSettings } from '../config/index.js';
import { getSystemConfigDao } from '../dao/DaoFactory.js';
import { BetterAuthConfig, BetterAuthOidcProviderConfig, SystemConfig } from '../types/index.js';
import { resolveInstallBaseUrl } from '../utils/installBaseUrl.js';
import {
  normalizeOptionalString,
  normalizeStringArray,
  resolveBooleanSetting,
  resolveStringArraySetting,
  resolveStringSetting,
} from '../utils/settingResolvers.js';
import { getCachedSystemConfig, isDatabaseModeEnabled } from '../utils/systemConfigCache.js';
import { parseEmailDomainList } from './ssoEmailDomain.js';

const DEFAULT_BETTER_AUTH_BASE_PATH = '/api/auth/better';
const DEFAULT_OIDC_SCOPES = ['openid', 'profile', 'email'];
const DEFAULT_OIDC_PROVIDER_ID = 'oidc';
const VALID_OIDC_PROMPTS = new Set<string>([
  'none',
  'login',
  'create',
  'consent',
  'select_account',
  'select_account consent',
  'login consent',
]);

export type SsoProviderName = 'google' | 'github' | 'oidc';

// SSO providers whose Better Auth handler this process mounted at startup.
// Providers are registered once, when `src/betterAuth.ts` loads, so one enabled
// later in Settings has no working sign-in route until a restart.
let mountedSsoProviders: ReadonlySet<SsoProviderName> = new Set();

export const setMountedSsoProviders = (providers: Iterable<SsoProviderName>): void => {
  mountedSsoProviders = new Set(providers);
};

export interface BetterAuthRuntimeConfig {
  enabled: boolean;
  basePath: string;
  trustedOrigins: string[];
  disableAutoCreate: boolean;
  /**
   * Username/password login is refused. Only ever true while an SSO provider is
   * enabled and its sign-in route is mounted, so the switch cannot leave a
   * deployment without any way to log in.
   */
  disablePasswordLogin: boolean;
  /**
   * The password-login switch as set (environment variable over the stored
   * setting), whether or not an enabled, mounted provider makes it apply now.
   * Guards use it so a switch that comes back into force later, for example
   * when a provider is re-enabled or mounted after a restart, still finds an
   * administrator able to sign in with SSO.
   */
  passwordLoginLockRequested: boolean;
  /**
   * Bare email domains SSO sign-in is limited to; empty means any domain.
   * Local username/password accounts are never checked against it.
   */
  allowedEmailDomains: string[];
  providers: {
    google: {
      enabled: boolean;
    };
    github: {
      enabled: boolean;
    };
    oidc: {
      enabled: boolean;
      providerId: string;
      discoveryUrl?: string;
      scopes: string[];
      pkce: boolean;
      prompt?: BetterAuthOidcProviderConfig['prompt'];
      emailClaim: string;
      trustEmail: boolean;
    };
  };
}

const normalizePath = (value: unknown): string => {
  const normalizedValue = normalizeOptionalString(value);
  if (!normalizedValue) {
    return DEFAULT_BETTER_AUTH_BASE_PATH;
  }
  return normalizedValue.startsWith('/') ? normalizedValue : `/${normalizedValue}`;
};

const normalizeTrustedOrigin = (value: unknown): string | null => {
  const normalizedValue = normalizeOptionalString(value);
  if (!normalizedValue) {
    return null;
  }

  try {
    return new URL(normalizedValue).origin;
  } catch {
    return null;
  }
};

const normalizePrompt = (value: unknown): BetterAuthOidcProviderConfig['prompt'] | undefined => {
  const normalizedValue = normalizeOptionalString(value);
  if (!normalizedValue || !VALID_OIDC_PROMPTS.has(normalizedValue)) {
    return undefined;
  }

  return normalizedValue as BetterAuthOidcProviderConfig['prompt'];
};

export const resolveBetterAuthBaseUrl = (systemConfig?: SystemConfig | null): string | undefined =>
  normalizeOptionalString(process.env.BETTER_AUTH_URL) ||
  normalizeOptionalString(systemConfig?.auth?.betterAuth?.baseUrl) ||
  resolveInstallBaseUrl(systemConfig);

const resolvePromptSetting = (
  envValue: string | undefined,
  settingsValue: unknown,
): BetterAuthOidcProviderConfig['prompt'] | undefined => {
  const envOverride = normalizePrompt(envValue);
  if (envOverride !== undefined) {
    return envOverride;
  }

  return normalizePrompt(settingsValue);
};

export const resolveBetterAuthRuntimeConfig = (
  systemConfig?: SystemConfig | null,
): BetterAuthRuntimeConfig => {
  const betterAuthSettings: BetterAuthConfig = systemConfig?.auth?.betterAuth || {};
  const providerSettings = betterAuthSettings.providers || {};
  const oidcSettings = providerSettings.oidc || {};
  const databaseModeEnabled = isDatabaseModeEnabled();
  const betterAuthEnabled =
    resolveBooleanSetting(process.env.BETTER_AUTH_ENABLED, betterAuthSettings.enabled, true) &&
    databaseModeEnabled;
  const basePath = normalizePath(
    resolveStringSetting(process.env.BETTER_AUTH_BASE_PATH, betterAuthSettings.basePath),
  );
  const trustedOriginSettings = resolveStringArraySetting(
    process.env.BETTER_AUTH_TRUSTED_ORIGINS,
    betterAuthSettings.trustedOrigins,
    [],
  );
  const trustedOrigins = Array.from(
    new Set(
      [
        ...trustedOriginSettings,
        process.env.BETTER_AUTH_URL,
        betterAuthSettings.baseUrl,
        resolveInstallBaseUrl(systemConfig),
      ]
        .map((value) => normalizeTrustedOrigin(value))
        .filter((value): value is string => Boolean(value)),
    ),
  );

  const googleEnvConfigured = Boolean(
    process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET,
  );
  const githubEnvConfigured = Boolean(
    process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET,
  );
  const oidcEnvConfigured = Boolean(process.env.OIDC_CLIENT_ID && process.env.OIDC_CLIENT_SECRET);
  const oidcDiscoveryUrl = resolveStringSetting(
    process.env.BETTER_AUTH_OIDC_DISCOVERY_URL,
    resolveStringSetting(process.env.OIDC_DISCOVERY_URL, oidcSettings.discoveryUrl),
  );
  const oidcProviderId =
    resolveStringSetting(
      process.env.BETTER_AUTH_OIDC_PROVIDER_ID,
      oidcSettings.providerId,
      DEFAULT_OIDC_PROVIDER_ID,
    ) || DEFAULT_OIDC_PROVIDER_ID;
  const oidcScopes = resolveStringArraySetting(
    process.env.BETTER_AUTH_OIDC_SCOPES,
    oidcSettings.scopes,
    DEFAULT_OIDC_SCOPES,
  );
  const oidcPkce = resolveBooleanSetting(
    process.env.BETTER_AUTH_OIDC_PKCE,
    oidcSettings.pkce,
    true,
  );
  const oidcPrompt = resolvePromptSetting(process.env.BETTER_AUTH_OIDC_PROMPT, oidcSettings.prompt);
  // Claim names are public, literal keys. Never expand environment placeholders in them.
  const emailClaim =
    process.env.BETTER_AUTH_OIDC_EMAIL_CLAIM?.trim() ||
    (typeof oidcSettings.emailClaim === 'string' && oidcSettings.emailClaim.trim()) ||
    'email';
  const oidcTrustEmail =
    emailClaim === 'email' &&
    resolveBooleanSetting(process.env.BETTER_AUTH_OIDC_TRUST_EMAIL, undefined, false);
  const oidcEnabledSetting = resolveBooleanSetting(
    process.env.BETTER_AUTH_OIDC_ENABLED,
    oidcSettings.enabled,
    false,
  );
  const oidcEnabled =
    betterAuthEnabled && oidcEnabledSetting && Boolean(oidcDiscoveryUrl) && oidcEnvConfigured;

  const googleEnabled =
    betterAuthEnabled &&
    resolveBooleanSetting(
      process.env.BETTER_AUTH_GOOGLE_ENABLED,
      providerSettings.google?.enabled,
      true,
    ) &&
    googleEnvConfigured;
  const githubEnabled =
    betterAuthEnabled &&
    resolveBooleanSetting(
      process.env.BETTER_AUTH_GITHUB_ENABLED,
      providerSettings.github?.enabled,
      true,
    ) &&
    githubEnvConfigured;

  const anyProviderEnabled = googleEnabled || githubEnabled || oidcEnabled;

  const disableAutoCreate = resolveBooleanSetting(
    process.env.BETTER_AUTH_DISABLE_AUTO_CREATE,
    betterAuthSettings.disableAutoCreate,
    false,
  );

  // Counts only a provider that is enabled now and was mounted at startup: one
  // enabled in Settings since then shows a sign-in button with no route behind it
  const ssoSignInAvailable =
    (googleEnabled && mountedSsoProviders.has('google')) ||
    (githubEnabled && mountedSsoProviders.has('github')) ||
    (oidcEnabled && mountedSsoProviders.has('oidc'));

  // The env var wins in both directions, so it is also the recovery switch when
  // the identity provider is unavailable
  const passwordLoginLockRequested = resolveBooleanSetting(
    process.env.BETTER_AUTH_DISABLE_PASSWORD_LOGIN,
    betterAuthSettings.disablePasswordLogin,
    false,
  );
  const disablePasswordLogin = ssoSignInAvailable && passwordLoginLockRequested;

  // Invalid entries stay in the list as written so a misconfigured value keeps
  // the restriction on instead of silently allowing every domain; an entry with
  // `@`, whitespace or upper case never equals an email's lowercase domain part.
  const parsedEmailDomains = parseEmailDomainList(
    resolveStringArraySetting(
      process.env.BETTER_AUTH_ALLOWED_EMAIL_DOMAINS,
      betterAuthSettings.allowedEmailDomains,
      [],
    ),
  );
  const allowedEmailDomains = [
    ...parsedEmailDomains.domains,
    ...parsedEmailDomains.invalid,
  ];

  return {
    enabled: anyProviderEnabled,
    basePath,
    trustedOrigins,
    disableAutoCreate,
    disablePasswordLogin,
    passwordLoginLockRequested,
    allowedEmailDomains,
    providers: {
      google: {
        enabled: googleEnabled,
      },
      github: {
        enabled: githubEnabled,
      },
      oidc: {
        enabled: oidcEnabled,
        providerId: oidcProviderId,
        discoveryUrl: oidcDiscoveryUrl,
        scopes: oidcScopes,
        pkce: oidcPkce,
        prompt: oidcPrompt,
        emailClaim,
        trustEmail: oidcTrustEmail,
      },
    },
  };
};

export const getBetterAuthRuntimeConfig = async (
  systemConfigOverride?: SystemConfig | null,
): Promise<BetterAuthRuntimeConfig> => {
  if (systemConfigOverride !== undefined) {
    return resolveBetterAuthRuntimeConfig(systemConfigOverride);
  }

  const systemConfig = await getSystemConfigDao().get();
  return resolveBetterAuthRuntimeConfig(systemConfig);
};

/**
 * True when a request path under the `/api` mount should bypass the shared
 * authentication gate and its rate limiter. This is the single source of truth
 * for the exemption applied in `src/middlewares/index.ts` and mirrored by the
 * `apiAuthGateRateLimiter` skip in `src/utils/rateLimit.ts`: public auth routes
 * (login, register, passkey sign-in) and better-auth endpoints carry their own
 * limiters or handler, so they must not consume the shared authenticated-route
 * budget.
 *
 * `reqPath` is the path relative to the `/api` mount (Express strips the mount
 * prefix), e.g. `/auth/login` for a request to `/api/auth/login`.
 */
export const isApiAuthExemptPath = (
  reqPath: string,
  betterAuthConfig: Pick<BetterAuthRuntimeConfig, 'basePath'>,
): boolean => {
  const betterAuthApiPath = betterAuthConfig.basePath.startsWith('/api')
    ? betterAuthConfig.basePath.replace(/^\/api/, '') || '/'
    : null;
  return (
    reqPath === '/auth/login' ||
    reqPath === '/auth/totp/login' ||
    reqPath === '/auth/register' ||
    reqPath === '/auth/passkey/options' ||
    reqPath === '/auth/passkey/login' ||
    (betterAuthApiPath !== null && reqPath.startsWith(betterAuthApiPath)) ||
    reqPath.startsWith('/better-auth')
  );
};

export const betterAuthRuntimeConfig = (() => {
  const cachedSystemConfig = getCachedSystemConfig();
  if (cachedSystemConfig) {
    return resolveBetterAuthRuntimeConfig(cachedSystemConfig);
  }

  if (!isDatabaseModeEnabled()) {
    const settings = loadSettings();
    return resolveBetterAuthRuntimeConfig(settings.systemConfig ?? null);
  }

  return resolveBetterAuthRuntimeConfig(null);
})();
