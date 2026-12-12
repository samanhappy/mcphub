import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import OAuth2Server from '@node-oauth/oauth2-server';
import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from 'jose';
import type { JWTPayload, JWTVerifyGetKey } from 'jose';
import { LessThanOrEqual } from 'typeorm';
import { getExternalIdentityDao, getSystemConfigDao } from '../dao/index.js';
import { getAppDataSource } from '../db/connection.js';
import type { OAuthState } from '../db/entities/OAuthState.js';
import { findUserByUsername, findUsersByEmailInsensitive } from '../models/User.js';
import { saveToken } from '../models/OAuth.js';
import type { IUser } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { normalizeResourceUri } from '../utils/resourceUri.js';
import { getUserSessionVersion } from '../utils/userSession.js';
import { isForwardAuthUser } from './forwardAuthService.js';
import {
  ID_JAG_TOKEN_TYPE,
  resolveJwtBearerConfig,
  type JwtBearerIssuerRuntimeConfig,
  type JwtBearerRuntimeConfig,
} from './jwtBearerConfig.js';

// RFC 7523 allows "reasonable" clock skew; ID-JAG assertions live for seconds.
const CLOCK_TOLERANCE_SECONDS = 60;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 5000;
const DISCOVERY_MAX_BYTES = 256 * 1024;

/** Request property the token endpoint sets to the authorization server issuer. */
export const AUTHORIZATION_SERVER_ISSUER_PROPERTY = 'mcphubAuthorizationServerIssuer';

// RFC 8707 error; the library has no class for it.
const invalidTarget = (message: string): OAuth2Server.OAuthError =>
  new OAuth2Server.OAuthError(message, { code: 400, name: 'invalid_target' });

const hash = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
const shortHash = (value: string): string => hash(value).slice(0, 12);

// ---------------------------------------------------------------------------
// Issuer discovery and keys
// ---------------------------------------------------------------------------

interface IssuerKeys {
  jwks: JWTVerifyGetKey;
  fetchedAt: number;
}

const issuerKeys = new Map<string, IssuerKeys>();

const isLoopbackHttp = (url: URL): boolean =>
  url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

const fetchJson = async (url: string): Promise<unknown> => {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > DISCOVERY_MAX_BYTES) throw new Error('response too large');
  return JSON.parse(text);
};

