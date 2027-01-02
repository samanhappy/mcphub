import { randomUUID } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { RequestPrincipal } from '../../services/authorizationService.js';
import {
  registerRequestScopedRuntimeStrategy,
  type RequestScopedCredential,
} from '../../services/requestScopedRuntime.js';
import type { ServerConfig } from '../../types/index.js';
import logger from '../../utils/logger.js';

const accessTokenType = 'urn:ietf:params:oauth:token-type:access_token';
const strategyId = 'ee-casdoor-poc';

interface TargetPolicy {
  url: string;
  audience: string;
  scope: string;
}

interface CasdoorPoc {
  issuer: string;
  audience: string;
  jwksUrl: URL;
  tokenUrl: URL;
  clientSecret: string;
  caller: string;
  inboundScope: string;
  serverId: string;
  target: TargetPolicy;
  enabled: () => boolean;
}

export interface FederationGrant {
  subjectToken: string;
  subject: string;
  caller: string;
  scope: string;
  expiresAt: number;
  correlationId: string;
}

let pilot:
  | (CasdoorPoc & { keys: ReturnType<typeof createRemoteJWKSet>; signal: AbortSignal })
  | undefined;

// Only the disposable integration harness registers this pilot.
export function registerCasdoorPoc(settings: CasdoorPoc): () => void {
  if (pilot) throw new Error('Casdoor PoC is already registered');
  const lifetime = new AbortController();
  const registered = {
    ...settings,
    target: { ...settings.target },
    keys: createRemoteJWKSet(settings.jwksUrl),
    signal: lifetime.signal,
  };
  pilot = registered;
  const unregisterStrategy = registerRequestScopedRuntimeStrategy({
    id: strategyId,
    supportedOperations: ['tools-list', 'tool'],
    suppressUpstreamToolErrors: true,
    isTarget: (config) => config.id === registered.serverId,
    grantFromToken: (payload, token) => getFederationGrant(payload, token),
    authorize: (_serverName, definition, principal, grant, signal) =>
      authorizeFederated(definition, principal, grant, signal),
  });
  return () => {
    unregisterStrategy();
    if (pilot === registered) pilot = undefined;
    lifetime.abort();
  };
}

const parseScopes = (scope: string): Set<string> =>
  new Set(scope.split(' ').filter((item) => item.length > 0));

const includesScopes = (scope: string, required: string): boolean => {
  const granted = parseScopes(scope);
  for (const item of parseScopes(required)) {
    if (!granted.has(item)) return false;
  }
  return true;
};

const hasExactScopes = (scope: unknown, expected: string): boolean => {
  if (typeof scope !== 'string') return false;
  const actual = parseScopes(scope);
  const required = parseScopes(expected);
  if (actual.size !== required.size) return false;
  for (const item of required) {
    if (!actual.has(item)) return false;
  }
  return true;
};

const hasOnlyAudience = (audience: JWTPayload['aud'], expected: string): boolean =>
  audience === expected ||
  (Array.isArray(audience) && audience.length === 1 && audience[0] === expected);

function getFederationGrant(
  payload: JWTPayload,
  subjectToken: string,
): FederationGrant | undefined {
  if (
    !pilot?.enabled() ||
    payload.iss !== pilot.issuer ||
    payload.tokenType !== 'access-token' ||
    payload.azp !== pilot.caller ||
    typeof payload.sub !== 'string' ||
    typeof payload.exp !== 'number' ||
    payload.exp * 1000 <= Date.now() ||
    (payload.nbf !== undefined && payload.nbf * 1000 > Date.now()) ||
    typeof payload.scope !== 'string' ||
    !includesScopes(payload.scope, pilot.inboundScope) ||
    !hasOnlyAudience(payload.aud, pilot.audience) ||
    payload.cnf !== undefined
  )
    return undefined;

  return {
    subjectToken,
    subject: payload.sub,
    caller: pilot.caller,
    scope: payload.scope,
    expiresAt: payload.exp * 1000,
    correlationId: randomUUID(),
  };
}

