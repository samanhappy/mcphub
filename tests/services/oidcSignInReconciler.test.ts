import {
  createOidcSignInDatabaseHooks,
  hasOidcSignInReconcilers,
  isOidcCallbackContext,
  OidcSignInReconcileInput,
  registerOidcSignInReconciler,
  runOidcSignInReconcilers,
  unregisterOidcSignInReconciler,
} from '../../src/services/oidcSignInReconciler.js';
import { logger } from '../../src/utils/logger.js';

const sampleInput: OidcSignInReconcileInput = {
  providerId: 'oidc',
  discoveryUrl: 'https://login.microsoftonline.com/tenant-123/v2.0/.well-known/openid-configuration',
  clientId: 'client-123',
  betterAuthUserId: 'ba-user-1',
  betterAuthAccountId: 'oidc-sub-1',
  idToken: 'eyJhbGciOiJSUzI1NiJ9.secret-payload.sig',
  user: {
    id: 'user-uuid-1',
    username: 'alice@example.com',
    password: 'hashed-password',
    isAdmin: false,
    ssoUserId: 'ba-user-1',
  },
};

describe('oidcSignInReconciler SPI', () => {
  const registeredIds: string[] = [];

  const registerTracked = (
    id: string,
    reconcile: (input: OidcSignInReconcileInput) => any,
  ) => {
    registeredIds.push(id);
    return registerOidcSignInReconciler({ id, reconcile });
  };

  afterEach(() => {
    while (registeredIds.length > 0) {
      unregisterOidcSignInReconciler(registeredIds.pop()!);
    }
    jest.restoreAllMocks();
  });

  it('enforces unique non-empty IDs and idempotent unregister', () => {
    expect(() => registerOidcSignInReconciler({ id: '  ', reconcile: () => ({ allow: true }) })).toThrow(
      /non-empty string/,
    );
    expect(() =>
      registerOidcSignInReconciler({ id: 'bad', reconcile: null as any }),
    ).toThrow(/reconcile\(\) function/);

    const unregister = registerTracked('strategy-a', () => ({ allow: true }));
    expect(hasOidcSignInReconcilers()).toBe(true);
    expect(() => registerTracked('strategy-a', () => ({ allow: true }))).toThrow(
      /already registered/,
    );

    unregister();
    unregister(); // idempotent
    expect(hasOidcSignInReconcilers()).toBe(false);
  });

  it('scopes cleanup callbacks to the original registration after ID replacement', async () => {
    const staleCleanup = registerTracked('shared-id', () => ({ allow: true }));
    unregisterOidcSignInReconciler('shared-id');

    registerTracked('shared-id', () => ({ allow: false, reasonCode: 'replacement_deny' }));
    staleCleanup(); // delayed cleanup from the retired registration must not remove the replacement

    expect(hasOidcSignInReconcilers()).toBe(true);
    expect(await runOidcSignInReconcilers(sampleInput)).toEqual({
      allow: false,
      reasonCode: 'replacement_deny',
    });
  });

  it('returns allow=true immediately when no reconcilers are registered', async () => {
    expect(hasOidcSignInReconcilers()).toBe(false);
    expect(await runOidcSignInReconcilers(sampleInput)).toEqual({ allow: true });
  });

  it('runs multiple reconcilers in order and short-circuits on deny', async () => {
    const calls: string[] = [];
    registerTracked('first', () => {
      calls.push('first');
      return { allow: true };
    });
    registerTracked('second', () => {
      calls.push('second');
      return { allow: false, reasonCode: 'groups_claim_overage' };
    });
    registerTracked('third', () => {
      calls.push('third');
      return { allow: true };
    });

    const result = await runOidcSignInReconcilers(sampleInput);
    expect(result).toEqual({ allow: false, reasonCode: 'groups_claim_overage' });
    expect(calls).toEqual(['first', 'second']);
  });

  it('fails closed on thrown errors without leaking raw idToken into logs', async () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    registerTracked('throwing', (input) => {
      throw new Error(`Verification failed for token ${input.idToken}`);
    });

    const result = await runOidcSignInReconcilers(sampleInput);
    expect(result).toEqual({ allow: false, reasonCode: 'reconciler_error' });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const loggedText = JSON.stringify(warnSpy.mock.calls);
    expect(loggedText).not.toContain('secret-payload');
    expect(loggedText).toContain('reconciler_error');
  });

  it('fails closed on malformed reconciler results', async () => {
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
    registerTracked('malformed', () => ({ allow: 'yes' } as any));

    const result = await runOidcSignInReconcilers(sampleInput);
    expect(result).toEqual({ allow: false, reasonCode: 'reconciler_malformed_result' });
  });

  it('matches only the configured OIDC provider callback context', () => {
    expect(isOidcCallbackContext({ path: '/callback/:id', params: { id: 'oidc' } }, 'oidc')).toBe(
      true,
    );
    expect(isOidcCallbackContext({ path: '/callback/oidc' }, 'oidc')).toBe(true);
    expect(isOidcCallbackContext({ path: '/oauth2/callback/oidc' }, 'oidc')).toBe(true);
    expect(isOidcCallbackContext({ path: '/api/auth/better/oauth2/callback/entra' }, 'entra')).toBe(
      true,
    );
    expect(isOidcCallbackContext({ params: { providerId: 'oidc' } }, 'oidc')).toBe(true);
    expect(isOidcCallbackContext({ path: '/callback/:id', params: { id: 'github' } }, 'oidc')).toBe(
      false,
    );
    expect(isOidcCallbackContext({ path: '/callback/github' }, 'oidc')).toBe(false);
    expect(isOidcCallbackContext({ path: '/users/:id', params: { id: 'oidc' } }, 'oidc')).toBe(
      false,
    );
    expect(isOidcCallbackContext({ params: { providerId: 'google' } }, 'oidc')).toBe(false);
    expect(isOidcCallbackContext(null, 'oidc')).toBe(false);
  });

  describe('createOidcSignInDatabaseHooks', () => {
    it('is a complete no-op when no reconcilers are registered', async () => {
      const loadIdentityAndAccount = jest.fn();
      const ensureMappedUser = jest.fn();
      const hooks = createOidcSignInDatabaseHooks({
        providerId: 'oidc',
        discoveryUrl: sampleInput.discoveryUrl,
        clientId: sampleInput.clientId,
        loadIdentityAndAccount,
        ensureMappedUser,
      });

      const ctx = { path: '/oauth2/callback/oidc' };
      await hooks.account.create.before({ providerId: 'oidc', idToken: 'tok-1' }, ctx);
      const result = await hooks.session.create.before({ userId: 'ba-user-1' }, ctx);

      expect(result).toBeUndefined();
      expect(loadIdentityAndAccount).not.toHaveBeenCalled();
      expect(ensureMappedUser).not.toHaveBeenCalled();
    });

    it('ignores non-OIDC sign-in callbacks even when reconcilers are registered', async () => {
      const reconcile = jest.fn(() => ({ allow: false, reasonCode: 'should_not_run' }));
      registerTracked('oidc-only', reconcile);

      const loadIdentityAndAccount = jest.fn();
      const ensureMappedUser = jest.fn();
      const hooks = createOidcSignInDatabaseHooks({
        providerId: 'oidc',
        discoveryUrl: sampleInput.discoveryUrl,
        clientId: sampleInput.clientId,
        loadIdentityAndAccount,
        ensureMappedUser,
      });

      const githubCtx = { path: '/callback/github' };
      const result = await hooks.session.create.before({ userId: 'ba-user-1' }, githubCtx);
      expect(result).toBeUndefined();
      expect(reconcile).not.toHaveBeenCalled();
      expect(loadIdentityAndAccount).not.toHaveBeenCalled();
    });

    it('passes the fresh per-request idToken on first sign-in and prevents stale tokens on repeat sign-in', async () => {
      const observedTokens: Array<string | undefined> = [];
      registerTracked('capture', (input) => {
        observedTokens.push(input.idToken);
        return input.idToken ? { allow: true } : { allow: false, reasonCode: 'id_token_missing' };
      });
      jest.spyOn(logger, 'warn').mockImplementation(() => {});

      const hooks = createOidcSignInDatabaseHooks({
        providerId: 'oidc',
        discoveryUrl: sampleInput.discoveryUrl,
        clientId: sampleInput.clientId,
        loadIdentityAndAccount: async () => ({
          user: { id: 'ba-user-1', email: 'alice@example.com', name: 'Alice' },
          accountId: 'oidc-sub-1',
        }),
        ensureMappedUser: async () => sampleInput.user,
      });

      // Sign-in 1: fresh idToken present -> allowed
      const ctx1 = { path: '/oauth2/callback/oidc' };
      await hooks.account.create.before({ providerId: 'oidc', idToken: 'fresh-jwt-1' }, ctx1);
      const res1 = await hooks.session.create.before({ userId: 'ba-user-1' }, ctx1);
      expect(res1).toBeUndefined();

      // Sign-in 2: repeat login without idToken -> must NOT reuse fresh-jwt-1, fails closed
      const ctx2 = { path: '/oauth2/callback/oidc' };
      await hooks.account.update.before({ providerId: 'oidc' }, ctx2);
      const res2 = await hooks.session.create.before({ userId: 'ba-user-1' }, ctx2);
      expect(res2).toBe(false);

      expect(observedTokens).toEqual(['fresh-jwt-1', undefined]);
    });

    it('reconciles Better Auth 1.7.x core /callback/:id endpoint with params.id and aborts session on deny', async () => {
      const observedTokens: Array<string | undefined> = [];
      let allow = true;
      registerTracked('core-callback-policy', (input) => {
        observedTokens.push(input.idToken);
        return allow ? { allow: true } : { allow: false, reasonCode: 'groups_claim_missing' };
      });
      jest.spyOn(logger, 'warn').mockImplementation(() => {});

      const hooks = createOidcSignInDatabaseHooks({
        providerId: 'oidc',
        discoveryUrl: sampleInput.discoveryUrl,
        clientId: sampleInput.clientId,
        loadIdentityAndAccount: async () => ({
          user: { id: 'ba-user-1', email: 'alice@example.com', name: 'Alice' },
          accountId: 'oidc-sub-1',
        }),
        ensureMappedUser: async () => sampleInput.user,
      });

      const allowCtx = { path: '/callback/:id', params: { id: 'oidc' } };
      await hooks.account.create.before({ providerId: 'oidc', idToken: 'core-jwt-1' }, allowCtx);
      expect(await hooks.session.create.before({ userId: 'ba-user-1' }, allowCtx)).toBeUndefined();

      allow = false;
      const denyCtx = { path: '/callback/:id', params: { id: 'oidc' } };
      await hooks.account.update.before({ providerId: 'oidc', idToken: 'core-jwt-2' }, denyCtx);
      expect(await hooks.session.create.before({ userId: 'ba-user-1' }, denyCtx)).toBe(false);

      const githubCtx = { path: '/callback/:id', params: { id: 'github' } };
      expect(await hooks.session.create.before({ userId: 'ba-user-1' }, githubCtx)).toBeUndefined();

      expect(observedTokens).toEqual(['core-jwt-1', 'core-jwt-2']);
    });

    it('fails closed when user mapping or account lookup fails', async () => {
      registerTracked('allow-all', () => ({ allow: true }));
      jest.spyOn(logger, 'warn').mockImplementation(() => {});

      const hooksMissingAccount = createOidcSignInDatabaseHooks({
        providerId: 'oidc',
        clientId: 'client-1',
        loadIdentityAndAccount: async () => null,
        ensureMappedUser: async () => sampleInput.user,
      });
      const ctx1 = { path: '/oauth2/callback/oidc' };
      expect(await hooksMissingAccount.session.create.before({ userId: 'ba-1' }, ctx1)).toBe(false);

      const hooksRefusedUser = createOidcSignInDatabaseHooks({
        providerId: 'oidc',
        clientId: 'client-1',
        loadIdentityAndAccount: async () => ({
          user: { id: 'ba-1', email: 'alice@example.com' },
          accountId: 'sub-1',
        }),
        ensureMappedUser: async () => null,
      });
      const ctx2 = { path: '/oauth2/callback/oidc' };
      expect(await hooksRefusedUser.session.create.before({ userId: 'ba-1' }, ctx2)).toBe(false);
    });
  });
});
