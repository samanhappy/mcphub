import {
  createEmailDomainDatabaseHooks,
  createEmailDomainUserInfoValidator,
  mergeDatabaseHooks,
} from '../../src/services/betterAuthEmailDomainHooks.js';

class Refusal extends Error {}

const makeHooks = (domains: string[]) =>
  createEmailDomainDatabaseHooks({
    getAllowedDomains: async () => domains,
    createRefusal: (code) => new Refusal(code),
  });

const ctxWithUser = (user: unknown) => ({
  context: { internalAdapter: { findUserById: jest.fn(async () => user) } },
});

describe('createEmailDomainDatabaseHooks', () => {
  describe('session.create.before', () => {
    it('refuses a session for an existing user outside the allowed domains', async () => {
      const hooks = makeHooks(['example.com']);
      const ctx = ctxWithUser({ id: 'u1', email: 'a@gmail.com', emailVerified: true });
      await expect(hooks.session.create.before({ userId: 'u1' }, ctx)).rejects.toThrow(
        new Refusal('email_domain_not_allowed'),
      );
      expect(ctx.context.internalAdapter.findUserById).toHaveBeenCalledWith('u1');
    });

    it('refuses a session for a stored user with an unverified email as not verified', async () => {
      const hooks = makeHooks(['example.com']);
      const ctx = ctxWithUser({ id: 'u1', email: 'a@example.com', emailVerified: false });
      await expect(hooks.session.create.before({ userId: 'u1' }, ctx)).rejects.toThrow(
        new Refusal('email_not_verified'),
      );
    });

    it('lets a session for an allowed user through', async () => {
      const hooks = makeHooks(['example.com']);
      const ctx = ctxWithUser({ id: 'u1', email: 'a@example.com', emailVerified: true });
      await expect(hooks.session.create.before({ userId: 'u1' }, ctx)).resolves.toBeUndefined();
    });

    it('refuses when the user cannot be loaded while a list is set', async () => {
      const hooks = makeHooks(['example.com']);
      await expect(hooks.session.create.before({ userId: 'u1' }, null)).rejects.toBeInstanceOf(
        Refusal,
      );
    });

    it('does not load the user while the list is empty', async () => {
      const hooks = makeHooks([]);
      const ctx = ctxWithUser(null);
      await expect(hooks.session.create.before({ userId: 'u1' }, ctx)).resolves.toBeUndefined();
      expect(ctx.context.internalAdapter.findUserById).not.toHaveBeenCalled();
    });
  });
});

describe('createEmailDomainUserInfoValidator', () => {
  const validate = (domains: string[]) =>
    createEmailDomainUserInfoValidator(async () => domains);

  it('rejects the fresh provider email when it is outside the allowed domains', async () => {
    await expect(
      validate(['example.com'])({ user: { email: 'a@gmail.com', emailVerified: true } }),
    ).resolves.toEqual({
      error: 'email_domain_not_allowed',
      errorDescription: 'Email domain is not allowed',
    });
  });

  it('rejects an unverified email in an allowed domain as not verified', async () => {
    await expect(
      validate(['example.com'])({ user: { email: 'a@example.com', emailVerified: false } }),
    ).resolves.toEqual({
      error: 'email_not_verified',
      errorDescription: 'Email is not verified',
    });
  });

  it('rejects an unverified email outside the allowed domains as a domain refusal', async () => {
    await expect(
      validate(['example.com'])({ user: { email: 'a@gmail.com', emailVerified: false } }),
    ).resolves.toEqual({
      error: 'email_domain_not_allowed',
      errorDescription: 'Email domain is not allowed',
    });
  });

  it('accepts a verified email in an allowed domain', async () => {
    await expect(
      validate(['example.com'])({ user: { email: 'a@example.com', emailVerified: true } }),
    ).resolves.toBeUndefined();
  });

  it('accepts a provider that reports email_verified as the string "true"', async () => {
    await expect(
      validate(['example.com'])({ user: { email: 'a@example.com', emailVerified: 'true' } }),
    ).resolves.toBeUndefined();
  });

  it('accepts everyone while the list is empty', async () => {
    await expect(
      validate([])({ user: { email: 'a@gmail.com', emailVerified: false } }),
    ).resolves.toBeUndefined();
  });
});

describe('mergeDatabaseHooks', () => {
  it('runs every before hook in order', async () => {
    const calls: string[] = [];
    const merged = mergeDatabaseHooks(
      { session: { create: { before: async () => void calls.push('a') } } },
      { session: { create: { before: async () => void calls.push('b') } } },
    );
    await merged!.session!.create!.before!({ userId: 'u1' }, null);
    expect(calls).toEqual(['a', 'b']);
  });

  it('returns false as soon as one before hook returns false', async () => {
    const later = jest.fn();
    const merged = mergeDatabaseHooks(
      { session: { create: { before: async () => false } } },
      { session: { create: { before: later } } },
    );
    await expect(merged!.session!.create!.before!({ userId: 'u1' }, null)).resolves.toBe(false);
    expect(later).not.toHaveBeenCalled();
  });

  it('keeps hooks that only one set defines and skips missing sets', async () => {
    const accountBefore = jest.fn();
    const merged = mergeDatabaseHooks(undefined, {
      account: { create: { before: accountBefore } },
    });
    await merged!.account!.create!.before!({ id: 'a1' }, null);
    expect(accountBefore).toHaveBeenCalledWith({ id: 'a1' }, null);
  });

  it('returns undefined when no set is given', () => {
    expect(mergeDatabaseHooks(undefined, undefined)).toBeUndefined();
  });
});
