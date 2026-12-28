const mockFindAll = jest.fn();
const mockGetRuntime = jest.fn();
const mockFindIdentity = jest.fn();
const mockFindProviderIds = jest.fn();

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({ findAll: mockFindAll }),
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: (...args: unknown[]) => mockGetRuntime(...args),
}));
jest.mock('../../src/services/betterAuthSession.js', () => ({
  findBetterAuthIdentity: (...args: unknown[]) => mockFindIdentity(...args),
  findBetterAuthAccountProviderIds: (...args: unknown[]) => mockFindProviderIds(...args),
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
let linkedProviders: Record<string, string[]>;
// Password login switched off with Google enabled and mounted.
const lockedRuntime = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  disablePasswordLogin: true,
  passwordLoginLockRequested: true,
  allowedEmailDomains: [],
  providers: {
    google: { enabled: true },
    github: { enabled: false },
    oidc: { enabled: false, providerId: 'oidc' },
  },
  ...overrides,
});

describe('ssoAdminGuard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetRuntime.mockResolvedValue(lockedRuntime());
    mockFindIdentity.mockImplementation(async (id: string) => identities[id] ?? null);
    linkedProviders = { 'ba-alice': ['google'], 'ba-bob': ['google'] };
    mockFindProviderIds.mockImplementation(async (id: string) => linkedProviders[id] ?? null);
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

    it('does not count an SSO admin linked only to providers that are not enabled', async () => {
      expect(await isUsableSsoAdmin(alice, [], ['github', 'oidc'])).toBe(false);
      expect(await isUsableSsoAdmin(alice, [], ['google'])).toBe(true);
    });

    it('does not count an SSO admin whose linked providers cannot be read', async () => {
      linkedProviders = {};
      expect(await isUsableSsoAdmin(alice, [], ['google'])).toBe(false);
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
      mockGetRuntime.mockResolvedValue(lockedRuntime({ allowedEmailDomains: ['example.com'] }));
      mockFindAll.mockResolvedValue([alice, bob]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(true);
    });

    it('protects the last SSO admin while the switch is set, even before a provider makes it apply', async () => {
      // e.g. the provider was re-enabled in Settings, or it is mounted at the next restart
      mockGetRuntime.mockResolvedValue(lockedRuntime({ disablePasswordLogin: false }));
      mockFindAll.mockResolvedValue([alice, localAdmin]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(true);
    });

    it('is false while the switch is set but no SSO provider is enabled', async () => {
      mockGetRuntime.mockResolvedValue(
        lockedRuntime({
          enabled: false,
          disablePasswordLogin: false,
          providers: {
            google: { enabled: false },
            github: { enabled: false },
            oidc: { enabled: false, providerId: 'oidc' },
          },
        }),
      );
      mockFindAll.mockResolvedValue([alice]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(false);
    });

    it('does not count another SSO admin linked only to a disabled provider', async () => {
      linkedProviders = { 'ba-alice': ['google'], 'ba-bob': ['github'] };
      mockFindAll.mockResolvedValue([alice, bob]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(true);
    });

    it('counts an admin linked through the configured OIDC provider id', async () => {
      mockGetRuntime.mockResolvedValue(
        lockedRuntime({
          providers: {
            google: { enabled: false },
            github: { enabled: false },
            oidc: { enabled: true, providerId: 'corp-sso' },
          },
        }),
      );
      linkedProviders = { 'ba-alice': ['corp-sso'], 'ba-bob': ['corp-sso'] };
      mockFindAll.mockResolvedValue([alice, bob]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(false);
    });

    it('is false while password login is enabled', async () => {
      mockGetRuntime.mockResolvedValue(
        lockedRuntime({ disablePasswordLogin: false, passwordLoginLockRequested: false }),
      );
      mockFindAll.mockResolvedValue([alice]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(false);
    });

    it('is false for a user who is not a usable SSO admin', async () => {
      mockFindAll.mockResolvedValue([alice, localAdmin]);
      expect(await wouldRemoveLastUsableSsoAdmin(localAdmin)).toBe(false);
    });

    it('works when the runtime config has no allowlist field', async () => {
      const { allowedEmailDomains: _omit, ...runtime } = lockedRuntime();
      mockGetRuntime.mockResolvedValue(runtime);
      mockFindAll.mockResolvedValue([alice]);
      expect(await wouldRemoveLastUsableSsoAdmin(alice)).toBe(true);
    });
  });
});
