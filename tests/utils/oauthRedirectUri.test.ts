import { ServerConfig } from '../../src/types/index.js';
import {
  buildRedirectUriFromBase,
  DEFAULT_OAUTH_REDIRECT_URI,
  resolvePreferredRedirectUris,
  sanitizeRedirectUri,
} from '../../src/utils/oauthRedirectUri.js';

const callback = 'https://public.example.com/oauth/callback';
const systemBase = 'http://internal.example.com/mcphub';

describe('resolvePreferredRedirectUris', () => {
  it.each<{
    name: string;
    oauth?: ServerConfig['oauth'];
    base?: string;
    expected: string[];
  }>([
    {
      name: 'explicit callback',
      oauth: { redirectUri: callback },
      base: systemBase,
      expected: [callback],
    },
    {
      name: 'metadata callbacks',
      oauth: { dynamicRegistration: { metadata: { redirect_uris: [callback] } } },
      base: systemBase,
      expected: [callback],
    },
    {
      name: 'normalized and deduplicated callbacks',
      oauth: {
        redirectUri: `${callback}?server=test`,
        dynamicRegistration: {
          metadata: { redirect_uris: [callback, 'invalid', `${callback}?other=1`] },
        },
      },
      base: systemBase,
      expected: [callback, `${callback}?other=1`],
    },
    {
      name: 'query values kept as written',
      oauth: { redirectUri: `${callback}?next=/home&scope=a:b` },
      base: systemBase,
      expected: [`${callback}?next=/home&scope=a:b`],
    },
    {
      name: 'only the server parameter removed',
      oauth: { redirectUri: `${callback}?next=/home&server=test` },
      base: systemBase,
      expected: [`${callback}?next=/home`],
    },
    { name: 'system fallback', base: systemBase, expected: [`${systemBase}/oauth/callback`] },
    {
      name: 'invalid explicit callbacks',
      oauth: { redirectUri: 'invalid', dynamicRegistration: { metadata: { redirect_uris: [] } } },
      base: systemBase,
      expected: [`${systemBase}/oauth/callback`],
    },
    {
      name: 'skips non-string metadata entries and preserves valid callbacks',
      oauth: {
        redirectUri: callback,
        dynamicRegistration: {
          metadata: {
            redirect_uris: [
              42 as unknown as string,
              null as unknown as string,
              'https://hub.example/oauth/callback',
            ],
          },
        },
      },
      base: systemBase,
      expected: [callback, 'https://hub.example/oauth/callback'],
    },
    {
      name: 'skips non-string metadata entries when no explicit redirectUri is set',
      oauth: {
        dynamicRegistration: {
          metadata: {
            redirect_uris: [42 as unknown as string, 'https://hub.example/oauth/callback'],
          },
        },
      },
      base: systemBase,
      expected: ['https://hub.example/oauth/callback'],
    },
    { name: 'localhost fallback', expected: [DEFAULT_OAUTH_REDIRECT_URI] },
  ])('$name', ({ oauth, base, expected }) => {
    expect(resolvePreferredRedirectUris({ oauth }, base)).toEqual(expected);
  });
});

describe('sanitizeRedirectUri', () => {
  it('rejects non-HTTP(S) schemes', () => {
    expect(sanitizeRedirectUri('javascript:alert(1)')).toBeNull();
    expect(sanitizeRedirectUri('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeRedirectUri('ftp://example.com/oauth/callback')).toBeNull();
    expect(sanitizeRedirectUri('file:///etc/passwd')).toBeNull();
  });

  it('rejects redirect URIs with fragments per RFC 6749 section 3.1.2', () => {
    expect(sanitizeRedirectUri('https://example.com/oauth/callback#frag')).toBeNull();
    expect(sanitizeRedirectUri('https://example.com/oauth/callback?next=/home#')).toBeNull();
  });

  it('returns null for non-string inputs without throwing', () => {
    expect(sanitizeRedirectUri(42 as unknown as string)).toBeNull();
    expect(sanitizeRedirectUri({} as unknown as string)).toBeNull();
  });

  it('trims surrounding whitespace on valid HTTP(S) redirect URIs', () => {
    expect(sanitizeRedirectUri('  https://example.com/oauth/callback?server=foo&next=/home  ')).toBe(
      'https://example.com/oauth/callback?next=/home',
    );
  });
});

describe('buildRedirectUriFromBase', () => {
  it('preserves base subpaths when query strings or fragments are present', () => {
    expect(buildRedirectUriFromBase('https://hub.example.com/mcphub?foo=bar')).toBe(
      'https://hub.example.com/mcphub/oauth/callback',
    );
    expect(buildRedirectUriFromBase('https://hub.example.com/mcphub#section')).toBe(
      'https://hub.example.com/mcphub/oauth/callback',
    );
    expect(buildRedirectUriFromBase('https://hub.example.com/mcphub/?foo=bar#top')).toBe(
      'https://hub.example.com/mcphub/oauth/callback',
    );
  });

  it('rejects non-HTTP(S) base URLs', () => {
    expect(buildRedirectUriFromBase('javascript:alert(1)')).toBeNull();
    expect(buildRedirectUriFromBase('ftp://hub.example.com/mcphub')).toBeNull();
  });
});
