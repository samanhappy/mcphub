import type { IUser } from '../types/index.js';
import { logger } from '../utils/logger.js';

export interface OidcSignInReconcileInput {
  providerId: string;
  discoveryUrl?: string;
  clientId: string;
  betterAuthUserId: string;
  betterAuthAccountId: string;
  /**
   * Fresh per-sign-in OIDC ID token captured from the current callback.
   * Must never be persisted to logs or audit details.
   */
  idToken?: string;
  user: IUser;
}

export interface OidcSignInReconcileResult {
  allow: boolean;
  reasonCode?: string;
}

export interface OidcSignInReconciler {
  readonly id: string;
  reconcile(
    input: OidcSignInReconcileInput,
  ): Promise<OidcSignInReconcileResult> | OidcSignInReconcileResult;
}

interface RegisteredReconcilerEntry {
  readonly token: symbol;
  readonly reconciler: OidcSignInReconciler;
}

const reconcilers = new Map<string, RegisteredReconcilerEntry>();

/**
 * Register a strategy invoked during OIDC sign-in before Better Auth creates a session.
 * Follows the multi-strategy SPI contract: unique ID, idempotent unregister scoped
 * strictly to this registration, error isolation without leaking raw tokens, and
 * fail-closed evaluation.
 */
export const registerOidcSignInReconciler = (reconciler: OidcSignInReconciler): (() => void) => {
  const id = typeof reconciler?.id === 'string' ? reconciler.id.trim() : '';
  if (!id) {
    throw new Error('OIDC sign-in reconciler ID must be a non-empty string');
  }
  if (typeof reconciler?.reconcile !== 'function') {
    throw new Error(`OIDC sign-in reconciler "${id}" must provide a reconcile() function`);
  }
  if (reconcilers.has(id)) {
    throw new Error(`OIDC sign-in reconciler "${id}" is already registered`);
  }

  const entry: RegisteredReconcilerEntry = { token: Symbol(id), reconciler };
  reconcilers.set(id, entry);
  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    if (reconcilers.get(id)?.token === entry.token) {
      reconcilers.delete(id);
    }
  };
};

export const unregisterOidcSignInReconciler = (id: string): void => {
  reconcilers.delete(id);
};

export const hasOidcSignInReconcilers = (): boolean => reconcilers.size > 0;

/**
 * Execute all registered OIDC sign-in reconcilers in registration order.
 * Returns `{ allow: true }` immediately when no reconcilers are registered.
 * Fails closed on any deny, malformed result, or thrown exception without
 * logging raw tokens or claim payloads.
 */
export const runOidcSignInReconcilers = async (
  input: OidcSignInReconcileInput,
): Promise<OidcSignInReconcileResult> => {
  if (reconcilers.size === 0) {
    return { allow: true };
  }

  for (const [id, entry] of reconcilers.entries()) {
    try {
      const decision = await entry.reconciler.reconcile(input);
      if (!decision || typeof decision.allow !== 'boolean') {
        logger.warn('OIDC sign-in reconciler returned malformed decision; failing closed', {
          reconcilerId: id,
          providerId: input.providerId,
          reasonCode: 'reconciler_malformed_result',
        });
        return { allow: false, reasonCode: 'reconciler_malformed_result' };
      }
      if (!decision.allow) {
        const reasonCode =
          typeof decision.reasonCode === 'string' && decision.reasonCode.trim()
            ? decision.reasonCode.trim()
            : 'reconciler_denied';
        logger.warn('OIDC sign-in rejected by reconciler', {
          reconcilerId: id,
          providerId: input.providerId,
          reasonCode,
        });
        return { allow: false, reasonCode };
      }
    } catch {
      // Never log the caught error object verbatim in case it embeds raw tokens or claims.
      logger.warn('OIDC sign-in reconciler threw an exception; failing closed', {
        reconcilerId: id,
        providerId: input.providerId,
        reasonCode: 'reconciler_error',
      });
      return { allow: false, reasonCode: 'reconciler_error' };
    }
  }

  return { allow: true };
};

export interface PendingOidcCallbackToken {
  providerId: string;
  idToken?: string;
}

/**
 * Checks whether a Better Auth hook context corresponds to the OAuth2 callback
 * for the configured OIDC provider.
 *
 * Supports both Better Auth's core `/callback/:id` endpoint (used by
 * `genericOAuth` in Better Auth 1.7.x with `params.id`) and the plugin
 * `/oauth2/callback/:providerId` endpoint shape.
 */
export const isOidcCallbackContext = (
  ctx: { path?: string; params?: Record<string, unknown> } | null | undefined,
  oidcProviderId: string,
): boolean => {
  if (!ctx) return false;
  const path = typeof ctx.path === 'string' ? ctx.path : '';
  const isCallbackRoute =
    !path ||
    path === '/callback/:id' ||
    path.endsWith('/callback/:id') ||
    path === '/oauth2/callback/:providerId' ||
    path.endsWith('/oauth2/callback/:providerId') ||
    path === `/callback/${oidcProviderId}` ||
    path.endsWith(`/callback/${oidcProviderId}`) ||
    path === `/oauth2/callback/${oidcProviderId}` ||
    path.endsWith(`/oauth2/callback/${oidcProviderId}`);

  if (!isCallbackRoute) {
    return false;
  }

  const paramProviderId =
    typeof ctx.params?.providerId === 'string'
      ? ctx.params.providerId
      : typeof ctx.params?.id === 'string'
        ? ctx.params.id
        : undefined;
  if (paramProviderId !== undefined) {
    return paramProviderId === oidcProviderId;
  }

  return (
    path === `/callback/${oidcProviderId}` ||
    path.endsWith(`/callback/${oidcProviderId}`) ||
    path === `/oauth2/callback/${oidcProviderId}` ||
    path.endsWith(`/oauth2/callback/${oidcProviderId}`)
  );
};

