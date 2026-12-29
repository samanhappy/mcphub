import {
  EMAIL_DOMAIN_NOT_ALLOWED_CODE,
  EMAIL_NOT_VERIFIED_CODE,
  getEmailDomain,
  getSsoEmailRefusal,
  isSsoEmailAllowed,
  parseEmailDomainList,
} from '../../src/services/ssoEmailDomain.js';

describe('parseEmailDomainList', () => {
  it('reports entries that are not plain host names, such as wildcards or URLs', () => {
    const entries = [
      '*.example.com',
      'https://example.com',
      'example.com/',
      'example.com.',
      'example.com:443',
      'exa_mple.com',
      '-example.com',
      'example-.com',
      'example..com',
    ];
    expect(parseEmailDomainList(entries)).toEqual({ domains: [], invalid: entries });
  });

  it('accepts multi-label, hyphenated and punycode domains', () => {
    expect(
      parseEmailDomainList(['sub.example.co.uk', 'my-company.io', 'xn--bcher-kva.example']),
    ).toEqual({
      domains: ['sub.example.co.uk', 'my-company.io', 'xn--bcher-kva.example'],
      invalid: [],
    });
  });

  it('normalizes case, whitespace and a leading @, and drops duplicates', () => {
    expect(parseEmailDomainList(['@Example.COM', ' corp.example.com ', 'example.com'])).toEqual({
      domains: ['example.com', 'corp.example.com'],
      invalid: [],
    });
  });

  it('accepts a comma-separated string', () => {
    expect(parseEmailDomainList('a.com, b.org')).toEqual({ domains: ['a.com', 'b.org'], invalid: [] });
  });

  it('reports addresses, dotless names and names with spaces as invalid', () => {
    expect(parseEmailDomainList(['user@a.com', 'localhost', 'bad domain.com'])).toEqual({
      domains: [],
      invalid: ['user@a.com', 'localhost', 'bad domain.com'],
    });
  });

  it('reports an entry that is only @ as invalid instead of dropping it', () => {
    expect(parseEmailDomainList(['@', ' '])).toEqual({ domains: [], invalid: ['@'] });
  });

  it('reports non-string entries as invalid', () => {
    expect(parseEmailDomainList(['a.com', 42])).toEqual({ domains: ['a.com'], invalid: ['42'] });
  });

  it('treats a missing value as an empty list', () => {
    expect(parseEmailDomainList(undefined)).toEqual({ domains: [], invalid: [] });
    expect(parseEmailDomainList(null)).toEqual({ domains: [], invalid: [] });
  });
});

describe('getEmailDomain', () => {
  it('returns the lowercase part after the last @', () => {
    expect(getEmailDomain('Jane@Sub.Example.com')).toBe('sub.example.com');
  });

  it('returns null without an @ or a domain part', () => {
    expect(getEmailDomain('nope')).toBeNull();
    expect(getEmailDomain('jane@')).toBeNull();
    expect(getEmailDomain(undefined)).toBeNull();
  });
});

describe('isSsoEmailAllowed', () => {
  it('allows every identity while the list is empty or missing', () => {
    expect(isSsoEmailAllowed({ email: 'x@gmail.com', emailVerified: false }, [])).toBe(true);
    expect(isSsoEmailAllowed({ email: 'x@gmail.com', emailVerified: false }, undefined)).toBe(true);
  });

  it('allows a verified email in a listed domain', () => {
    expect(isSsoEmailAllowed({ email: 'A@Example.com', emailVerified: true }, ['example.com'])).toBe(
      true,
    );
  });

  it('does not treat a subdomain as listed', () => {
    expect(
      isSsoEmailAllowed({ email: 'a@sub.example.com', emailVerified: true }, ['example.com']),
    ).toBe(false);
  });

  it('refuses an unverified email even in a listed domain', () => {
    expect(isSsoEmailAllowed({ email: 'a@example.com', emailVerified: false }, ['example.com'])).toBe(
      false,
    );
  });

  it('refuses an identity without an email', () => {
    expect(isSsoEmailAllowed({ email: null, emailVerified: true }, ['example.com'])).toBe(false);
    expect(isSsoEmailAllowed(null, ['example.com'])).toBe(false);
  });

  it('exposes the login error codes', () => {
    expect(EMAIL_DOMAIN_NOT_ALLOWED_CODE).toBe('email_domain_not_allowed');
    expect(EMAIL_NOT_VERIFIED_CODE).toBe('email_not_verified');
  });
});

describe('getSsoEmailRefusal', () => {
  it('returns null while the list is empty or for a verified email in a listed domain', () => {
    expect(getSsoEmailRefusal({ email: 'a@gmail.com', emailVerified: false }, [])).toBeNull();
    expect(
      getSsoEmailRefusal({ email: 'a@example.com', emailVerified: true }, ['example.com']),
    ).toBeNull();
  });

  it('reports an unverified email in a listed domain as not verified', () => {
    expect(
      getSsoEmailRefusal({ email: 'a@example.com', emailVerified: false }, ['example.com']),
    ).toBe('email_not_verified');
  });

  it('reports a domain outside the list as not allowed, verified or not', () => {
    expect(
      getSsoEmailRefusal({ email: 'a@gmail.com', emailVerified: true }, ['example.com']),
    ).toBe('email_domain_not_allowed');
    expect(
      getSsoEmailRefusal({ email: 'a@gmail.com', emailVerified: false }, ['example.com']),
    ).toBe('email_domain_not_allowed');
  });

  it('reports a missing identity or email as not allowed', () => {
    expect(getSsoEmailRefusal({ email: null, emailVerified: false }, ['example.com'])).toBe(
      'email_domain_not_allowed',
    );
    expect(getSsoEmailRefusal(null, ['example.com'])).toBe('email_domain_not_allowed');
  });
});
