import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { Agent } from 'undici';
import { getCachedSystemConfig } from './systemConfigCache.js';

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

export type SsrfLookup = (host: string) => Promise<string[]>;

export interface AssertSafeUrlOptions {
  // When true, skip the internal-IP blocklist (loopback / RFC1918 / link-local).
  // Use only for trusted callers (e.g. admin-owned servers) that legitimately
  // need to reach internal services.
  allowInternal?: boolean;
  lookup?: SsrfLookup;
  allowedCidrs?: string[];
  serverId?: string;
}

export function validateAllowedCidrs(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((cidr) => {
      if (typeof cidr !== 'string') return false;
      const [address, prefix] = cidr.split('/');
      const family = isIP(address);
      return (
        cidr.split('/').length === 2 &&
        family !== 0 &&
        /^(0|[1-9]\d*)$/.test(prefix) &&
        Number(prefix) <= (family === 4 ? 32 : 128)
      );
    })
  );
}

export function validateFakeIpExceptions(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((rule) => {
      if (
        !rule ||
        typeof rule.serverId !== 'string' ||
        !rule.serverId.trim() ||
        typeof rule.hostname !== 'string'
      )
        return false;
      const host = rule.hostname;
      return (
        host.length <= 253 &&
        host === host.toLowerCase() &&
        isIP(host) === 0 &&
        host.includes('.') &&
        host
          .split('.')
          .every((label: string) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
      );
    })
  );
}

function allowsFakeIp(ip: string, hostname?: string, serverId?: string): boolean {
  if (!hostname || !serverId || isIP(hostname) || isIP(ip) !== 4) return false;
  const n = ipv4ToInt(ip);
  if (n < 0xc6120000 || n > 0xc613ffff) return false;
  const rules = getCachedSystemConfig()?.network?.fakeIpExceptions;
  return (
    validateFakeIpExceptions(rules) &&
    rules!.some((rule) => rule.serverId === serverId && rule.hostname === hostname.toLowerCase())
  );
}

// Read on each request/socket lookup so removing a range also affects existing clients.
function isDisallowedIp(
  ip: string,
  allowedCidrs?: string[],
  hostname?: string,
  serverId?: string,
): boolean {
  if (!isIP(ip)) return true;
  if (!isBlockedIp(ip) || allowsFakeIp(ip, hostname, serverId)) return false;
  const cidrs = allowedCidrs ?? getCachedSystemConfig()?.network?.allowedCidrs ?? [];
  if (!validateAllowedCidrs(cidrs)) return true;
  const blockList = new BlockList();
  for (const cidr of cidrs) {
    const [address, prefix] = cidr.split('/');
    blockList.addSubnet(address, Number(prefix), isIP(address) === 4 ? 'ipv4' : 'ipv6');
  }
  return !blockList.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6');
}

