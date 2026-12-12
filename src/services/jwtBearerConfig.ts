import { expandEnvVars } from '../config/index.js';
import type { JwtBearerConfig, JwtBearerIssuerConfig, SystemConfig } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { normalizeResourceUri } from '../utils/resourceUri.js';
import { resolveBooleanSetting } from '../utils/settingResolvers.js';

export const JWT_BEARER_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
export const ID_JAG_GRANT_PROFILE = 'urn:ietf:params:oauth:grant-profile:id-jag';
export const ID_JAG_TOKEN_TYPE = 'oauth-id-jag+jwt';

const DEFAULT_ALGORITHMS = ['ES256', 'RS256'];
const DEFAULT_ACCESS_TOKEN_LIFETIME = 3600;
// Only asymmetric algorithms make sense with a remote JWKS. HS* and `none` are
// never accepted, whatever the configuration says.
const ASYMMETRIC_ALGORITHMS = new Set([
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
]);

export interface JwtBearerIssuerRuntimeConfig {
  issuer: string;
  allowedClientIds: string[];
  emailDomains: string[];
  requireSsoUser: boolean;
  requiredAmr: string[];
  maxAuthAgeSeconds?: number;
}

export interface JwtBearerRuntimeConfig {
  enabled: boolean;
  issuers: JwtBearerIssuerRuntimeConfig[];
  allowedResources: string[];
  accessTokenLifetime: number;
  algorithms: string[];
}

const DISABLED: JwtBearerRuntimeConfig = {
  enabled: false,
  issuers: [],
  allowedResources: [],
  accessTokenLifetime: DEFAULT_ACCESS_TOKEN_LIFETIME,
  algorithms: DEFAULT_ALGORITHMS,
};

const reportedConfigErrors = new Set<string>();

const reportConfigError = (message: string): void => {
  if (reportedConfigErrors.has(message)) return;
  reportedConfigErrors.add(message);
  logger.error(`JWT bearer grant disabled: ${message}`);
};

/** Test hook: forget once-only configuration error reports. */
export const resetJwtBearerConfigStateForTests = (): void => {
  reportedConfigErrors.clear();
};

// Issuers are compared exactly, so the configured value is kept verbatim apart
// from surrounding whitespace. http is accepted only for loopback (tests).
const isAllowedIssuerUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    if (url.search || url.hash || url.username || url.password) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
};

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim() !== '');

// Entries may reference environment variables (${VAR}), like other list settings.
const expandEntries = (entries: string[], name: string): string[] | { error: string } => {
  const expanded = entries.map((item) => expandEnvVars(item).trim());
  return expanded.some((item) => item === '')
    ? { error: `${name} contains an empty entry` }
    : expanded;
};

/**
 * Reads a list setting strictly: the environment variable wins when it is set,
 * and a malformed value never falls back to the settings file or to a default.
 * Returns the trimmed entries (empty when unset), or an error message.
 */
const resolveStrictListSetting = (
  envName: string,
  settingsName: string,
  settingsValue: unknown,
): string[] | { error: string } => {
  const envValue = process.env[envName] ? expandEnvVars(process.env[envName]).trim() : '';
  if (envValue) {
    if (envValue.startsWith('[')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(envValue);
      } catch {
        return { error: `${envName} is not valid JSON` };
      }
      if (!isStringArray(parsed)) {
        return { error: `${envName} must be a list of non-empty strings` };
      }
      return expandEntries(parsed, envName);
    }
    const delimiter = envValue.includes(',') ? ',' : /\s+/;
    return expandEntries(envValue.split(delimiter), envName);
  }
  if (settingsValue === undefined || settingsValue === null) return [];
  if (!isStringArray(settingsValue)) {
    return { error: `${settingsName} must be a list of non-empty strings` };
  }
  return expandEntries(settingsValue, settingsName);
};

const parseIssuer = (value: unknown, index: number): JwtBearerIssuerRuntimeConfig | string => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return `issuers[${index}] must be an object`;
  }
  const entry = value as Partial<JwtBearerIssuerConfig>;
  const issuer = typeof entry.issuer === 'string' ? entry.issuer.trim() : '';
  if (!issuer || !isAllowedIssuerUrl(issuer)) {
    return `issuers[${index}].issuer must be an https URL without query or fragment`;
  }
  if (!isStringArray(entry.allowedClientIds) || entry.allowedClientIds.length === 0) {
    return `issuers[${index}].allowedClientIds must list at least one client_id`;
  }
  const mapping = entry.userMapping;
  if (!mapping || mapping.by !== 'email') {
    return `issuers[${index}].userMapping.by must be "email"`;
  }
  if (!isStringArray(mapping.emailDomains) || mapping.emailDomains.length === 0) {
    return `issuers[${index}].userMapping.emailDomains must list at least one domain`;
  }
  const emailDomains = mapping.emailDomains.map((domain) => domain.trim().toLowerCase());
  if (emailDomains.some((domain) => domain.includes('@') || !domain.includes('.'))) {
    return `issuers[${index}].userMapping.emailDomains must contain bare domains such as example.com`;
  }
  if (entry.requiredAmr !== undefined && !isStringArray(entry.requiredAmr)) {
    return `issuers[${index}].requiredAmr must be a list of strings`;
  }
  const maxAge = entry.maxAuthAgeSeconds;
  if (maxAge !== undefined && maxAge !== null && !(Number.isInteger(maxAge) && maxAge > 0)) {
    return `issuers[${index}].maxAuthAgeSeconds must be a positive integer`;
  }
  return {
    issuer,
    allowedClientIds: entry.allowedClientIds.map((clientId) => clientId.trim()),
    emailDomains,
    requireSsoUser: mapping.requireSsoUser !== false,
    requiredAmr: (entry.requiredAmr ?? []).map((amr) => amr.trim()),
    ...(maxAge ? { maxAuthAgeSeconds: maxAge } : {}),
  };
};

