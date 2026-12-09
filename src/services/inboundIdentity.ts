import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import {
  createUser,
  findUserByEmail,
  findUserBySsoUserId,
  findUserByUsername,
} from '../models/User.js';
import type { IUser, SystemConfig } from '../types/index.js';
import type { VerifiedActor } from './authorization/types.js';
import { FORWARD_AUTH_SSO_PREFIX } from './forwardAuthService.js';
import { logger } from '../utils/logger.js';

/**
 * Multi-strategy SPI for pluggable inbound identity providers.
 *
 * Security invariants enforced centrally by core (strategies cannot bypass them):
 * - Identities are stored under `forward-auth:ext:<sha256(JSON.stringify([strategyId, issuer, subject]))>`,
 *   which stays inside the `forward-auth:` prefix (rejected by Better Auth and Passkey resolvers)
 *   while remaining disjoint from JWKS Forward Auth's `forward-auth:<sha256(issuer + "\n" + subject)>`.
 * - Existing accounts are never linked by username or email. New users are always non-admin.
 * - Strategies default to `supportedSurfaces: ['mcp']` so MCP invocation never implies dashboard API access.
 * - Claimed requests never fall back to bearer keys, OAuth tokens, or other auth methods on failure.
 * - Ambiguous matches (more than one matching strategy) and strategy errors fail closed.
 */

export type InboundIdentitySurface = 'mcp' | 'dashboard_api';

const DEFAULT_SUPPORTED_SURFACES: readonly InboundIdentitySurface[] = ['mcp'];
const STRATEGY_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_USERNAME_LENGTH = 255;

export const INBOUND_IDENTITY_SSO_PREFIX = `${FORWARD_AUTH_SSO_PREFIX}ext:`;

export interface InboundIdentityRequest {
  readonly headers: IncomingHttpHeaders;
  readonly systemConfig?: SystemConfig | null;
  readonly surface: InboundIdentitySurface;
  readonly signal?: AbortSignal;
}

export interface VerifiedInboundIdentity {
  /** Trusted issuer or provider identifier. Never normalized. */
  readonly issuer: string;
  /** Stable external subject identifier within `issuer`. Never normalized. */
  readonly subject: string;
  /** Optional username candidate used only when creating a new local user. */
  readonly username?: string;
  /** Optional verified email address used only when creating a new local user. */
  readonly email?: string;
  /** Optional Unix timestamp (seconds) when the inbound credential was issued. */
  readonly issuedAt?: number;
  /** Optional verified calling client/application identity. */
  readonly actor?: VerifiedActor;
  /**
   * Optional opaque credential value or fingerprint used by core to scope
   * stateless MCP client state. Core hashes this value and never logs it.
   */
  readonly credentialFingerprint?: string;
  /**
   * Whether an unbound external identity may auto-create a non-admin local user.
   * Defaults to `true` when omitted.
   */
  readonly autoCreate?: boolean;
}

export type InboundIdentityVerificationResult =
  | { status: 'authenticated'; identity: VerifiedInboundIdentity }
  | { status: 'rejected'; reason: string };

export interface InboundIdentityStrategy {
  /** Unique identifier used to isolate identities and audit strategy ownership. */
  readonly id: string;
  /**
   * Request surfaces governed by this strategy. Defaults to `['mcp']` when omitted.
   */
  readonly supportedSurfaces?: readonly InboundIdentitySurface[];
  /**
   * Synchronously reports whether this strategy owns the incoming request.
   * Once matched, the request either authenticates through this strategy or is rejected.
   */
  matches(request: InboundIdentityRequest): boolean;
  /**
   * Verifies the claimed request and returns a verified external identity or a rejection.
   */
  verify(request: InboundIdentityRequest): Promise<InboundIdentityVerificationResult>;
}

export type InboundIdentityAuthResult =
  | { status: 'skipped' }
  | { status: 'rejected'; reason: string }
  | {
      status: 'authenticated';
      user: IUser;
      strategyId: string;
      actor?: VerifiedActor;
      credentialFingerprint?: string;
    };

const strategies = new Map<string, InboundIdentityStrategy>();

export const registerInboundIdentityStrategy = (
  strategy: InboundIdentityStrategy,
): (() => void) => {
  if (!strategy.id || !STRATEGY_ID_PATTERN.test(strategy.id)) {
    throw new Error(
      'Inbound identity strategy requires a valid id matching /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/',
    );
  }
  if (strategies.has(strategy.id)) {
    throw new Error(`Inbound identity strategy '${strategy.id}' is already registered`);
  }
  strategies.set(strategy.id, strategy);
  return () => {
    if (strategies.get(strategy.id) === strategy) {
      strategies.delete(strategy.id);
    }
  };
};

export const hasRegisteredInboundIdentityStrategies = (): boolean => strategies.size > 0;

export const buildInboundIdentitySsoUserId = (
  strategyId: string,
  issuer: string,
  subject: string,
): string =>
  `${INBOUND_IDENTITY_SSO_PREFIX}${crypto
    .createHash('sha256')
    .update(JSON.stringify([strategyId, issuer, subject]))
    .digest('hex')}`;

const supportsSurface = (
  strategy: InboundIdentityStrategy,
  surface: InboundIdentitySurface,
): boolean => (strategy.supportedSurfaces ?? DEFAULT_SUPPORTED_SURFACES).includes(surface);

