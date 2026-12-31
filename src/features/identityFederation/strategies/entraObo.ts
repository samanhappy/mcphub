import { randomUUID } from 'node:crypto';
import { jwtVerify, type JWTPayload } from 'jose';
import type { RequestPrincipal } from '../../../services/authorizationService.js';
import {
  registerRequestScopedRuntimeStrategy,
  type RequestScopedCredential,
} from '../../../services/requestScopedRuntime.js';
import type { ServerConfig } from '../../../types/index.js';
import type { EeFederationOrchestrator } from '../orchestrator.js';
import { FederationPolicyError, type FederationAuditContext } from '../types.js';
import {
  encodeClientSecretBasicHeader,
  hasExactScopeSet,
  hasOnlyAudience,
  includesAllScopes,
} from '../validation.js';

export const ENTRA_OBO_STRATEGY_ID = 'ee-entra-obo';
const ENTRA_OBO_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const ENTRA_REQUESTED_TOKEN_USE = 'on_behalf_of';

export interface EntraOboFederationGrant {
  providerId: string;
  subjectToken: string;
  oid: string;
  tid: string;
  subject: string;
  caller: string;
  scp: string;
  expiresAt: number;
  correlationId: string;
}

/**
 * Normalizes fully-qualified Entra OBO scope URIs (e.g. `api://downstream/Tools.Read`)
 * into the short delegated scope names emitted in the downstream JWT `scp` claim
 * (`Tools.Read`). Returns `null` when `.default` is used (exact match not applicable).
 */
export const extractExpectedEntraScp = (requestedScopes: readonly string[]): string[] | null => {
  const shortNames: string[] = [];
  for (const scope of requestedScopes) {
    const slashIdx = scope.lastIndexOf('/');
    const shortName = slashIdx >= 0 ? scope.slice(slashIdx + 1) : scope;
    if (shortName === '.default') {
      return null;
    }
    if (shortName.length > 0 && !shortNames.includes(shortName)) {
      shortNames.push(shortName);
    }
  }
  return shortNames;
};

/**
 * Maps Entra ID AADSTS error responses to non-sensitive structured audit reason codes.
 * Raw Entra error descriptions and correlation dumps are never forwarded to callers.
 */
export const classifyEntraOboError = (body: unknown): string => {
  if (!body || typeof body !== 'object') {
    return 'exchange_http_error';
  }
  const record = body as { error_codes?: unknown; error_description?: unknown };
  const codes = Array.isArray(record.error_codes)
    ? record.error_codes.filter((c): c is number => typeof c === 'number')
    : [];
  const desc = typeof record.error_description === 'string' ? record.error_description : '';

  if (codes.includes(65001) || desc.includes('AADSTS65001')) {
    return 'entra_consent_required';
  }
  if (
    codes.includes(50076) ||
    codes.includes(50079) ||
    desc.includes('AADSTS50076') ||
    desc.includes('AADSTS50079')
  ) {
    return 'entra_claims_challenge_required';
  }
  if (
    codes.includes(50013) ||
    codes.includes(500133) ||
    desc.includes('AADSTS50013')
  ) {
    return 'entra_invalid_assertion';
  }
  if (codes.includes(7000215) || desc.includes('AADSTS7000215')) {
    return 'entra_invalid_client_secret';
  }
  return 'exchange_http_error';
};

/**
 * Registers the Microsoft Entra ID v2.0 On-Behalf-Of (OBO) strategy against
 * the upstream multi-strategy RequestScopedRuntime SPI.
 */
export function registerEntraOboStrategy(orchestrator: EeFederationOrchestrator): () => void {
  const unregister = registerRequestScopedRuntimeStrategy({
    id: ENTRA_OBO_STRATEGY_ID,
    supportedOperations: ['tools-list', 'tool'],
    suppressUpstreamToolErrors: true,
    isTarget: (config) => orchestrator.isTargetForProtocol(config, 'entra_obo'),
    grantFromToken: (payload, token) => grantFromEntraToken(orchestrator, payload, token),
    authorize: (_serverName, definition, principal, grant, signal) =>
      authorizeEntraTarget(orchestrator, definition, principal, grant, signal),
  });
  orchestrator.trackUnregister(unregister);
  return unregister;
}

function grantFromEntraToken(
  orchestrator: EeFederationOrchestrator,
  payload: JWTPayload,
  subjectToken: string,
): EntraOboFederationGrant | undefined {
  const providers = orchestrator.getEnabledProvidersByProtocol('entra_obo');
  if (providers.length === 0) {
    return undefined;
  }

  const nowMs = Date.now();
  // Entra ID v2.0 delegated user access token invariants:
  // - ver === '2.0'
  // - oid + tid present (immutable cross-app user + tenant identity)
  // - scp present (rejects app-only tokens that carry only `roles`)
  // - azp identifies the calling application
  if (
    payload.ver !== '2.0' ||
    typeof payload.iss !== 'string' ||
    typeof payload.tid !== 'string' ||
    typeof payload.oid !== 'string' ||
    payload.oid.trim().length === 0 ||
    typeof payload.sub !== 'string' ||
    typeof payload.azp !== 'string' ||
    typeof payload.scp !== 'string' ||
    typeof payload.exp !== 'number' ||
    payload.exp * 1000 <= nowMs ||
    (payload.nbf !== undefined && payload.nbf * 1000 > nowMs) ||
    payload.cnf !== undefined
  ) {
    return undefined;
  }

  const matches = providers.filter(
    (provider) =>
      payload.iss === provider.issuer &&
      payload.tid === provider.tenantId &&
      hasOnlyAudience(payload.aud, provider.hubAudience) &&
      provider.allowedCallers.includes(payload.azp as string) &&
      includesAllScopes(payload.scp as string, provider.inboundScopes),
  );

  // Ambiguous provider match fails closed.
  if (matches.length !== 1) {
    return undefined;
  }

  return {
    providerId: matches[0].id,
    subjectToken,
    oid: payload.oid,
    tid: payload.tid,
    subject: payload.sub,
    caller: payload.azp,
    scp: payload.scp,
    expiresAt: payload.exp * 1000,
    correlationId: randomUUID(),
  };
}

