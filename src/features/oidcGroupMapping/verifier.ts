import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export interface VerifyOidcGroupsTokenInput {
  idToken?: string;
  discoveryUrl?: string;
  trustedIssuer: string;
  expectedTenantId?: string | null;
  clientId: string;
  expectedSubject: string;
  groupClaimName: string;
}

export type VerifyOidcGroupsTokenResult =
  | { ok: true; externalGroupIds: string[] }
  | { ok: false; reasonCode: string };

export type JwksResolver = (
  discoveryUrl: string | undefined,
  trustedIssuer: string,
) => Promise<JWTVerifyGetKey>;

interface CachedJwksEntry {
  jwks: JWTVerifyGetKey;
  expiresAt: number;
}

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_FETCH_TIMEOUT_MS = 5000;
const jwksCache = new Map<string, CachedJwksEntry>();

export const clearOidcJwksCache = (): void => {
  jwksCache.clear();
};

const resolveDiscoveryEndpoint = (
  discoveryUrl: string | undefined,
  trustedIssuer: string,
): string => {
  if (discoveryUrl && discoveryUrl.trim()) {
    return discoveryUrl.trim();
  }
  const base = trustedIssuer.replace(/\/+$/, '');
  return `${base}/.well-known/openid-configuration`;
};

export const defaultJwksResolver: JwksResolver = async (discoveryUrl, trustedIssuer) => {
  const endpoint = resolveDiscoveryEndpoint(discoveryUrl, trustedIssuer);
  const now = Date.now();
  const cached = jwksCache.get(endpoint);
  if (cached && cached.expiresAt > now) {
    return cached.jwks;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`OIDC discovery failed with status ${response.status}`);
    }
    const doc = (await response.json()) as { jwks_uri?: unknown };
    if (typeof doc.jwks_uri !== 'string' || !doc.jwks_uri.trim()) {
      throw new Error('OIDC discovery document missing jwks_uri');
    }
    const jwks = createRemoteJWKSet(new URL(doc.jwks_uri));
    jwksCache.set(endpoint, { jwks, expiresAt: now + JWKS_CACHE_TTL_MS });
    return jwks;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Independently verifies the OIDC ID token signature, issuer, audience, expiry,
 * subject binding, optional tenant (`tid`), and authoritative group claims.
 *
 * Fail-closed invariants:
 * - Missing, expired, tampered, wrong-issuer, wrong-audience, or wrong-tenant
 *   tokens are rejected.
 * - Entra ID group overage indicators (`_claim_names[groupClaimName]` or
 *   `hasgroups === true`) are rejected rather than silently preserving or
 *   truncating group memberships.
 * - Missing or malformed group claims are rejected.
 * - An explicit empty array `[]` (without overage markers) is valid and yields
 *   zero external groups.
 */
export const verifyOidcGroupsToken = async (
  input: VerifyOidcGroupsTokenInput,
  jwksResolver: JwksResolver = defaultJwksResolver,
): Promise<VerifyOidcGroupsTokenResult> => {
  if (typeof input.idToken !== 'string' || !input.idToken.trim()) {
    return { ok: false, reasonCode: 'id_token_missing' };
  }

  let keySet: JWTVerifyGetKey;
  try {
    keySet = await jwksResolver(input.discoveryUrl, input.trustedIssuer);
  } catch {
    return { ok: false, reasonCode: 'jwks_unavailable' };
  }

  let payload: Record<string, unknown>;
  try {
    const verified = await jwtVerify(input.idToken, keySet, {
      issuer: input.trustedIssuer,
      audience: input.clientId,
    });
    payload = verified.payload as Record<string, unknown>;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === 'ERR_JWT_EXPIRED') {
      return { ok: false, reasonCode: 'id_token_expired' };
    }
    if (code === 'ERR_JWT_CLAIM_VALIDATION_FAILED') {
      const claim = (error as { claim?: string })?.claim;
      if (claim === 'iss') {
        return { ok: false, reasonCode: 'issuer_mismatch' };
      }
      if (claim === 'aud') {
        return { ok: false, reasonCode: 'audience_mismatch' };
      }
    }
    return { ok: false, reasonCode: 'id_token_invalid' };
  }

  if (typeof payload.sub !== 'string' || payload.sub !== input.expectedSubject) {
    return { ok: false, reasonCode: 'subject_mismatch' };
  }

  if (input.expectedTenantId) {
    if (typeof payload.tid !== 'string' || payload.tid !== input.expectedTenantId) {
      return { ok: false, reasonCode: 'tenant_mismatch' };
    }
  }

  // Detect Microsoft Entra ID group overage indicators before reading the claim.
  const claimNames = payload._claim_names;
  if (
    claimNames &&
    typeof claimNames === 'object' &&
    !Array.isArray(claimNames) &&
    Object.prototype.hasOwnProperty.call(claimNames, input.groupClaimName)
  ) {
    return { ok: false, reasonCode: 'groups_claim_overage' };
  }
  if (payload.hasgroups === true || payload.hasgroups === 'true') {
    return { ok: false, reasonCode: 'groups_claim_overage' };
  }

  if (!Object.prototype.hasOwnProperty.call(payload, input.groupClaimName)) {
    return { ok: false, reasonCode: 'groups_claim_missing' };
  }

  const rawGroups = payload[input.groupClaimName];
  if (
    !Array.isArray(rawGroups) ||
    !rawGroups.every((entry) => typeof entry === 'string' && entry.trim().length > 0)
  ) {
    return { ok: false, reasonCode: 'groups_claim_malformed' };
  }

  return {
    ok: true,
    externalGroupIds: [...new Set(rawGroups.map((entry) => entry.trim()))],
  };
};
