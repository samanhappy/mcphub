import { resolveCorsOrigin } from './corsOrigin.js';

describe('resolveCorsOrigin', () => {
  it('denies requests without an Origin header', () => {
    expect(resolveCorsOrigin(undefined, 'mcphub.local:3000', undefined)).toBe(false);
  });

  it('reflects origins listed in ALLOWED_ORIGINS', () => {
    const env = 'https://app.example.com, https://admin.example.com';
    expect(resolveCorsOrigin('https://admin.example.com', 'other.host', env)).toBe(
      'https://admin.example.com',
    );
    expect(resolveCorsOrigin('https://evil.example.net', 'other.host', env)).toBe(false);
  });

  it('allows same-host origins without explicit configuration', () => {
    expect(resolveCorsOrigin('http://localhost:3000', 'localhost:3000', undefined)).toBe(
      'http://localhost:3000',
    );
  });

  it('matches the Host header case-insensitively and without the default port', () => {
    expect(resolveCorsOrigin('https://mcphub.example.com', 'MCPHub.Example.com', undefined)).toBe(
      'https://mcphub.example.com',
    );
    expect(
      resolveCorsOrigin('https://mcphub.example.com', 'mcphub.example.com:443', undefined),
    ).toBe('https://mcphub.example.com');
    expect(resolveCorsOrigin('http://mcphub.example.com', 'mcphub.example.com:80', undefined)).toBe(
      'http://mcphub.example.com',
    );
  });

  it('still rejects a same-name host on a different port', () => {
    expect(
      resolveCorsOrigin('http://mcphub.example.com', 'mcphub.example.com:443', undefined),
    ).toBe(false);
    expect(
      resolveCorsOrigin('https://mcphub.example.com', 'mcphub.example.com:8443', undefined),
    ).toBe(false);
  });

  it('rejects cross-host origins without configuration', () => {
    expect(resolveCorsOrigin('http://evil.example.net', 'mcphub.local:3000', undefined)).toBe(
      false,
    );
  });

  it('handles malformed origins safely', () => {
    expect(resolveCorsOrigin('not-a-url', 'localhost:3000', undefined)).toBe(false);
  });

  it('rejects non-HTTP(S) schemes, credentials, and paths in Origin or malformed Host headers', () => {
    for (const badOrigin of [
      'ftp://mcphub.example.com',
      'custom://mcphub.example.com',
      'https://evil@mcphub.example.com',
      'https://user:pass@mcphub.example.com',
      'https://mcphub.example.com/path',
      'https://mcphub.example.com/.',
      'https://mcphub.example.com?query=1',
      'https://mcphub.example.com?',
      'https://mcphub.example.com#frag',
      'https://mcphub.example.com#',
      'https://@mcphub.example.com',
      'https://mcphub.example.com:',
      'https://mcphub.example.com/',
    ]) {
      expect(resolveCorsOrigin(badOrigin, 'mcphub.example.com', undefined)).toBe(false);
    }

    for (const badHost of [
      'evil@mcphub.example.com',
      'mcphub.example.com/path',
      'mcphub.example.com?x=1',
      'mcphub.example.com#frag',
      'mcphub.example.com\\evil',
      'mcphub.example.com evil',
    ]) {
      expect(resolveCorsOrigin('https://mcphub.example.com', badHost, undefined)).toBe(false);
    }
  });
});
