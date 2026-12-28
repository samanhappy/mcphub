const mockFindByUsername = jest.fn();
const mockGetRuntime = jest.fn();
const mockFindIdentity = jest.fn();

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({ findByUsername: mockFindByUsername }),
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: (...args: unknown[]) => mockGetRuntime(...args),
}));
jest.mock('../../src/services/betterAuthSession.js', () => ({
  findBetterAuthIdentity: (...args: unknown[]) => mockFindIdentity(...args),
}));

import {
  getUserSessionVersion,
  isUserAccessAllowed,
  resolveUserSession,
} from '../../src/utils/userSession.js';

const ssoUser = {
  username: 'bob@gmail.com',
  password: 'hash',
  ssoUserId: 'ba-bob',
  isAdmin: false,
};
const sessionFor = (user: typeof ssoUser) => ({
  username: user.username,
  sessionVersion: getUserSessionVersion(user),
});

describe('resolveUserSession email-domain allowlist', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetRuntime.mockResolvedValue({ allowedEmailDomains: ['example.com'] });
    mockFindIdentity.mockResolvedValue({ email: 'bob@gmail.com', emailVerified: true });
  });

  it('refuses a token of an SSO user whose provider email is outside the allowlist', async () => {
    mockFindByUsername.mockResolvedValue(ssoUser);
    expect(await resolveUserSession(sessionFor(ssoUser))).toBeNull();
    expect(mockFindIdentity).toHaveBeenCalledWith('ba-bob');
  });

  it('accepts an SSO user whose provider email is allowed', async () => {
    mockFindByUsername.mockResolvedValue(ssoUser);
    mockFindIdentity.mockResolvedValue({ email: 'bob@example.com', emailVerified: true });
    expect((await resolveUserSession(sessionFor(ssoUser)))?.username).toBe('bob@gmail.com');
  });

  it('accepts every SSO user while the list is empty', async () => {
    mockFindByUsername.mockResolvedValue(ssoUser);
    mockGetRuntime.mockResolvedValue({ allowedEmailDomains: [] });
    expect((await resolveUserSession(sessionFor(ssoUser)))?.username).toBe('bob@gmail.com');
    expect(mockFindIdentity).not.toHaveBeenCalled();
  });

  it('never checks local or forward-auth users against the list', async () => {
    const local = { ...ssoUser, username: 'admin', ssoUserId: undefined } as unknown as typeof ssoUser;
    mockFindByUsername.mockResolvedValue(local);
    expect((await resolveUserSession(sessionFor(local)))?.username).toBe('admin');

    const forwarded = { ...ssoUser, ssoUserId: 'forward-auth:bob' };
    mockFindByUsername.mockResolvedValue(forwarded);
    expect((await resolveUserSession(sessionFor(forwarded)))?.username).toBe('bob@gmail.com');
    expect(mockGetRuntime).not.toHaveBeenCalled();
  });
});

describe('isUserAccessAllowed', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetRuntime.mockResolvedValue({ allowedEmailDomains: ['example.com'] });
  });

  it('refuses a missing or disabled user', async () => {
    expect(await isUserAccessAllowed(null)).toBe(false);
    expect(await isUserAccessAllowed({ ...ssoUser, disabled: true })).toBe(false);
  });

  it('refuses an SSO user outside the allowlist and accepts one inside it', async () => {
    mockFindIdentity.mockResolvedValue({ email: 'bob@gmail.com', emailVerified: true });
    expect(await isUserAccessAllowed(ssoUser)).toBe(false);
    mockFindIdentity.mockResolvedValue({ email: 'bob@example.com', emailVerified: true });
    expect(await isUserAccessAllowed(ssoUser)).toBe(true);
  });

  it('accepts an enabled local user', async () => {
    expect(await isUserAccessAllowed({ username: 'admin', isAdmin: true } as never)).toBe(true);
  });
});
