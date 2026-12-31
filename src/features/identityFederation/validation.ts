import type { JWTPayload } from 'jose';
import { assertValidSecretRef } from './secretResolver.js';
import {
  ASYMMETRIC_JWT_ALGORITHMS,
  CLIENT_AUTH_METHODS,
  DEFAULT_JWT_ALGORITHMS,
  FEDERATION_PROTOCOLS,
  FederationValidationError,
  type FederationProviderInput,
  type FederationProviderPolicy,
  type FederationTargetInput,
} from './types.js';

export interface ValidationOptions {
  /** Allow `http://localhost` / `http://127.0.0.1` / `http://[::1]` for disposable local tests. */
  allowLoopbackHttp?: boolean;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const isAllowedEndpointUrl = (value: string, allowLoopbackHttp: boolean): boolean => {
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) {
      return false;
    }
    if (parsed.protocol === 'https:') {
      return true;
    }
    return allowLoopbackHttp && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
};

const normalizeNonEmptyString = (value: unknown, fieldName: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new FederationValidationError(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
};

const normalizeStringList = (value: unknown, fieldName: string): string[] => {
  if (!Array.isArray(value)) {
    throw new FederationValidationError(`${fieldName} must be an array of non-empty strings`);
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new FederationValidationError(`${fieldName} must contain only non-empty strings`);
    }
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  if (normalized.length === 0) {
    throw new FederationValidationError(`${fieldName} must contain at least one entry`);
  }
  return normalized;
};

export const parseScopeString = (scope: string): Set<string> =>
  new Set(
    scope
      .split(/\s+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );

export const includesAllScopes = (granted: string | readonly string[], required: readonly string[]): boolean => {
  const grantedSet = typeof granted === 'string' ? parseScopeString(granted) : new Set(granted);
  for (const item of required) {
    if (!grantedSet.has(item)) {
      return false;
    }
  }
  return true;
};

export const hasExactScopeSet = (granted: unknown, expected: readonly string[]): boolean => {
  if (typeof granted !== 'string') {
    return false;
  }
  const actualSet = parseScopeString(granted);
  const expectedSet = new Set(expected);
  if (actualSet.size !== expectedSet.size) {
    return false;
  }
  for (const item of expectedSet) {
    if (!actualSet.has(item)) {
      return false;
    }
  }
  return true;
};

export const hasOnlyAudience = (audience: JWTPayload['aud'], expected: string): boolean =>
  audience === expected ||
  (Array.isArray(audience) && audience.length === 1 && audience[0] === expected);

/**
 * Encodes `client_id` and `client_secret` for HTTP Basic auth per RFC 6749 §2.3.1
 * (`application/x-www-form-urlencoded` before joining with `:` and base64-encoding).
 */
export const encodeClientSecretBasicHeader = (clientId: string, clientSecret: string): string => {
  const encodeForm = (value: string): string => encodeURIComponent(value).replace(/%20/g, '+');
  const credentials = `${encodeForm(clientId)}:${encodeForm(clientSecret)}`;
  return `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
};

export const validateProviderInput = (
  input: FederationProviderInput,
  options: ValidationOptions = {},
): FederationProviderInput => {
  const allowLoopback = options.allowLoopbackHttp === true;
  const name = normalizeNonEmptyString(input.name, 'name');
  if (!FEDERATION_PROTOCOLS.includes(input.protocol)) {
    throw new FederationValidationError(
      `protocol must be one of: ${FEDERATION_PROTOCOLS.join(', ')}`,
    );
  }
  if (!CLIENT_AUTH_METHODS.includes(input.clientAuthMethod)) {
    throw new FederationValidationError(
      `clientAuthMethod must be one of: ${CLIENT_AUTH_METHODS.join(', ')}`,
    );
  }
  const issuer = normalizeNonEmptyString(input.issuer, 'issuer');
  const jwksUri = normalizeNonEmptyString(input.jwksUri, 'jwksUri');
  const tokenEndpoint = normalizeNonEmptyString(input.tokenEndpoint, 'tokenEndpoint');

  if (!isAllowedEndpointUrl(issuer, allowLoopback)) {
    throw new FederationValidationError('issuer must be a valid HTTPS URL');
  }
  if (!isAllowedEndpointUrl(jwksUri, allowLoopback)) {
    throw new FederationValidationError('jwksUri must be a valid HTTPS URL');
  }
  if (!isAllowedEndpointUrl(tokenEndpoint, allowLoopback)) {
    throw new FederationValidationError('tokenEndpoint must be a valid HTTPS URL');
  }

  let tenantId: string | undefined;
  if (input.protocol === 'entra_obo') {
    tenantId = normalizeNonEmptyString(input.tenantId, 'tenantId');
  } else if (input.tenantId !== undefined && input.tenantId.trim().length > 0) {
    tenantId = input.tenantId.trim();
  }

  const clientId = normalizeNonEmptyString(input.clientId, 'clientId');
  const clientSecretRef = assertValidSecretRef(
    normalizeNonEmptyString(input.clientSecretRef, 'clientSecretRef'),
  );
  const hubAudience = normalizeNonEmptyString(input.hubAudience, 'hubAudience');
  const allowedCallers = normalizeStringList(input.allowedCallers, 'allowedCallers');
  const inboundScopes = normalizeStringList(input.inboundScopes, 'inboundScopes');

  const rawAlgorithms =
    input.allowedAlgorithms && input.allowedAlgorithms.length > 0
      ? input.allowedAlgorithms
      : [...DEFAULT_JWT_ALGORITHMS];
  const allowedAlgorithms = normalizeStringList(rawAlgorithms, 'allowedAlgorithms');
  for (const alg of allowedAlgorithms) {
    if (!ASYMMETRIC_JWT_ALGORITHMS.has(alg)) {
      throw new FederationValidationError(
        `Unsupported or unsafe JWS algorithm "${alg}"; only asymmetric algorithms are permitted`,
      );
    }
  }

  return {
    ...(input.id ? { id: normalizeNonEmptyString(input.id, 'id') } : {}),
    name,
    protocol: input.protocol,
    enabled: Boolean(input.enabled),
    issuer,
    jwksUri,
    tokenEndpoint,
    ...(tenantId ? { tenantId } : {}),
    clientId,
    clientAuthMethod: input.clientAuthMethod,
    clientSecretRef,
    hubAudience,
    allowedCallers,
    inboundScopes,
    allowedAlgorithms,
  };
};

export const validateTargetInput = (
  input: FederationTargetInput,
  provider?: FederationProviderPolicy,
  options: ValidationOptions = {},
): FederationTargetInput => {
  const allowLoopback = options.allowLoopbackHttp === true;
  const serverId = normalizeNonEmptyString(input.serverId, 'serverId');
  const providerId = normalizeNonEmptyString(input.providerId, 'providerId');
  const expectedUrl = normalizeNonEmptyString(input.expectedUrl, 'expectedUrl');
  const targetAudience = normalizeNonEmptyString(input.targetAudience, 'targetAudience');
  const targetScopes = normalizeStringList(input.targetScopes, 'targetScopes');

  if (!isAllowedEndpointUrl(expectedUrl, allowLoopback)) {
    throw new FederationValidationError('expectedUrl must be a valid HTTPS URL');
  }

  // Prevent configuring upscoping on RFC 8693 providers (Keycloak allows upscoping by default if not guarded).
  if (
    provider &&
    (provider.protocol === 'keycloak_rfc8693' || provider.protocol === 'casdoor_rfc8693') &&
    !includesAllScopes(provider.inboundScopes, targetScopes)
  ) {
    throw new FederationValidationError(
      `For ${provider.protocol} targets, every targetScope must be included in provider.inboundScopes to prevent implicit upscoping`,
    );
  }

  return {
    serverId,
    providerId,
    enabled: Boolean(input.enabled),
    expectedUrl,
    targetAudience,
    targetScopes,
    requireExactDownstreamScopes: input.requireExactDownstreamScopes !== false,
  };
};