// The issuer URL comes from operator configuration, not from the request, and
// the issuer must confirm itself in its discovery document before any key is
// fetched. The jwks_uri must use https (http only on loopback, for tests).
const getIssuerKeys = async (issuer: string): Promise<JWTVerifyGetKey> => {
  const cached = issuerKeys.get(issuer);
  if (cached && Date.now() - cached.fetchedAt < DISCOVERY_TTL_MS) return cached.jwks;

  let document: unknown;
  try {
    document = await fetchJson(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`);
  } catch (error) {
    throw new OAuth2Server.InvalidGrantError(
      `Invalid assertion: issuer discovery failed (${(error as Error).message})`,
    );
  }
  const metadata = (document ?? {}) as { issuer?: unknown; jwks_uri?: unknown };
  if (metadata.issuer !== issuer) {
    throw new OAuth2Server.InvalidGrantError('Invalid assertion: issuer metadata does not match');
  }
  let jwksUrl: URL;
  try {
    jwksUrl = new URL(String(metadata.jwks_uri));
  } catch {
    throw new OAuth2Server.InvalidGrantError('Invalid assertion: issuer has no valid jwks_uri');
  }
  if (jwksUrl.protocol !== 'https:' && !isLoopbackHttp(jwksUrl)) {
    throw new OAuth2Server.InvalidGrantError('Invalid assertion: issuer jwks_uri must use https');
  }
  // createRemoteJWKSet caches keys and refetches on an unknown `kid`, which
  // handles key rotation at the issuer.
  const jwks = createRemoteJWKSet(jwksUrl, { timeoutDuration: DISCOVERY_TIMEOUT_MS });
  issuerKeys.set(issuer, { jwks, fetchedAt: Date.now() });
  return jwks;
};

/** Test hook: drop cached issuer keys and spent assertion ids. */
export const resetJwtBearerStateForTests = (): void => {
  issuerKeys.clear();
  spentAssertions.clear();
};

// ---------------------------------------------------------------------------
// Replay protection
// ---------------------------------------------------------------------------

// Assertion ids already spent in this process, kept until the assertion expires.
const spentAssertions = new Map<string, number>();

const markSpentLocally = (key: string, expiresAtMs: number): boolean => {
  const now = Date.now();
  for (const [spent, expiry] of spentAssertions) {
    if (expiry <= now) spentAssertions.delete(spent);
  }
  if (spentAssertions.has(key)) return false;
  spentAssertions.set(key, expiresAtMs);
  return true;
};

// Replicas share spent assertion ids through the OAuth state table, whose
// primary key makes the first insert win, so an assertion is accepted once overall.
const markSpentForReplicas = async (key: string, expiresAtMs: number): Promise<boolean> => {
  const states = getAppDataSource().getRepository<OAuthState>('oauth_state');
  await states.delete({ kind: 'id_jag_jti', expiresAt: LessThanOrEqual(new Date()) });
  try {
    await states.insert({
      tokenHash: key,
      kind: 'id_jag_jti',
      clientId: 'mcphub-jwt-bearer',
      payload: {},
      expiresAt: new Date(expiresAtMs),
    });
    return true;
  } catch {
    return false;
  }
};

const markAssertionSpent = async (issuer: string, jti: string, exp: number): Promise<boolean> => {
  const key = hash(`id-jag:${issuer}\0${jti}`);
  const expiresAtMs = (exp + CLOCK_TOLERANCE_SECONDS) * 1000;
  return isReplicaMode()
    ? markSpentForReplicas(key, expiresAtMs)
    : markSpentLocally(key, expiresAtMs);
};

// ---------------------------------------------------------------------------
// Identity mapping
// ---------------------------------------------------------------------------

const assertEligible = (user: IUser, issuedAt: number): void => {
  if (user.disabled) throw new OAuth2Server.AccessDeniedError('Access denied: user is disabled');
  // The grant never opens management access, so administrators keep using the
  // interactive flow (#1477: no implicit management access).
  if (user.isAdmin) {
    throw new OAuth2Server.AccessDeniedError('Access denied: administrators cannot use this grant');
  }
  if (user.suspendedAt && issuedAt * 1000 <= Date.parse(user.suspendedAt)) {
    throw new OAuth2Server.AccessDeniedError('Access denied: assertion predates user suspension');
  }
};

/**
 * Resolves the local user for a verified assertion. An existing link between
 * the issuer and subject wins. Without one, the issuer's explicit trust rule
 * links the subject to the single existing user with that email (ignoring
 * case), and the link is then pinned: the same email with another subject, or
 * the same subject with another email, is refused. No user is ever created.
 *
 * Resolution only reads. The returned `commit` stores the new link (or records
 * the use of an existing one) and must run only once the exchange is otherwise
 * accepted, so a rejected exchange never pins an account.
 */
export interface ResolvedIdentity {
  user: IUser;
  commit: () => Promise<void>;
}

export const resolveLinkedUser = async (
  issuerConfig: JwtBearerIssuerRuntimeConfig,
  subject: string,
  email: string,
  issuedAt: number,
): Promise<ResolvedIdentity> => {
  const dao = getExternalIdentityDao();
  const subjectHash = hash(subject);
  const now = new Date().toISOString();

  const binding = await dao.findByIssuerSubject(issuerConfig.issuer, subjectHash);
  if (binding) {
    const user = await findUserByUsername(binding.username);
    if (!user)
      throw new OAuth2Server.AccessDeniedError('Access denied: linked user no longer exists');
    if (typeof user.email !== 'string' || user.email.toLowerCase() !== email) {
      throw new OAuth2Server.AccessDeniedError(
        'Access denied: assertion email does not match the linked user',
      );
    }
    assertEligible(user, issuedAt);
    return { user, commit: () => dao.recordUse(binding.id, now) };
  }

  const candidates = await findUsersByEmailInsensitive(email);
  if (candidates.length !== 1) {
    throw new OAuth2Server.AccessDeniedError('Access denied: no unique local user for this email');
  }
  const user = candidates[0];
  assertEligible(user, issuedAt);
  if (issuerConfig.requireSsoUser && (!user.ssoUserId || isForwardAuthUser(user))) {
    throw new OAuth2Server.AccessDeniedError(
      'Access denied: only users created through single sign-on can be linked',
    );
  }
  if (await dao.findByIssuerUsername(issuerConfig.issuer, user.username)) {
    throw new OAuth2Server.AccessDeniedError(
      'Access denied: user is already linked to another subject of this issuer',
    );
  }
  const commit = async (): Promise<void> => {
    const created = await dao.create({
      id: randomUUID(),
      issuer: issuerConfig.issuer,
      subjectHash,
      username: user.username,
      createdAt: now,
      lastUsedAt: now,
    });
    if (!created) {
      // A concurrent first exchange may have linked the same pair; anything else is a conflict.
      const raced = await dao.findByIssuerSubject(issuerConfig.issuer, subjectHash);
      if (raced?.username !== user.username) {
        throw new OAuth2Server.AccessDeniedError('Access denied: identity link conflict');
      }
    } else {
      logger.info(
        `JWT bearer grant linked issuer ${issuerConfig.issuer} subject ${shortHash(subject)} to user ${user.username}`,
      );
    }
  };
  return { user, commit };
};

// ---------------------------------------------------------------------------
// Assertion verification
// ---------------------------------------------------------------------------

// A route below a "/*" prefix must be plain path segments: no query, no
// fragment and no dot segments, so the bound resource string is exactly the
// URL the MCP route will compute for the request.
const ROUTE_SUFFIX =
  /^[A-Za-z0-9_~$@-][A-Za-z0-9._~$@-]*(?:\/[A-Za-z0-9_~$@-][A-Za-z0-9._~$@-]*)*$/;

export const isAllowedResource = (allowed: string, resource: string): boolean => {
  if (!allowed.endsWith('/*')) return allowed === resource;
  const prefix = allowed.slice(0, -1);
  if (!resource.startsWith(prefix)) return false;
  const suffix = resource.slice(prefix.length);
  return ROUTE_SUFFIX.test(suffix) && !suffix.split('/').some((segment) => /^\.+$/.test(segment));
};

export interface VerifiedAssertion {
  issuerConfig: JwtBearerIssuerRuntimeConfig;
  claims: JWTPayload & { email: string; client_id: string; sub: string; jti: string };
  resource: string;
}

const describeJoseError = (error: unknown): string => {
  if (error instanceof joseErrors.JWTExpired) return 'assertion has expired';
  if (error instanceof joseErrors.JWTClaimValidationFailed)
    return `claim "${error.claim}" ${error.reason}`;
  if (error instanceof joseErrors.JWSSignatureVerificationFailed)
    return 'signature verification failed';
  if (error instanceof joseErrors.JWKSNoMatchingKey) return 'no matching signing key';
  if (error instanceof joseErrors.JOSEAlgNotAllowed) return 'signature algorithm not allowed';
  if (error instanceof joseErrors.JWSInvalid || error instanceof joseErrors.JWTInvalid) {
    return 'malformed assertion';
  }
  return 'verification failed';
};

const decodeUnverifiedIssuer = (assertion: string): string | undefined => {
  try {
    const payload = JSON.parse(
      Buffer.from(assertion.split('.')[1] ?? '', 'base64url').toString('utf8'),
    );
    return typeof payload?.iss === 'string' ? payload.iss : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Verifies an identity assertion in the order the ID-JAG profile expects:
 * trusted issuer, keys from the issuer's own discovery document, signature,
 * token type, audience, client binding, lifetime, replay and resource, then
 * the issuer's authentication requirements.
 */
export const verifyIdentityAssertion = async (params: {
  assertion: string;
  clientId: string;
  requestedResource: unknown;
  authorizationServerIssuer: string;
  config: JwtBearerRuntimeConfig;
}): Promise<VerifiedAssertion> => {
  const { assertion, clientId, requestedResource, authorizationServerIssuer, config } = params;

  // The issuer is read before verification only to pick the allowlist entry;
  // nothing is fetched for an issuer that is not configured.
  const unverifiedIssuer = decodeUnverifiedIssuer(assertion);
  const issuerConfig = config.issuers.find((entry) => entry.issuer === unverifiedIssuer);
  if (!issuerConfig)
    throw new OAuth2Server.InvalidGrantError('Invalid assertion: untrusted issuer');

  const jwks = await getIssuerKeys(issuerConfig.issuer);
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(assertion, jwks, {
      issuer: issuerConfig.issuer,
      audience: authorizationServerIssuer,
      algorithms: config.algorithms,
      typ: ID_JAG_TOKEN_TYPE,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'jti'],
    }));
  } catch (error) {
    throw new OAuth2Server.InvalidGrantError(`Invalid assertion: ${describeJoseError(error)}`);
  }

  const claims = payload as VerifiedAssertion['claims'];
  // jose checks only that `sub` and `jti` are present; hashing a non-string
  // value would throw (or collide) further down.
  if (
    typeof claims.sub !== 'string' ||
    !claims.sub ||
    typeof claims.jti !== 'string' ||
    !claims.jti
  ) {
    throw new OAuth2Server.InvalidGrantError('Invalid assertion: sub and jti must be strings');
  }
  if (typeof claims.client_id !== 'string' || claims.client_id !== clientId) {
    throw new OAuth2Server.InvalidGrantError(
      'Invalid assertion: client_id does not match the client',
    );
  }
  if (!issuerConfig.allowedClientIds.includes(clientId)) {
    throw new OAuth2Server.InvalidGrantError(
      'Invalid assertion: client is not allowed for this issuer',
    );
  }
  if (typeof claims.iat === 'number' && claims.iat > Date.now() / 1000 + CLOCK_TOLERANCE_SECONDS) {
    throw new OAuth2Server.InvalidGrantError('Invalid assertion: issued in the future');
  }
  if (!(await markAssertionSpent(issuerConfig.issuer, claims.jti, claims.exp as number))) {
    throw new OAuth2Server.InvalidGrantError('Invalid assertion: assertion was already used');
  }

  // The token must be bound to exactly one MCP resource. Either the request
  // parameter or the claim may name it; when both do, they must agree. The
  // ID-JAG `resource` claim may be a single URI or an array of URIs.
  const rawClaimResources: unknown[] | undefined =
    claims.resource === undefined
      ? undefined
      : Array.isArray(claims.resource)
        ? claims.resource
        : [claims.resource];
  const claimResources = rawClaimResources?.map((value) => normalizeResourceUri(value));
  const paramResource =
    requestedResource === undefined ? undefined : normalizeResourceUri(requestedResource);
  if (
    paramResource === null ||
    (claimResources !== undefined &&
      (claimResources.length === 0 || claimResources.some((value) => value === null)))
  ) {
    throw invalidTarget('Invalid target: resource is not a valid URI');
  }
  let resource: string | undefined;
  if (claimResources && paramResource) {
    if (!claimResources.includes(paramResource)) {
      throw invalidTarget('Invalid target: resource does not match the assertion');
    }
    resource = paramResource;
  } else if (claimResources) {
    if (claimResources.length !== 1) {
      throw invalidTarget('Invalid target: the assertion names several resources');
    }
    resource = claimResources[0] as string;
  } else {
    resource = paramResource;
  }
  const allowedResources =
    config.allowedResources.length > 0
      ? config.allowedResources
      : [`${authorizationServerIssuer.replace(/\/+$/, '')}/mcp`];
  if (!resource || !allowedResources.some((allowed) => isAllowedResource(allowed, resource))) {
    throw invalidTarget('Invalid target: resource is not allowed');
  }

  if (issuerConfig.requiredAmr.length > 0) {
    const amr = Array.isArray(claims.amr) ? claims.amr : [];
    if (!issuerConfig.requiredAmr.some((required) => amr.includes(required))) {
      throw new OAuth2Server.AccessDeniedError(
        'Access denied: required authentication method is missing',
      );
    }
  }
  if (issuerConfig.maxAuthAgeSeconds) {
    const authTime = claims.auth_time;
    if (
      typeof authTime !== 'number' ||
      Date.now() / 1000 - authTime > issuerConfig.maxAuthAgeSeconds
    ) {
      throw new OAuth2Server.AccessDeniedError('Access denied: authentication is too old');
    }
  }

  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  const domain = email.includes('@') ? email.slice(email.lastIndexOf('@') + 1) : '';
  if (!domain || !issuerConfig.emailDomains.includes(domain)) {
    throw new OAuth2Server.AccessDeniedError('Access denied: email domain is not allowed');
  }

  return { issuerConfig, claims: { ...claims, email }, resource };
};

// ---------------------------------------------------------------------------
// Grant type
// ---------------------------------------------------------------------------

/**
 * RFC 7523 JWT bearer grant for identity assertion grants (ID-JAG). Issues a
 * short-lived access token bound to one MCP resource and never a refresh
 * token; the client presents a fresh assertion instead.
 */
let grantTypeClass: typeof OAuth2Server.AbstractGrantType | undefined;

/**
 * Returns the grant class, created on first use so that importing this module
 * never needs the OAuth library at load time.
 */
export const getJwtBearerGrantType = (): typeof OAuth2Server.AbstractGrantType => {
  grantTypeClass ??= class JwtBearerGrantType extends OAuth2Server.AbstractGrantType {
    async handle(
      request: OAuth2Server.Request,
      client: OAuth2Server.Client,
    ): Promise<OAuth2Server.Token> {
      const config = resolveJwtBearerConfig(await getSystemConfigDao().get());
      if (!config.enabled) {
        throw new OAuth2Server.UnsupportedGrantTypeError(
          'Unsupported grant type: `grant_type` is invalid',
        );
      }
      const authorizationServerIssuer = (request as unknown as Record<string, unknown>)[
        AUTHORIZATION_SERVER_ISSUER_PROPERTY
      ];
      if (typeof authorizationServerIssuer !== 'string' || !authorizationServerIssuer) {
        // The audience check needs a fixed public URL; a Host-derived issuer
        // would let a caller choose the audience the assertion is checked against.
        throw new OAuth2Server.ServerError(
          'Server error: the JWT bearer grant requires a configured public URL (install.baseUrl or INSTALL_BASE_URL)',
        );
      }
      const assertion = request.body.assertion;
      if (typeof assertion !== 'string' || !assertion) {
        throw new OAuth2Server.InvalidRequestError('Missing parameter: `assertion`');
      }

      let verified: VerifiedAssertion;
      let identity: ResolvedIdentity;
      try {
        verified = await verifyIdentityAssertion({
          assertion,
          clientId: client.id,
          requestedResource: request.body.resource,
          authorizationServerIssuer,
          config,
        });
        identity = await resolveLinkedUser(
          verified.issuerConfig,
          verified.claims.sub,
          verified.claims.email,
          verified.claims.iat as number,
        );
      } catch (error) {
        logger.warn(
          `JWT bearer grant refused for issuer ${decodeUnverifiedIssuer(assertion) ?? 'unknown'}: ${(error as Error).message}`,
        );
        throw error;
      }

      const { user } = identity;
      const tokenUser = { username: user.username };
      const validated = await this.validateScope(tokenUser, client, this.getScope(request));
      let scope: string[] = Array.isArray(validated)
        ? validated
        : typeof validated === 'string'
          ? validated.split(' ').filter(Boolean)
          : [];
      // The identity provider decides which scopes the client may receive: a
      // `scope` claim caps the token, so a client cannot widen what was granted.
      if (typeof verified.claims.scope === 'string') {
        const granted = verified.claims.scope.split(/\s+/).filter(Boolean);
        scope = scope.filter((value) => granted.includes(value));
        if (scope.length === 0) {
          throw new OAuth2Server.InvalidScopeError(
            'Invalid scope: requested scope exceeds the assertion',
          );
        }
      }
      const scopeString = scope.length > 0 ? scope.join(' ') : undefined;

      // Only an accepted exchange may create or touch the identity link.
      try {
        await identity.commit();
      } catch (error) {
        logger.warn(
          `JWT bearer grant refused for issuer ${verified.issuerConfig.issuer}: ${(error as Error).message}`,
        );
        throw error;
      }

      // No refresh token: saveToken issues one only when a lifetime is passed.
      const saved = await saveToken(
        {
          scope: scopeString,
          clientId: client.id,
          username: user.username,
          sessionVersion: getUserSessionVersion(user),
          resource: verified.resource,
        },
        config.accessTokenLifetime,
      );
      logger.info(
        `JWT bearer grant issued an access token to user ${user.username} via issuer ${verified.issuerConfig.issuer}`,
      );

      return {
        accessToken: saved.accessToken,
        accessTokenExpiresAt: saved.accessTokenExpiresAt,
        scope: saved.scope ? saved.scope.split(' ') : undefined,
        client,
        user: tokenUser,
      };
    }
  };
  return grantTypeClass;
};