const findMatchingStrategies = (
  request: InboundIdentityRequest,
): { matched: InboundIdentityStrategy[]; failedStrategyId?: string } => {
  if (strategies.size === 0) {
    return { matched: [] };
  }
  const matched: InboundIdentityStrategy[] = [];
  for (const strategy of strategies.values()) {
    if (!supportsSurface(strategy, request.surface)) {
      continue;
    }
    try {
      if (strategy.matches(request)) {
        matched.push(strategy);
      }
    } catch (error) {
      logger.warn('Inbound identity strategy match failed', {
        strategyId: strategy.id,
        surface: request.surface,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return { matched: [], failedStrategyId: strategy.id };
    }
  }
  return { matched };
};

/**
 * Whether any registered inbound identity strategy claims `request` (or errored while
 * inspecting it, which fails closed during authentication).
 */
export const isInboundIdentityRequest = (request: InboundIdentityRequest): boolean => {
  const { matched, failedStrategyId } = findMatchingStrategies(request);
  return Boolean(failedStrategyId) || matched.length > 0;
};

const readNonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value : undefined;

const resolveInboundUser = async (
  strategyId: string,
  identity: VerifiedInboundIdentity,
): Promise<InboundIdentityAuthResult> => {
  const issuer = readNonEmptyString(identity.issuer);
  const subject = readNonEmptyString(identity.subject);
  if (!issuer || !subject) {
    return { status: 'rejected', reason: 'verified identity missing issuer or subject' };
  }

  const authenticateBoundUser = (user: IUser): InboundIdentityAuthResult => {
    if (
      user.disabled ||
      (user.suspendedAt &&
        !(
          typeof identity.issuedAt === 'number' &&
          identity.issuedAt * 1000 > Date.parse(user.suspendedAt)
        ))
    ) {
      return { status: 'rejected', reason: 'user session is no longer valid' };
    }
    return {
      status: 'authenticated',
      user,
      strategyId,
      ...(identity.actor ? { actor: identity.actor } : {}),
      ...(identity.credentialFingerprint
        ? { credentialFingerprint: identity.credentialFingerprint }
        : {}),
    };
  };

  const ssoUserId = buildInboundIdentitySsoUserId(strategyId, issuer, subject);
  const boundUser = await findUserBySsoUserId(ssoUserId);
  if (boundUser) {
    return authenticateBoundUser(boundUser);
  }

  if (identity.autoCreate === false) {
    return {
      status: 'rejected',
      reason: 'identity is not bound to a local user and autoCreate is disabled',
    };
  }

  const email = readNonEmptyString(identity.email);
  const username = readNonEmptyString(identity.username) || email || subject;
  if (username.length > MAX_USERNAME_LENGTH) {
    return { status: 'rejected', reason: 'username is too long' };
  }
  if (/^\s|\s$/.test(username)) {
    return { status: 'rejected', reason: 'username has leading or trailing whitespace' };
  }

  // Never link an existing account by username or email.
  if (await findUserByUsername(username)) {
    return {
      status: 'rejected',
      reason: 'username already belongs to another account',
    };
  }
  if (email && (await findUserByEmail(email))) {
    return {
      status: 'rejected',
      reason: 'email already belongs to another account',
    };
  }

  const createdUser = await createUser({
    username,
    password: crypto.randomUUID(),
    isAdmin: false,
    email,
    ssoUserId,
  });
  if (createdUser) {
    logger.info('Inbound identity strategy created local user', {
      strategyId,
      username,
    });
    return authenticateBoundUser(createdUser);
  }

  // Handle concurrent first-request creation for the same external identity.
  const racedUser = await findUserBySsoUserId(ssoUserId);
  if (racedUser) {
    return authenticateBoundUser(racedUser);
  }
  return { status: 'rejected', reason: 'could not create local user' };
};

/**
 * Authenticates a request through a uniquely matching inbound identity strategy.
 *
 * Returns `skipped` when no registered strategy claims the request on this surface.
 * Returns `rejected` (fail-closed, no fallback) when multiple strategies match, when a
 * strategy throws, when verification fails, or when local user mapping is denied.
 */
export const authenticateInboundIdentity = async (
  request: InboundIdentityRequest,
): Promise<InboundIdentityAuthResult> => {
  const { matched, failedStrategyId } = findMatchingStrategies(request);
  if (failedStrategyId) {
    return { status: 'rejected', reason: 'inbound identity matching failed' };
  }
  if (matched.length === 0) {
    return { status: 'skipped' };
  }
  if (matched.length > 1) {
    logger.warn('Inbound identity request matched multiple strategies', {
      surface: request.surface,
      strategyIds: matched.map((item) => item.id),
    });
    return { status: 'rejected', reason: 'ambiguous inbound identity strategy match' };
  }

  const strategy = matched[0];
  let verification: InboundIdentityVerificationResult;
  try {
    verification = await strategy.verify(request);
  } catch (error) {
    logger.warn('Inbound identity verification threw an error', {
      strategyId: strategy.id,
      surface: request.surface,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return { status: 'rejected', reason: 'inbound identity verification failed' };
  }

  if (!verification || verification.status !== 'authenticated' || !verification.identity) {
    logger.warn('Inbound identity rejected request', {
      strategyId: strategy.id,
      surface: request.surface,
    });
    return {
      status: 'rejected',
      reason:
        verification && verification.status === 'rejected' && verification.reason
          ? verification.reason
          : 'inbound identity rejected',
    };
  }

  try {
    const resolved = await resolveInboundUser(strategy.id, verification.identity);
    if (resolved.status === 'rejected') {
      logger.warn('Inbound identity user resolution rejected', {
        strategyId: strategy.id,
        surface: request.surface,
        reason: resolved.reason,
      });
    }
    return resolved;
  } catch (error) {
    logger.error('Inbound identity user resolution failed', {
      strategyId: strategy.id,
      surface: request.surface,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return { status: 'rejected', reason: 'user resolution failed' };
  }
};