export interface OidcSignInDatabaseHooksOptions {
  providerId: string;
  discoveryUrl?: string;
  clientId: string;
  loadIdentityAndAccount: (
    betterAuthUserId: string,
    providerId: string,
  ) => Promise<{
    user: { id: string; email?: string | null; name?: string | null; emailVerified?: boolean | null };
    accountId: string;
  } | null>;
  ensureMappedUser: (
    identity: { id?: string; email?: string | null; name?: string | null; emailVerified?: boolean | null },
    options?: { sessionCreatedAt?: number },
  ) => Promise<IUser | null>;
}

/**
 * Builds Better Auth `databaseHooks` that capture the fresh per-sign-in OIDC
 * `id_token` during account create/update and invoke registered OIDC sign-in
 * reconcilers before Better Auth creates a session.
 *
 * Returning `false` from `session.create.before` aborts session creation
 * (fail-closed) whenever a reconciler denies or throws.
 */
export const createOidcSignInDatabaseHooks = (options: OidcSignInDatabaseHooksOptions) => {
  const pendingTokensByCtx = new WeakMap<object, PendingOidcCallbackToken>();

  const captureCallbackToken = (
    account: Record<string, unknown>,
    ctx: { path?: string; params?: Record<string, unknown> } | null | undefined,
  ): void => {
    if (!ctx || typeof ctx !== 'object') return;
    if (!isOidcCallbackContext(ctx, options.providerId)) return;
    const providerId =
      typeof account.providerId === 'string' ? account.providerId : options.providerId;
    if (providerId !== options.providerId) return;
    const idToken =
      typeof account.idToken === 'string' && account.idToken.trim()
        ? account.idToken
        : undefined;
    pendingTokensByCtx.set(ctx, { providerId, idToken });
  };

  return {
    account: {
      create: {
        before: async (
          account: Record<string, unknown>,
          ctx?: { path?: string; params?: Record<string, unknown> } | null,
        ) => {
          captureCallbackToken(account, ctx);
        },
      },
      update: {
        before: async (
          account: Record<string, unknown>,
          ctx?: { path?: string; params?: Record<string, unknown> } | null,
        ) => {
          captureCallbackToken(account, ctx);
        },
      },
    },
    session: {
      create: {
        before: async (
          session: { userId?: string; createdAt?: Date | string },
          ctx?: { path?: string; params?: Record<string, unknown> } | null,
        ) => {
          if (!hasOidcSignInReconcilers()) {
            return;
          }
          if (!ctx || typeof ctx !== 'object' || !isOidcCallbackContext(ctx, options.providerId)) {
            return;
          }

          const pending = pendingTokensByCtx.get(ctx);
          pendingTokensByCtx.delete(ctx);

          const betterAuthUserId = typeof session.userId === 'string' ? session.userId : '';
          if (!betterAuthUserId) {
            logger.warn('OIDC sign-in rejected: missing Better Auth user ID on session create', {
              providerId: options.providerId,
              reasonCode: 'missing_better_auth_user_id',
            });
            return false;
          }

          try {
            const loaded = await options.loadIdentityAndAccount(
              betterAuthUserId,
              options.providerId,
            );
            if (!loaded || !loaded.accountId) {
              logger.warn('OIDC sign-in rejected: linked OIDC account not found', {
                providerId: options.providerId,
                reasonCode: 'missing_oidc_account',
              });
              return false;
            }

            const sessionCreatedAt = session.createdAt
              ? new Date(session.createdAt).getTime()
              : Date.now();
            const mappedUser = await options.ensureMappedUser(loaded.user, {
              sessionCreatedAt: Number.isFinite(sessionCreatedAt) ? sessionCreatedAt : Date.now(),
            });
            if (!mappedUser) {
              logger.warn('OIDC sign-in rejected: could not map or provision local user', {
                providerId: options.providerId,
                reasonCode: 'user_mapping_refused',
              });
              return false;
            }

            const decision = await runOidcSignInReconcilers({
              providerId: options.providerId,
              discoveryUrl: options.discoveryUrl,
              clientId: options.clientId,
              betterAuthUserId,
              betterAuthAccountId: loaded.accountId,
              idToken: pending?.idToken,
              user: mappedUser,
            });
            if (!decision.allow) {
              return false;
            }
          } catch {
            logger.warn('OIDC sign-in reconciliation failed unexpectedly; failing closed', {
              providerId: options.providerId,
              reasonCode: 'reconciliation_hook_error',
            });
            return false;
          }
        },
      },
    },
  };
};
