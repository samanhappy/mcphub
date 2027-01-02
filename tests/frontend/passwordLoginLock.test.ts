import { canEnablePasswordLoginLock } from '../../frontend/src/utils/passwordLoginLock.js';

describe('canEnablePasswordLoginLock', () => {
  it('allows an administrator signed in with SSO', () => {
    expect(canEnablePasswordLoginLock({ username: 'a', isAdmin: true, authVia: 'sso' })).toBe(true);
  });

  it('refuses an administrator signed in with a password', () => {
    expect(canEnablePasswordLoginLock({ username: 'a', isAdmin: true, authVia: 'password' })).toBe(
      false,
    );
  });

  it('refuses a non-administrator signed in with SSO', () => {
    expect(canEnablePasswordLoginLock({ username: 'a', isAdmin: false, authVia: 'sso' })).toBe(
      false,
    );
  });

  it('refuses when there is no user', () => {
    expect(canEnablePasswordLoginLock(null)).toBe(false);
    expect(canEnablePasswordLoginLock(undefined)).toBe(false);
  });
});