async function authorizeEntraTarget(
  orchestrator: EeFederationOrchestrator,
  definition: ServerConfig,
  principal: RequestPrincipal,
  rawGrant: unknown,
  requestSignal: AbortSignal,
): Promise<RequestScopedCredential> {
  const grant = rawGrant as Partial<EntraOboFederationGrant> | undefined;
  const audit: FederationAuditContext = {
    username: principal.username,
    caller: typeof grant?.caller === 'string' ? grant.caller : 'unknown',
    serverId: definition.id ?? 'unknown',
    providerId: typeof grant?.providerId === 'string' ? grant.providerId : 'unknown',
    protocol: 'entra_obo',
    correlationId: typeof grant?.correlationId === 'string' ? grant.correlationId : randomUUID(),
  };

  let reason = 'exchange_failed';
  try {
    if (
      !grant ||
      typeof grant.subjectToken !== 'string' ||
      typeof grant.oid !== 'string' ||
      typeof grant.tid !== 'string' ||
      typeof grant.scp !== 'string' ||
      typeof grant.expiresAt !== 'number' ||
      typeof grant.providerId !== 'string'
    ) {
      reason = 'invalid_grant';
      throw new FederationPolicyError(reason);
    }

    const { provider, target, clientSecret, jwks } = orchestrator.resolveTargetContext(
      definition,
      'entra_obo',
    );
    audit.providerId = provider.id;

    if (grant.providerId !== provider.id || grant.tid !== provider.tenantId) {
      reason = 'provider_or_tenant_mismatch';
      throw new FederationPolicyError(reason);
    }

    const exchangeSignal = orchestrator.createExchangeSignal(requestSignal, grant.expiresAt);

    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
    };
    const body = new URLSearchParams({
      grant_type: ENTRA_OBO_GRANT_TYPE,
      requested_token_use: ENTRA_REQUESTED_TOKEN_USE,
      assertion: grant.subjectToken,
      scope: target.targetScopes.join(' '),
    });

    if (provider.clientAuthMethod === 'client_secret_basic') {
      headers.authorization = encodeClientSecretBasicHeader(provider.clientId, clientSecret);
    } else {
      body.set('client_id', provider.clientId);
      body.set('client_secret', clientSecret);
    }

    const response = await fetch(provider.tokenEndpoint, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: exchangeSignal,
    });

    if (!response.ok) {
      let errorBody: unknown;
      try {
        errorBody = await response.json();
      } catch {
        errorBody = undefined;
      }
      reason = classifyEntraOboError(errorBody);
      throw new FederationPolicyError(reason);
    }

    const token = (await response.json()) as {
      access_token?: unknown;
      token_type?: unknown;
    };

    if (
      typeof token.access_token !== 'string' ||
      typeof token.token_type !== 'string' ||
      token.token_type.toLowerCase() !== 'bearer'
    ) {
      reason = 'unexpected_token_response';
      throw new FederationPolicyError(reason);
    }

    reason = 'jwt_verify_failed';
    const { payload } = await jwtVerify(token.access_token, jwks, {
      issuer: provider.issuer,
      audience: target.targetAudience,
      algorithms: provider.allowedAlgorithms,
      requiredClaims: ['exp', 'sub'],
    });

    const expectedShortScp = extractExpectedEntraScp(target.targetScopes);
    const scpValid =
      typeof payload.scp === 'string' &&
      (expectedShortScp === null
        ? payload.scp.trim().length > 0
        : target.requireExactDownstreamScopes
          ? hasExactScopeSet(payload.scp, expectedShortScp)
          : includesAllScopes(payload.scp, expectedShortScp));

    // Entra ID `sub` is pairwise per application; cross-hop user continuity MUST
    // verify `oid` + `tid` rather than `sub`.
    if (
      payload.ver !== '2.0' ||
      payload.oid !== grant.oid ||
      payload.tid !== grant.tid ||
      !hasOnlyAudience(payload.aud, target.targetAudience) ||
      typeof payload.exp !== 'number' ||
      payload.azp !== provider.clientId ||
      !scpValid ||
      payload.cnf !== undefined ||
      !orchestrator.isEnabled()
    ) {
      reason = 'invalid_downstream_grant';
      throw new FederationPolicyError(reason);
    }

    exchangeSignal.throwIfAborted();
    // Entra OBO may issue a token whose lifetime exceeds the inbound assertion;
    // clamp the gateway deadline strictly to min(inbound.exp, downstream.exp).
    const { expiresAt, signal } = orchestrator.clampCredentialDeadline(
      requestSignal,
      grant.expiresAt,
      payload.exp,
    );

    orchestrator.logAuditSuccess(audit);
    return {
      value: token.access_token,
      expiresAt,
      signal,
    };
  } catch (error) {
    if (error instanceof FederationPolicyError) {
      reason = error.reason;
    }
    orchestrator.logAuditDenied(audit, reason);
    // Intentionally omit raw caught error cause so upstream/token diagnostics cannot propagate.
    // eslint-disable-next-line preserve-caught-error
    throw new Error('Federated token exchange denied');
  }
}