async function authorizeFederated(
  definition: ServerConfig,
  principal: RequestPrincipal,
  grant: unknown,
  signal: AbortSignal,
): Promise<RequestScopedCredential> {
  // PrincipalRuntimeService passes the expanded Streamable HTTP definition and
  // enforces pre-/post-connect configuration stability.
  if (
    definition.type !== 'streamable-http' ||
    !definition.id ||
    !definition.url ||
    typeof (grant as FederationGrant | undefined)?.subjectToken !== 'string'
  ) {
    throw new Error('Federated token exchange denied');
  }
  return exchangeForTarget(
    definition.id,
    definition.url,
    principal.username,
    grant as FederationGrant,
    signal,
  );
}

async function exchangeForTarget(
  id: string,
  url: string,
  username: string,
  grant: FederationGrant,
  requestSignal: AbortSignal,
): Promise<RequestScopedCredential> {
  const config = pilot;
  const audit = {
    username,
    caller: grant.caller,
    serverId: id,
    correlationId: grant.correlationId,
  };
  let reason = 'exchange_failed';
  try {
    if (
      !config?.enabled() ||
      id !== config.serverId ||
      url !== config.target.url ||
      grant.expiresAt <= Date.now() ||
      !includesScopes(grant.scope, config.target.scope)
    ) {
      reason = 'target_policy_denied';
      throw new Error('Target policy denied');
    }

    const signal = AbortSignal.any([requestSignal, config.signal]);
    const exchangeSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(Math.max(0, Math.min(5_000, grant.expiresAt - Date.now()))),
    ]);
    const response = await fetch(config.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        client_id: config.audience,
        client_secret: config.clientSecret,
        subject_token: grant.subjectToken,
        subject_token_type: accessTokenType,
        audience: config.target.audience,
        scope: config.target.scope,
      }),
      redirect: 'error',
      signal: exchangeSignal,
    });
    if (!response.ok) {
      reason = 'exchange_http_error';
      throw new Error('Exchange rejected');
    }
    const token: {
      access_token?: unknown;
      token_type?: unknown;
      issued_token_type?: unknown;
    } = await response.json();
    // Casdoor v4.32.0 omits issued_token_type. Verify the signed token-use below.
    if (
      typeof token.access_token !== 'string' ||
      typeof token.token_type !== 'string' ||
      token.token_type.toLowerCase() !== 'bearer' ||
      (token.issued_token_type !== undefined && token.issued_token_type !== accessTokenType)
    ) {
      reason = 'unexpected_token_response';
      throw new Error('Unexpected token response');
    }

    reason = 'jwt_verify_failed';
    const { payload } = await jwtVerify(token.access_token, config.keys, {
      issuer: config.issuer,
      audience: config.target.audience,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'sub'],
    });
    if (
      payload.sub !== grant.subject ||
      !hasOnlyAudience(payload.aud, config.target.audience) ||
      typeof payload.exp !== 'number' ||
      payload.tokenType !== 'access-token' ||
      payload.azp !== config.audience ||
      !hasExactScopes(payload.scope, config.target.scope) ||
      payload.cnf !== undefined ||
      !config.enabled()
    ) {
      reason = 'invalid_downstream_grant';
      throw new Error('Invalid downstream grant');
    }

    exchangeSignal.throwIfAborted();
    const expiresAt = Math.min(grant.expiresAt, payload.exp * 1000);
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      reason = 'grant_expired';
      throw new Error('Federated grant expired');
    }
    logger.info('Federated token exchange succeeded', audit);
    return {
      value: token.access_token,
      expiresAt,
      signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 2_147_483_647))]),
    };
  } catch {
    logger.warn('Federated token exchange denied', { ...audit, reason });
    throw new Error('Federated token exchange denied');
  }
}
