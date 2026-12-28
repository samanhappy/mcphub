const mockFindAll = jest.fn();
const mockGetRuntime = jest.fn();
const mockFindIdentity = jest.fn();

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({ findAll: mockFindAll }),
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: (...args: unknown[]) => mockGetRuntime(...args),
}));
jest.mock('../../src/services/betterAuthSession.js', () => ({
  findBetterAuthIdentity: (...args: unknown[]) => mockFindIdentity(...args),
}));

import {
  hasUsableSsoAdmin,
  isUsableSsoAdmin,
  wouldRemoveLastUsableSsoAdmin,
} from '../../src/services/ssoAdminGuard.js';

const alice = { username: 'alice@example.com', isAdmin: true, ssoUserId: 'ba-alice' };
const bob = { username: 'bob@gmail.com', isAdmin: true, ssoUserId: 'ba-bob' };
const localAdmin = { username: 'admin', isAdmin: true };
const identities: Record<string, { email: string; emailVerified: boolean }> = {
  'ba-alice': { email: 'alice@example.com', emailVerified: true },
  'ba-bob': { email: 'bob@gmail.com', emailVerified: true },
};

describe('ssoAdminGuard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetRuntime.mockResolvedValue({ disablePasswordLogin: true, allowedEmailDomains: [] });
    mockFindIdentity.mockImplementation(async (id: string) => identities[id] ?? null);
  });

  describe('isUsableSsoAdmin', () => {
    it('does not count a local admin without an SSO binding', async () => {
      expect(await isUsableSsoAdmin(localAdmin, [])).toBe(false);
    });

    it('does not count a disabled or non-admin SSO user', async () => {
      expect(await isUsableSsoAdmin({ ...alice, disabled: true }, [])).toBe(false);
      expect(await isUsableSsoAdmin({ ...alice, isAdmin: false }, [])).toBe(false);
    });

    it('does not count a forward-auth admin', async () => {
      expect(await isUsableSsoAdmin({ ...alice, ssoUserId: 'forward-auth:alice' }, [])).toBe(false);
    });

    it('does not count an SSO admin whose provider email is outside the allowlist', async () => {
      expect(await isUsableSsoAdmin(bob, ['example.com'])).toBe(false);
      expect(await isUsableSsoAdmin(alice, ['example.com'])).toBe(true);
    });

    it('skips the identity lookup while the allowlist is empty', async () => {
      expect(await isUsableSsoAdmin(alice, [])).toBe(true);
      expect(mockFindIdentity).not.toHaveBeenCalled();
    });
  });

  describe('hasUsableSsoAdmin', () => {
    it('ignores the excluded user', async () => {
      mockFindAll.mockResolvedValue([alice, localAdmin]);
      expect(await hasUsableSsoAdmin({ allowedEmailDomains: [] })).toBe(true);
      expect(
        await hasUsableSsoAdmin({ allowedEmailDomains: [], excludeUsername: alice.username }),
      ).toBe(false);
    });
  });

  describe('wouldRemoveLastUsableSsoAdmin', () => {
    it('is true for the only usable SSO admin while password login is disabled', async () => {
      mockFindAll.mockResolvedValue([alice, localAdmin]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(true);
    });

    it('is false when another usable SSO admin remains', async () => {
      mockFindAll.mockResolvedValue([alice, bob]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(false);
    });

    it('does not count another SSO admin the allowlist excludes', async () => {
      mockGetRuntime.mockResolvedValue({
        disablePasswordLogin: true,
        allowedEmailDomains: ['example.com'],
      });
      mockFindAll.mockResolvedValue([alice, bob]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(true);
    });

    it('is false while password login is enabled', async () => {
      mockGetRuntime.mockResolvedValue({ disablePasswordLogin: false, allowedEmailDomains: [] });
      mockFindAll.mockResolvedValue([alice]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(false);
    });

    it('is false for a user who is not a usable SSO admin', async () => {
      mockFindAll.mockResolvedValue([alice, localAdmin]);
      expect(await wouldRemoveLastUsableSsoAdmin(localAdmin)).toBe(false);
    });

    it('works when the runtime config has no allowlist field', async () => {
      mockGetRuntime.mockResolvedValue({ disablePasswordLogin: true });
      mockFindAll.mockResolvedValue([alice]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(true);
    });
  });
});