const parseIssuersSetting = (envValue: string | undefined, settingsValue: unknown): unknown => {
  if (envValue !== undefined && envValue.trim() !== '') {
    try {
      return JSON.parse(envValue);
    } catch {
      return Symbol.for('invalid-json');
    }
  }
  return settingsValue;
};

/**
 * Resolves the JWT bearer grant configuration. Environment variables win over
 * the settings file. The dashboard API never writes this block, so only an
 * operator with access to the deployment can add a trusted issuer. Any invalid
 * value disables the grant (fail closed) and is reported once.
 */
export const resolveJwtBearerConfig = (
  systemConfig?: SystemConfig | null,
): JwtBearerRuntimeConfig => {
  const settings: JwtBearerConfig = systemConfig?.oauthServer?.jwtBearer || {};
  const enabled = resolveBooleanSetting(
    process.env.OAUTH_JWT_BEARER_ENABLED,
    settings.enabled,
    false,
  );
  if (!enabled) return DISABLED;

  const rawIssuers = parseIssuersSetting(process.env.OAUTH_JWT_BEARER_ISSUERS, settings.issuers);
  if (rawIssuers === Symbol.for('invalid-json')) {
    reportConfigError('OAUTH_JWT_BEARER_ISSUERS is not valid JSON');
    return DISABLED;
  }
  if (!Array.isArray(rawIssuers) || rawIssuers.length === 0) {
    reportConfigError('at least one trusted issuer is required');
    return DISABLED;
  }
  const issuers: JwtBearerIssuerRuntimeConfig[] = [];
  for (const [index, value] of rawIssuers.entries()) {
    const parsed = parseIssuer(value, index);
    if (typeof parsed === 'string') {
      reportConfigError(parsed);
      return DISABLED;
    }
    if (issuers.some((existing) => existing.issuer === parsed.issuer)) {
      reportConfigError(`issuer ${parsed.issuer} is listed twice`);
      return DISABLED;
    }
    issuers.push(parsed);
  }

  // Lists are validated before any default applies: a malformed entry must not
  // shrink the list to empty and so enable the hub-wide default resource.
  const allowedResources = resolveStrictListSetting(
    'OAUTH_JWT_BEARER_ALLOWED_RESOURCES',
    'allowedResources',
    settings.allowedResources,
  );
  if (!Array.isArray(allowedResources)) {
    reportConfigError(allowedResources.error);
    return DISABLED;
  }
  // An entry ending in "/*" allows every route below that path (for example
  // all servers and groups under /mcp); everything else is an exact URL.
  if (
    allowedResources.some((resource) => {
      const base = resource.endsWith('/*') ? resource.slice(0, -1) : resource;
      return normalizeResourceUri(base) !== base || base.includes('*') || base.includes('?');
    })
  ) {
    reportConfigError(
      'allowedResources must contain absolute resource URLs or prefixes ending in /*',
    );
    return DISABLED;
  }

  const listedAlgorithms = resolveStrictListSetting(
    'OAUTH_JWT_BEARER_ALGORITHMS',
    'algorithms',
    settings.algorithms,
  );
  if (!Array.isArray(listedAlgorithms)) {
    reportConfigError(listedAlgorithms.error);
    return DISABLED;
  }
  const configuredAlgorithms = listedAlgorithms.length > 0 ? listedAlgorithms : DEFAULT_ALGORITHMS;
  if (
    configuredAlgorithms.length === 0 ||
    configuredAlgorithms.some((alg) => !ASYMMETRIC_ALGORITHMS.has(alg))
  ) {
    reportConfigError(
      `algorithms must list only asymmetric algorithms (${[...ASYMMETRIC_ALGORITHMS].join(', ')})`,
    );
    return DISABLED;
  }

  // An empty variable counts as unset, like the other OAUTH_JWT_BEARER_* values.
  const lifetimeEnv = process.env.OAUTH_JWT_BEARER_ACCESS_TOKEN_LIFETIME?.trim();
  const lifetimeSetting = lifetimeEnv
    ? Number(lifetimeEnv)
    : (settings.accessTokenLifetime ?? DEFAULT_ACCESS_TOKEN_LIFETIME);
  if (!Number.isInteger(lifetimeSetting) || lifetimeSetting <= 0 || lifetimeSetting > 86400) {
    reportConfigError('accessTokenLifetime must be an integer between 1 and 86400 seconds');
    return DISABLED;
  }

  return {
    enabled: true,
    issuers,
    allowedResources,
    accessTokenLifetime: lifetimeSetting,
    algorithms: configuredAlgorithms,
  };
};
