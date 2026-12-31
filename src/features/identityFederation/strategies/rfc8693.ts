import { randomUUID } from 'node:crypto';
import { jwtVerify, type JWTPayload } from 'jose';
import type { RequestPrincipal } from '../../../services/authorizationService.js';
import {
  registerRequestScopedRuntimeStrategy,
  type RequestScopedCredential,
} from '../../../services/requestScopedRuntime.js';
import type { ServerConfig } from '../../../types/index.js';
import type { EeFederationOrchestrator } from '../orchestrator.js';
import {
  FederationPolicyError,
  type FederationAuditContext,
  type FederationProtocol,
  type FederationProviderPolicy,
} from '../types.js';
import {
  encodeClientSecretBasicHeader,
  hasExactScopeSet,
  hasOnlyAudience,
  includesAllScopes,
} from '../validation.js';

export const RFC8693_STRATEGY_ID = 'ee-keycloak-rfc8693';
const RFC8693_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
type Rfc8693Protocol = 'keycloak_rfc8693' | 'casdoor_rfc8693';

export interface Rfc8693FederationGrant {
  providerId: string;
  protocol: Rfc8693Protocol;
  subjectToken: string;
  subject: string;
  caller: string;
  scope: string;
  expiresAt: number;
  correlationId: string;
}

const hasExpectedAccessTokenUse = (payload: JWTPayload, protocol: Rfc8693Protocol): boolean =>
  protocol === 'casdoor_rfc8693'
    ? payload.tokenType === 'access-token'
    : payload.typ === 'Bearer';

const isRfc8693Protocol = (protocol: FederationProtocol): protocol is Rfc8693Protocol =>
  protocol === 'keycloak_rfc8693' || protocol === 'casdoor_rfc8693';

/**
 * Registers the standards-oriented OAuth 2.0 Token Exchange (RFC 8693) strategy
 * for Keycloak 26.2+ and Casdoor v4.32+ against the upstream multi-strategy
 * RequestScopedRuntime SPI.
 */
export function registerKeycloakRfc8693Strategy(
  orchestrator: EeFederationOrchestrator,
): () => void {
  const unregister = registerRequestScopedRuntimeStrategy({
    id: RFC8693_STRATEGY_ID,
    supportedOperations: ['tools-list', 'tool'],
    suppressUpstreamToolErrors: true,
    isTarget: (config) =>
      orchestrator.isTargetForProtocol(config, 'keycloak_rfc8693') ||
      orchestrator.isTargetForProtocol(config, 'casdoor_rfc8693'),
    grantFromToken: (payload, token) => grantFromRfc8693Token(orchestrator, payload, token),
    authorize: (_serverName, definition, principal, grant, signal) =>
      authorizeRfc8693Target(orchestrator, definition, principal, grant, signal),
  });
  orchestrator.trackUnregister(unregister);
  return unregister;
}

function grantFromRfc8693Token(
  orchestrator: EeFederationOrchestrator,
  payload: JWTPayload,
  subjectToken: string,
): Rfc8693FederationGrant | undefined {
  const providers: FederationProviderPolicy[] = [
    ...orchestrator.getEnabledProvidersByProtocol('keycloak_rfc8693'),
    ...orchestrator.getEnabledProvidersByProtocol('casdoor_rfc8693'),
  ];
  if (providers.length === 0) {
    return undefined;
  }

  const nowMs = Date.now();
  if (
    typeof payload.iss !== 'string' ||
    typeof payload.sub !== 'string' ||
    typeof payload.azp !== 'string' ||
    typeof payload.scope !== 'string' ||
    typeof payload.exp !== 'number' ||
    payload.exp * 1000 <= nowMs ||
    (payload.nbf !== undefined && payload.nbf * 1000 > nowMs) ||
    payload.cnf !== undefined
  ) {
    return undefined;
  }

  const matches = providers.filter(
    (provider) =>
      isRfc8693Protocol(provider.protocol) &&
      hasExpectedAccessTokenUse(payload, provider.protocol) &&
      payload.iss === provider.issuer &&
      hasOnlyAudience(payload.aud, provider.hubAudience) &&
      provider.allowedCallers.includes(payload.azp as string) &&
      includesAllScopes(payload.scope as string, provider.inboundScopes),
  );

  // Ambiguous provider match fails closed.
  if (matches.length !== 1) {
    return undefined;
  }

  const matched = matches[0];
  return {
    providerId: matched.id,
    protocol: matched.protocol as Rfc8693Protocol,
    subjectToken,
    subject: payload.sub,
    caller: payload.azp,
    scope: payload.scope,
    expiresAt: payload.exp * 1000,
    correlationId: randomUUID(),
  };
}

