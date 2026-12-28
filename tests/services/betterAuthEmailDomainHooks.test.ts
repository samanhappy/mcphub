import {
  createEmailDomainDatabaseHooks,
  mergeDatabaseHooks,
} from '../../src/services/betterAuthEmailDomainHooks.js';

class Refusal extends Error {}

const makeHooks = (domains: string[]) =>
  createEmailDomainDatabaseHooks({
    getAllowedDomains: async () => domains,
    createRefusal: () => new Refusal('Email domain is not allowed'),
  });

const ctxWithUser = (user: unknown) => ({
  context: { internalAdapter: { findUserById: jest.fn(async () => user) } },
});

describe('createEmailDomainDatabaseHooks', () => {
  describe('user.create.before', () => {
    it('refuses creating a user outside the allowed domains', async () => {
      const hooks = makeHooks(['example.com']);
      await expect(
        hooks.user.create.before({ email: 'a@gmail.com', emailVerified: true }),
      ).rejects.toBeInstanceOf(Refusal);
    });

    it('lets a verified user in an allowed domain through', async () => {
      const hooks = makeHooks(['example.com']);
      await expect(
        hooks.user.create.before({ email: 'a@example.com', emailVerified: true }),
      ).resolves.toBeUndefined();
    });

    it('lets every user through while the list is empty', async () => {
      const hooks = makeHooks([]);
      await expect(
        hooks.user.create.before({ email: 'a@gmail.com', emailVerified: false }),
      ).resolves.toBeUndefined();
    });
  });

  describe('session.create.before', () => {
    it('refuses a session for an existing user outside the allowed domains', async () => {
      const hooks = makeHooks(['example.com']);
      const ctx = ctxWithUser({ id: 'u1', email: 'a@gmail.com', emailVerified: true });
      await expect(hooks.session.create.before({ userId: 'u1' }, ctx)).rejects.toBeInstanceOf(
        Refusal,
      );
      expect(ctx.context.internalAdapter.findUserById).toHaveBeenCalledWith('u1');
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
