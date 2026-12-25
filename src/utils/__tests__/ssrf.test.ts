import { describe, expect, it, jest } from '@jest/globals';

import {
  assertSafeUrl,
  createRedirectValidatingFetch,
  isBlockedIp,
  UnsafeUrlError,
} from '../ssrf.js';

describe('isBlockedIp', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.255.255.255', 'loopback /8 upper'],
    ['10.0.0.1', 'RFC1918 10/8'],
    ['172.16.0.1', 'RFC1918 172.16/12 lower'],
    ['172.31.255.255', 'RFC1918 172.16/12 upper'],
    ['192.168.1.1', 'RFC1918 192.168/16'],
    ['169.254.169.254', 'link-local (IMDS)'],
    ['169.254.0.1', 'link-local lower'],
    ['0.0.0.0', 'unspecified'],
    ['::1', 'IPv6 loopback'],
    ['fe80::1', 'IPv6 link-local'],
    ['fc00::1', 'IPv6 ULA'],
    ['fd00::1', 'IPv6 ULA'],
    ['::', 'IPv6 unspecified'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:169.254.169.254', 'IPv4-mapped link-local'],
    ['64:ff9b::169.254.169.254', 'NAT64 well-known prefix embedding link-local'],
    ['64:ff9b::7f00:1', 'NAT64 embedding loopback'],
    ['64:ff9b:1::a9fe:a9fe', 'NAT64 local-use /48 embedding link-local'],
    ['2002:c0a8:0101::', '6to4 embedding 192.168.1.1'],
    ['2002:a9fe:a9fe::', '6to4 embedding link-local'],
    ['2002:0808:0808::', '6to4 even with public embedded IPv4 (deprecated, RFC 7526)'],
    ['2001:0:1111:2222:3333:4444:4455:5566', 'Teredo prefix 2001:0::/32'],
    ['fec0::1', 'site-local (deprecated)'],
    ['fec0:1234::1', 'site-local upper range feff::/16 boundary'],
    ['febf:ffff::1', 'link-local /10 upper boundary (fe80::/10 ends at febf)'],
  ])('blocks %s (%s)', (ip) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  it.each([
    ['8.8.8.8', 'Google DNS'],
    ['1.1.1.1', 'Cloudflare DNS'],
    ['172.32.0.1', 'just outside 172.16/12'],
    ['11.0.0.1', 'just outside 10/8'],
    ['2606:4700:4700::1111', 'Cloudflare IPv6'],
    ['2001:4860:4860::8888', 'Google IPv6 DNS (global unicast, not Teredo)'],
    ['2620:fe::fe', 'Quad9 IPv6'],
  ])('allows %s (%s)', (ip) => {
    expect(isBlockedIp(ip)).toBe(false);
  });
});