async function authorizeRfc8693Target(
  orchestrator: EeFederationOrchestrator,
  definition: ServerConfig,
  principal: RequestPrincipal,
  rawGrant: unknown,
  requestSignal: AbortSignal,
): Promise<RequestScopedCredential> {
  const grant = rawGrant as Partial<Rfc8693FederationGrant> | undefined;
  const protocol: Rfc8693Protocol =
    grant?.protocol === 'casdoor_rfc8693' ? 'casdoor_rfc8693' : 'keycloak_rfc8693';
  const audit: FederationAuditContext = {
    username: principal.username,
    caller: typeof grant?.caller === 'string' ? grant.caller : 'unknown',
    serverId: definition.id ?? 'unknown',
    providerId: typeof grant?.providerId === 'string' ? grant.providerId : 'unknown',
    protocol,
    correlationId: typeof grant?.correlationId === 'string' ? grant.correlationId : randomUUID(),
  };

  let reason = 'exchange_failed';
  try {
    if (
      !grant ||
      (grant.protocol !== 'keycloak_rfc8693' && grant.protocol !== 'casdoor_rfc8693') ||
      typeof grant.subjectToken !== 'string' ||
      typeof grant.subject !== 'string' ||
      typeof grant.scope !== 'string' ||
      typeof grant.expiresAt !== 'number' ||
      typeof grant.providerId !== 'string'
    ) {
      reason = 'invalid_grant';
      throw new FederationPolicyError(reason);
    }

    const { provider, target, clientSecret, jwks } = orchestrator.resolveTargetContext(
      definition,
      grant.protocol,
    );
    audit.providerId = provider.id;

    if (grant.providerId !== provider.id) {
      reason = 'provider_mismatch';
      throw new FederationPolicyError(reason);
    }

    // Critical upscoping guard: Keycloak 26.2+ allows a requesting client to obtain
    // any of its optional client scopes even when absent from the subject_token.
    // Enforce target.targetScopes ⊆ grant.scope locally BEFORE calling Keycloak.
    if (!includesAllScopes(grant.scope, target.targetScopes)) {
      reason = 'insufficient_inbound_scope';
      throw new FederationPolicyError(reason);
    }

    const exchangeSignal = orchestrator.createExchangeSignal(requestSignal, grant.expiresAt);

    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
    };
    const body = new URLSearchParams({
      grant_type: RFC8693_GRANT_TYPE,
      subject_token: grant.subjectToken,
      subject_token_type: ACCESS_TOKEN_TYPE,
      audience: target.targetAudience,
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
      reason = 'exchange_http_error';
      throw new FederationPolicyError(reason);
    }

    const token = (await response.json()) as {
      access_token?: unknown;
      token_type?: unknown;
      issued_token_type?: unknown;
    };

    // RFC 8693 §2.2.1: Keycloak Standard Token Exchange strictly returns issued_token_type;
    // Casdoor v4.32.0 omits it, so we accept omitted issued_token_type only for casdoor_rfc8693
    // and enforce the signed Casdoor `tokenType: "access-token"` claim below.
    const issuedTokenTypeValid =
      grant.protocol === 'casdoor_rfc8693'
        ? token.issued_token_type === undefined || token.issued_token_type === ACCESS_TOKEN_TYPE
        : token.issued_token_type === ACCESS_TOKEN_TYPE;

    if (
      typeof token.access_token !== 'string' ||
      typeof token.token_type !== 'string' ||
      token.token_type.toLowerCase() !== 'bearer' ||
      !issuedTokenTypeValid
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

    const scopeValid = target.requireExactDownstreamScopes
      ? hasExactScopeSet(payload.scope, target.targetScopes)
      : typeof payload.scope === 'string' &&
        includesAllScopes(payload.scope, target.targetScopes) &&
        includesAllScopes(grant.scope, payload.scope.split(/\s+/).filter(Boolean));

    if (
      payload.sub !== grant.subject ||
      !hasOnlyAudience(payload.aud, target.targetAudience) ||
      typeof payload.exp !== 'number' ||
      !hasExpectedAccessTokenUse(payload, grant.protocol) ||
      payload.azp !== provider.clientId ||
      !scopeValid ||
      payload.cnf !== undefined ||
      !orchestrator.isEnabled()
    ) {
      reason = 'invalid_downstream_grant';
      throw new FederationPolicyError(reason);
    }

    exchangeSignal.throwIfAborted();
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