// IPv4 blocked ranges as [start, end] inclusive 32-bit integers.
const IPV4_BLOCKED_RANGES: Array<[number, number]> = [
  [0x00000000, 0x00ffffff], // 0.0.0.0/8 unspecified
  [0x0a000000, 0x0affffff], // 10.0.0.0/8 RFC1918
  [0x64400000, 0x647fffff], // 100.64.0.0/10 CGNAT (100.64.0.0 - 100.127.255.255)
  [0x7f000000, 0x7fffffff], // 127.0.0.0/8 loopback
  [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 link-local (IMDS)
  [0xac100000, 0xac1fffff], // 172.16.0.0/12 RFC1918
  [0xc0000000, 0xc00000ff], // 192.0.0.0/24 IETF protocol assignments
  [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16 RFC1918
  [0xc6120000, 0xc613ffff], // 198.18.0.0/15 benchmarking
  [0xe0000000, 0xefffffff], // 224.0.0.0/4 multicast
  [0xf0000000, 0xffffffff], // 240.0.0.0/4 reserved / broadcast
];

function ipv4ToInt(ip: string): number {
  const [a, b, c, d] = ip.split('.').map(Number);
  return (((a * 256 + b) * 256 + c) * 256 + d) >>> 0;
}

function isBlockedIpv4Number(n: number): boolean {
  for (const [start, end] of IPV4_BLOCKED_RANGES) {
    if (n >= start && n <= end) return true;
  }
  return false;
}

// Expand an IPv6 textual form (including an embedded IPv4 tail) into 8 hex groups.
function expandIpv6(addr: string): string[] {
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    const v4 = addr.slice(lastColon + 1);
    const [a, b, c, d] = v4.split('.').map(Number);
    const hi = ((a << 8) | b) >>> 0;
    const lo = ((c << 8) | d) >>> 0;
    addr = `${addr.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }

  if (addr.includes('::')) {
    const [head, tail] = addr.split('::');
    const headParts = head ? head.split(':') : [];
    const tailParts = tail ? tail.split(':') : [];
    const missing = 8 - headParts.length - tailParts.length;
    return [...headParts, ...Array(Math.max(0, missing)).fill('0'), ...tailParts];
  }
  return addr.split(':');
}

function ipv6ToBigInt(addr: string): bigint {
  const groups = expandIpv6(addr);
  let result = 0n;
  for (const g of groups) {
    result = (result << 16n) | BigInt(parseInt(g || '0', 16));
  }
  return result;
}

function isBlockedIpv6(big: bigint): boolean {
  if (big === 0n || big === 1n) return true; // ::, ::1
  const top10 = big >> 118n;
  if (top10 === 0x3fan) return true; // fe80::/10 link-local
  if (top10 === 0x3fbn) return true; // fec0::/10 site-local (deprecated)
  if (big >> 120n === 0xffn) return true; // ff00::/8 multicast — never a valid dial target
  const top16 = big >> 112n;
  if (top16 === 0x2002n) return true; // 2002::/16 6to4 transition (deprecated, RFC 7526)
  if (top16 === 0x64ffn && big >> 80n === 0x64ff9b1n) return true; // 64:ff9b:1::/48 local-use NAT64
  const top32 = big >> 96n;
  if (top32 === 0x20010000n) return true; // 2001:0::/32 Teredo transition
  if (top32 === 0x64ff9bn) return true; // 64:ff9b::/96 NAT64 well-known prefix
  if (big >> 121n === 0x7en) return true; // fc00::/7 unique-local
  if (big >> 32n === 0xffffn) return isBlockedIpv4Number(Number(big & 0xffffffffn)); // ::ffff:a.b.c.d
  if (big < 0x100000000n) return isBlockedIpv4Number(Number(big)); // ::a.b.c.d (deprecated, compatible)
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedIpv4Number(ipv4ToInt(ip));
  if (family === 6) return isBlockedIpv6(ipv6ToBigInt(ip));
  return true; // not an IP literal — fail closed
}

const defaultLookup: SsrfLookup = async (host) => {
  const records = await dnsLookup(host, { all: true });
  return records.map((r) => r.address);
};

/** Validate the very DNS result handed to the socket, without a second resolution. */
export const createSafeLookup =
  (
    lookup: SsrfLookup = defaultLookup,
    allowedCidrs?: string[],
    serverId?: string,
  ): LookupFunction =>
  (hostname, options, callback) => {
    void lookup(hostname)
      .then((addresses) => {
        if (
          !addresses.length ||
          addresses.some((ip) => isDisallowedIp(ip, allowedCidrs, hostname, serverId))
        ) {
          throw new UnsafeUrlError(`Blocked or empty DNS result for ${hostname}`);
        }
        const records = addresses
          .map((address) => ({ address, family: isIP(address) }))
          .filter((record) => !options.family || record.family === options.family);
        if (!records.length) throw new UnsafeUrlError(`No matching address for ${hostname}`);
        if (options.all) callback(null, records);
        else callback(null, records[0].address, records[0].family);
      })
      .catch((error: Error) => callback(error, []));
  };

const safeLookup = createSafeLookup();
const safeDispatcher = new Agent({ connect: { lookup: safeLookup } });
const publicOnlyDispatcher = new Agent({
  connect: { lookup: createSafeLookup(defaultLookup, []) },
});
const safeHttpAgent = new HttpAgent({ lookup: safeLookup });
const safeHttpsAgent = new HttpsAgent({ lookup: safeLookup });

/** Proxy-side DNS cannot enforce this boundary; guarded requests connect directly. */
export const ssrfConnectionOptions = (allowInternal: boolean) =>
  allowInternal
    ? {}
    : {
        httpAgent: safeHttpAgent,
        httpsAgent: safeHttpsAgent,
        proxy: false as const,
      };

export async function assertSafeUrl(
  rawUrl: string,
  opts: AssertSafeUrlOptions = {},
): Promise<string> {
  const { allowInternal = false, lookup = defaultLookup, allowedCidrs, serverId } = opts;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UnsafeUrlError(`Disallowed URL scheme: ${parsed.protocol}`);
  }

  if (allowInternal) {
    return parsed.href;
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0) {
    if (isDisallowedIp(host, allowedCidrs)) {
      throw new UnsafeUrlError(`Blocked target IP: ${host}`);
    }
    return parsed.href;
  }

  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new UnsafeUrlError(`Unable to resolve host: ${host}`);
  }
  if (addresses.length === 0) {
    throw new UnsafeUrlError(`No addresses resolved for host: ${host}`);
  }
  for (const addr of addresses) {
    if (isDisallowedIp(addr, allowedCidrs, host, serverId)) {
      throw new UnsafeUrlError(`Host ${host} resolves to blocked address: ${addr}`);
    }
  }

  return parsed.href;
}

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

// Wraps a fetch so HTTP redirects (3xx) are followed manually with each hop
// validated against the SSRF blocklist, instead of letting the underlying
// fetch auto-follow to an attacker-chosen internal address. Validates the
// resolved Location (absolute or relative) on every hop and caps the chain
// at maxHops to avoid redirect loops.
const CROSS_ORIGIN_SENSITIVE_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

function stripSensitiveRedirectHeaders(
  init?: RequestInit,
  extraSensitiveHeaders?: readonly string[],
): RequestInit | undefined {
  if (!init?.headers) {
    return init;
  }
  const sanitized = new Headers(init.headers);
  for (const name of CROSS_ORIGIN_SENSITIVE_HEADERS) {
    sanitized.delete(name);
  }
  if (extraSensitiveHeaders) {
    for (const name of extraSensitiveHeaders) {
      sanitized.delete(name);
    }
  }
  return { ...init, headers: sanitized };
}

export function createRedirectValidatingFetch(
  baseFetch: FetchLike,
  allowInternal: boolean,
  lookup: SsrfLookup = defaultLookup,
  allowedCidrs?: string[],
  serverId?: string,
  extraSensitiveHeaders?: readonly string[],
): FetchLike & { dispose(): Promise<void> } {
  const maxHops = 5;
  const dispatcher = allowInternal
    ? undefined
    : !serverId && lookup === defaultLookup && allowedCidrs === undefined
      ? safeDispatcher
      : !serverId && lookup === defaultLookup && allowedCidrs?.length === 0
        ? publicOnlyDispatcher
        : new Agent({ connect: { lookup: createSafeLookup(lookup, allowedCidrs, serverId) } });
  const guardedFetch: FetchLike = async (url, init) => {
    let currentUrl = typeof url === 'string' ? url : url.toString();
    let currentInit = init;
    let hops = 0;
    currentUrl = await assertSafeUrl(currentUrl, { allowInternal, lookup, allowedCidrs, serverId });
    let response = await baseFetch(currentUrl, {
      ...currentInit,
      ...(dispatcher ? { dispatcher } : {}),
      redirect: 'manual',
    });
    while (
      response.status >= 300 &&
      response.status < 400 &&
      response.status !== 304 &&
      hops < maxHops
    ) {
      const location = response.headers.get('location');
      if (!location) {
        return response;
      }
      let resolvedUrl: string;
      try {
        resolvedUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new UnsafeUrlError(`Invalid redirect Location: ${location}`);
      }
      const nextUrl = await assertSafeUrl(resolvedUrl, {
        allowInternal,
        lookup,
        allowedCidrs,
        serverId,
      });
      if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
        currentInit = stripSensitiveRedirectHeaders(currentInit, extraSensitiveHeaders);
      }
      currentUrl = nextUrl;
      hops++;
      response = await baseFetch(currentUrl, {
        ...currentInit,
        ...(dispatcher ? { dispatcher } : {}),
        redirect: 'manual',
      });
    }
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      throw new UnsafeUrlError('Too many redirects');
    }
    return response;
  };
  return Object.assign(guardedFetch, {
    async dispose() {
      if (dispatcher && dispatcher !== safeDispatcher && dispatcher !== publicOnlyDispatcher) {
        await dispatcher.destroy();
      }
    },
  });
}