// 100.64.0.0/10 (RFC 6598 CGNAT) spans exactly 100.64.0.0 - 100.127.255.255.
// The rest of 100/8 and the adjacent 101/8 are ordinary public space.
describe('isBlockedIp CGNAT 100.64.0.0/10 boundaries', () => {
  it.each([
    ['100.64.0.0', 'CGNAT lower bound'],
    ['100.64.0.1', 'CGNAT just above lower bound'],
    ['100.100.100.100', 'CGNAT middle'],
    ['100.127.255.254', 'CGNAT just below upper bound'],
    ['100.127.255.255', 'CGNAT upper bound'],
    ['::ffff:100.64.0.1', 'IPv4-mapped CGNAT'],
  ])('blocks %s (%s)', (ip) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  it.each([
    ['99.255.255.255', 'just below 100/8'],
    ['100.0.0.1', 'public 100.0.0.0/10'],
    ['100.20.30.40', 'public (AWS)'],
    ['100.63.255.255', 'just below CGNAT'],
    ['100.128.0.0', 'just above CGNAT'],
    ['100.255.255.255', 'top of 100/8'],
    ['101.0.0.1', 'public 101/8'],
    ['101.127.255.255', 'public 101/8'],
    ['::ffff:100.20.30.40', 'IPv4-mapped public 100.x'],
  ])('allows %s (%s)', (ip) => {
    expect(isBlockedIp(ip)).toBe(false);
  });
});

const lookup = (map: Record<string, string[]>) => (host: string) =>
  Promise.resolve(map[host] ?? []);

describe('assertSafeUrl', () => {
  it('rejects non-http(s) schemes', async () => {
    await expect(assertSafeUrl('file:///etc/passwd')).rejects.toThrow(UnsafeUrlError);
    await expect(assertSafeUrl('gopher://127.0.0.1/x')).rejects.toThrow(UnsafeUrlError);
  });

  it('rejects an IP-literal loopback URL without DNS', async () => {
    await expect(assertSafeUrl('http://127.0.0.1:8181/secret')).rejects.toThrow(UnsafeUrlError);
  });

  it('rejects the cloud metadata endpoint', async () => {
    await expect(assertSafeUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(
      UnsafeUrlError,
    );
  });

  it('rejects a hostname that resolves to a privateIP', async () => {
    await expect(
      assertSafeUrl('http://internal.example/admin', {
        lookup: lookup({ 'internal.example': ['10.0.0.5'] }),
      }),
    ).rejects.toThrow(UnsafeUrlError);
  });

  it('rejects a hostname that resolves to link-local', async () => {
    await expect(
      assertSafeUrl('http://meta.example/', {
        lookup: lookup({ 'meta.example': ['169.254.169.254'] }),
      }),
    ).rejects.toThrow(UnsafeUrlError);
  });

  it('fails closed when DNS resolves nothing', async () => {
    await expect(assertSafeUrl('http://unresolvable.invalid/')).rejects.toThrow(UnsafeUrlError);
  });

  it('rejects IPv4-mapped-IPv6 loopback', async () => {
    await expect(
      assertSafeUrl('http://mapped.example/', {
        lookup: lookup({ 'mapped.example': ['::ffff:127.0.0.1'] }),
      }),
    ).rejects.toThrow(UnsafeUrlError);
  });

  it('rejects a hostname with even one blocked resolved address', async () => {
    await expect(
      assertSafeUrl('http://mixed.example/', {
        lookup: lookup({ 'mixed.example': ['8.8.8.8', '127.0.0.1'] }),
      }),
    ).rejects.toThrow(UnsafeUrlError);
  });

  it('allows a hostname that resolves only to public IPs', async () => {
    await expect(
      assertSafeUrl('https://public.example/api', {
        lookup: lookup({ 'public.example': ['93.184.216.34'] }),
      }),
    ).resolves.toBe('https://public.example/api');
  });

  it('allows an IP-literal URL in public 100.0.0.0/10 (outside CGNAT)', async () => {
    await expect(assertSafeUrl('http://100.20.30.40/')).resolves.toBe('http://100.20.30.40/');
  });

  it('rejects an IP-literal CGNAT URL', async () => {
    await expect(assertSafeUrl('http://100.64.0.1/')).rejects.toThrow(UnsafeUrlError);
  });

  it('allows a hostname resolving to public 100.x but rejects one resolving to CGNAT', async () => {
    await expect(
      assertSafeUrl('https://aws.example/api', {
        lookup: lookup({ 'aws.example': ['100.20.30.40'] }),
      }),
    ).resolves.toBe('https://aws.example/api');
    await expect(
      assertSafeUrl('https://cgnat.example/api', {
        lookup: lookup({ 'cgnat.example': ['100.127.255.255'] }),
      }),
    ).rejects.toThrow(UnsafeUrlError);
  });
});

describe('assertSafeUrl with allowInternal', () => {
  it('allows loopback when allowInternal is true', async () => {
    await expect(
      assertSafeUrl('http://127.0.0.1:8181/secret', { allowInternal: true }),
    ).resolves.toBe('http://127.0.0.1:8181/secret');
  });

  it('allows the metadata endpoint when allowInternal is true', async () => {
    await expect(
      assertSafeUrl('http://169.254.169.254/latest/meta-data/', {
        allowInternal: true,
      }),
    ).resolves.toBe('http://169.254.169.254/latest/meta-data/');
  });

  it('allows a hostname resolving to private IP when allowInternal is true', async () => {
    await expect(
      assertSafeUrl('http://internal.example/admin', {
        allowInternal: true,
        lookup: lookup({ 'internal.example': ['10.0.0.5'] }),
      }),
    ).resolves.toBe('http://internal.example/admin');
  });

  it('still rejects non-http schemes even with allowInternal', async () => {
    await expect(assertSafeUrl('file:///etc/passwd', { allowInternal: true })).rejects.toThrow(
      UnsafeUrlError,
    );
    await expect(assertSafeUrl('gopher://127.0.0.1/x', { allowInternal: true })).rejects.toThrow(
      UnsafeUrlError,
    );
  });

  it('still rejects loopback when allowInternal is false (default)', async () => {
    await expect(assertSafeUrl('http://127.0.0.1:8181/secret')).rejects.toThrow(UnsafeUrlError);
  });
});

describe('createRedirectValidatingFetch', () => {
  const makeResponse = (status: number, location?: string, body: BodyInit = ''): Response => {
    const headers = new Headers();
    if (location) headers.set('location', location);
    const nullBody = status === 204 || status === 304;
    return new Response(nullBody ? null : body, { status, headers });
  };

  it('rejects an internal initial URL without calling base fetch', async () => {
    const baseFetch = jest.fn(async () => makeResponse(200));
    const safeFetch = createRedirectValidatingFetch(baseFetch as unknown as typeof fetch, false);

    await expect(safeFetch('http://127.0.0.1:8181/secret')).rejects.toThrow(UnsafeUrlError);
    expect(baseFetch).not.toHaveBeenCalled();
  });

  it('uses the supplied DNS lookup for the initial URL and redirects', async () => {
    const lookup = jest.fn(async () => ['93.184.216.34']);
    const baseFetch = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeResponse(302, 'https://redirect.example/next') as Response)
      .mockResolvedValueOnce(makeResponse(200) as Response);
    const safeFetch = createRedirectValidatingFetch(baseFetch, false, lookup);

    await expect(safeFetch('https://client.example/start')).resolves.toMatchObject({ status: 200 });
    expect(lookup).toHaveBeenCalledWith('client.example');
    expect(lookup).toHaveBeenCalledWith('redirect.example');
  });

  it('returns the response directly for a non-redirect (2xx)', async () => {
    const baseFetch = jest.fn(async () => makeResponse(200));
    const safeFetch = createRedirectValidatingFetch(baseFetch as unknown as typeof fetch, false);
    const res = await safeFetch('http://8.8.8.8/api');
    expect(res.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  it('follows a redirect to a safe Location and returns the final response', async () => {
    const baseFetch = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeResponse(302, 'http://8.8.8.8/next') as Response)
      .mockResolvedValueOnce(makeResponse(200, undefined, 'done') as Response);
    const safeFetch = createRedirectValidatingFetch(baseFetch, false);
    const res = await safeFetch('http://8.8.8.8/start');
    expect(res.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(2);
    expect(baseFetch).toHaveBeenNthCalledWith(
      1,
      'http://8.8.8.8/start',
      expect.objectContaining({ redirect: 'manual' }),
    );
    expect(baseFetch).toHaveBeenNthCalledWith(
      2,
      'http://8.8.8.8/next',
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('rejects a redirect to an internal IP Location without following', async () => {
    const baseFetch = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeResponse(302, 'http://127.0.0.1:8181/secret') as Response);
    const safeFetch = createRedirectValidatingFetch(baseFetch, false);
    await expect(safeFetch('http://8.8.8.8/start')).rejects.toThrow(UnsafeUrlError);
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  it('allows a redirect to an internal IP when allowInternal is true', async () => {
    const baseFetch = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeResponse(302, 'http://127.0.0.1:8181/secret') as Response)
      .mockResolvedValueOnce(makeResponse(200, undefined, 'internal') as Response);
    const safeFetch = createRedirectValidatingFetch(baseFetch, true);
    const res = await safeFetch('http://8.8.8.8/start');
    expect(res.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(2);
  });

  it('rejects the metadata endpoint on redirect', async () => {
    const baseFetch = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        makeResponse(302, 'http://169.254.169.254/latest/meta-data/') as Response,
      );
    const safeFetch = createRedirectValidatingFetch(baseFetch, false);
    await expect(safeFetch('http://8.8.8.8/start')).rejects.toThrow(UnsafeUrlError);
  });

  it('rejects after too many redirects (>5 hops)', async () => {
    const baseFetch = jest
      .fn<typeof fetch>()
      .mockImplementation(async (url: URL | RequestInfo) =>
        makeResponse(302, `${url.toString()}/x`),
      );
    const safeFetch = createRedirectValidatingFetch(baseFetch, false);
    await expect(safeFetch('http://8.8.8.8/loop')).rejects.toThrow(UnsafeUrlError);
    expect(baseFetch).toHaveBeenCalledTimes(6);
  });

  it('returns the response when a 3xx has no Location header', async () => {
    const baseFetch = jest.fn<typeof fetch>().mockResolvedValueOnce(makeResponse(302) as Response);
    const safeFetch = createRedirectValidatingFetch(baseFetch, false);
    const res = await safeFetch('http://8.8.8.8/start');
    expect(res.status).toBe(302);
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  it('resolves a relative Location against the current URL', async () => {
    const baseFetch = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeResponse(302, '/next') as Response)
      .mockResolvedValueOnce(makeResponse(200, undefined, 'done') as Response);
    const safeFetch = createRedirectValidatingFetch(baseFetch, false);
    const res = await safeFetch('http://8.8.8.8/start');
    expect(res.status).toBe(200);
    expect(baseFetch).toHaveBeenNthCalledWith(2, 'http://8.8.8.8/next', expect.anything());
  });

  it('does not treat 304 Not Modified as a redirect', async () => {
    const baseFetch = jest.fn<typeof fetch>().mockResolvedValueOnce(makeResponse(304) as Response);
    const safeFetch = createRedirectValidatingFetch(baseFetch, false);
    const res = await safeFetch('http://8.8.8.8/start');
    expect(res.status).toBe(304);
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  it('strips sensitive auth headers on cross-origin redirects while preserving them same-origin', async () => {
    const lookup = jest.fn(async () => ['93.184.216.34']);
    const baseFetch = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeResponse(302, 'https://api.example/v2') as Response)
      .mockResolvedValueOnce(makeResponse(302, 'https://other.example/target') as Response)
      .mockResolvedValueOnce(makeResponse(200, undefined, 'ok') as Response);
    const safeFetch = createRedirectValidatingFetch(baseFetch, false, lookup);

    const res = await safeFetch('https://api.example/v1', {
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'session=abc',
        'Proxy-Authorization': 'Basic c2VjcmV0',
        Accept: 'application/json',
      },
    });
    expect(res.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(3);

    // Same-origin redirect keeps auth headers
    const sameOriginHeaders = new Headers(baseFetch.mock.calls[1][1]?.headers);
    expect(sameOriginHeaders.get('authorization')).toBe('Bearer secret-token');
    expect(sameOriginHeaders.get('cookie')).toBe('session=abc');

    // Cross-origin redirect strips sensitive auth headers but keeps non-sensitive ones
    const crossOriginHeaders = new Headers(baseFetch.mock.calls[2][1]?.headers);
    expect(crossOriginHeaders.get('authorization')).toBeNull();
    expect(crossOriginHeaders.get('cookie')).toBeNull();
    expect(crossOriginHeaders.get('proxy-authorization')).toBeNull();
    expect(crossOriginHeaders.get('accept')).toBe('application/json');
  });

  it('throws UnsafeUrlError on malformed redirect Location headers', async () => {
    const baseFetch = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeResponse(302, 'http://[::1') as Response);
    const safeFetch = createRedirectValidatingFetch(baseFetch, false);

    await expect(safeFetch('http://8.8.8.8/start')).rejects.toThrow(UnsafeUrlError);
  });

  it('blocks IPv4 multicast and reserved/broadcast addresses', async () => {
    for (const addr of [
      'http://224.0.0.1/',
      'http://239.255.255.255/',
      'http://240.0.0.1/',
      'http://255.255.255.255/',
      'http://[::ffff:224.0.0.1]/',
      'http://[::ffff:255.255.255.255]/',
    ]) {
      await expect(assertSafeUrl(addr)).rejects.toThrow(UnsafeUrlError);
    }
  });
});

describe('connection-time SSRF protection', () => {
  it('supplies a guarded dispatcher to the actual fetch', async () => {
    const baseFetch = jest.fn<typeof fetch>().mockResolvedValue(new Response('ok'));
    await createRedirectValidatingFetch(baseFetch, false)('https://8.8.8.8/mcp');
    expect(baseFetch).toHaveBeenCalledWith(
      'https://8.8.8.8/mcp',
      expect.objectContaining({ dispatcher: expect.any(Object) }),
    );
  });
});
