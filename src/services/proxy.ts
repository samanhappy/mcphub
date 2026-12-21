/**
 * HTTP/HTTPS proxy configuration utilities for MCP client transports.
 *
 * This module provides utilities to configure HTTP and HTTPS proxies when
 * connecting to MCP servers. Proxies are configured by providing a custom
 * fetch implementation that uses Node.js http/https agents with proxy support.
 *
 */
import { FetchLike } from '@modelcontextprotocol/server';

export const isSkillImportProxy = (value: unknown): value is string => {
  if (value === 'direct' || value === 'server') return true;
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    !/^https?:\/\/[^/\\\s]+\/?$/i.test(value)
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.pathname === '/' && !url.search && !url.hash;
  } catch {
    return false;
  }
};

/** Configuration options for HTTP/HTTPS proxy settings. */
export interface ProxyConfig {
  /**
   * HTTP proxy URL (e.g., 'http://proxy.example.com:8080')
   * Can include authentication: 'http://user:pass@proxy.example.com:8080'
   */
  httpProxy?: string;

  /**
   * HTTPS proxy URL (e.g., 'https://proxy.example.com:8443')
   * Can include authentication: 'https://user:pass@proxy.example.com:8443'
   */
  httpsProxy?: string;

  /**
   * Comma-separated list of hosts that should bypass the proxy
   * (e.g., 'localhost,127.0.0.1,.example.com')
   */
  noProxy?: string;
}

/**
 * Creates a fetch function that uses the specified proxy configuration.
 *
 * This function returns a fetch implementation that routes requests through
 * the configured HTTP/HTTPS proxies using undici's ProxyAgent.
 *
 * Note: This function requires the 'undici' package to be installed.
 * Install it with: npm install undici
 *
 * @param config - Proxy configuration options
 * @returns A fetch-compatible function configured to use the specified proxies
 *
 */
export function createFetchWithProxy(
  config: ProxyConfig,
  baseFetch: typeof fetch = fetch,
): FetchLike {
  // If no proxy is configured, return the default fetch
  if (!config.httpProxy && !config.httpsProxy) {
    return baseFetch as FetchLike;
  }

  // Parse no_proxy list
  const noProxyList = parseNoProxy(config.noProxy);

  return (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let targetUrl: URL;
    let fetchInput: string | URL | Request;

    if (url instanceof Request) {
      targetUrl = new URL(url.url);
      fetchInput = url;
    } else if (typeof url === 'string') {
      targetUrl = new URL(url);
      fetchInput = url;
    } else {
      targetUrl = url;
      fetchInput = url;
    }

    // A caller enforcing connection-time DNS validation supplies its dispatcher.
    // Do not replace it with a proxy that resolves the target independently.
    if (init && 'dispatcher' in init) return baseFetch(fetchInput, init);

    // Check if host should bypass proxy
    if (shouldBypassProxy(targetUrl.hostname, noProxyList)) {
      return baseFetch(fetchInput, init);
    }

    // Determine which proxy to use based on protocol
    const proxyUrl = targetUrl.protocol === 'https:' ? config.httpsProxy : config.httpProxy;

    if (!proxyUrl) {
      // No proxy configured for this protocol
      return baseFetch(fetchInput, init);
    }

    // Use undici for proxy support if available
    try {
      // Dynamic import - undici is an optional peer dependency
      const undici = await import('undici' as any);
      const ProxyAgent = (undici as any).ProxyAgent;
      const dispatcher = new ProxyAgent(proxyUrl);

      return baseFetch(fetchInput, {
        ...init,
        // @ts-expect-error - dispatcher is undici-specific
        dispatcher,
      });
    } catch (error) {
      // undici not available - throw error requiring installation
      throw new Error(
        'Proxy support requires the "undici" package. ' +
          'Install it with: npm install undici\n' +
          `Original error: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }) as FetchLike;
}

/**
 * Parses a NO_PROXY environment variable value into a list of patterns.
 */
function parseNoProxy(noProxy?: string): string[] {
  if (!noProxy) {
    return [];
  }

  return noProxy
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * Checks if a hostname should bypass the proxy based on NO_PROXY patterns.
 */
function shouldBypassProxy(hostname: string, noProxyList: string[]): boolean {
  if (noProxyList.length === 0) {
    return false;
  }

  const hostnameLower = hostname.toLowerCase();

  for (const pattern of noProxyList) {
    const patternLower = pattern.toLowerCase();

    // Exact match
    if (hostnameLower === patternLower) {
      return true;
    }

    // Domain suffix match (e.g., .example.com matches sub.example.com)
    if (patternLower.startsWith('.') && hostnameLower.endsWith(patternLower)) {
      return true;
    }

    // Domain suffix match without leading dot
    if (!patternLower.startsWith('.') && hostnameLower.endsWith('.' + patternLower)) {
      return true;
    }

    // Special case: "*" matches everything
    if (patternLower === '*') {
      return true;
    }
  }

  return false;
}

/**
 * Creates a ProxyConfig from environment variables.
 *
 * This function reads standard proxy environment variables:
 * - HTTP_PROXY, http_proxy
 * - HTTPS_PROXY, https_proxy
 * - NO_PROXY, no_proxy
 *
 * Lowercase versions take precedence over uppercase versions.
 *
 * @returns A ProxyConfig object populated from environment variables
 */
export function getProxyConfigFromEnv(env: NodeJS.ProcessEnv): ProxyConfig {
  return {
    httpProxy: env.http_proxy || env.HTTP_PROXY,
    httpsProxy: env.https_proxy || env.HTTPS_PROXY,
    noProxy: env.no_proxy || env.NO_PROXY,
  };
}

export function resolveProxyUrlForTarget(
  targetUrl: URL,
  selection: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (!isSkillImportProxy(selection)) {
    throw new Error('Invalid proxy configuration');
  }
  if (selection === 'direct') {
    return undefined;
  }
  if (selection === 'server') {
    const { httpProxy, httpsProxy, noProxy } = getProxyConfigFromEnv(env);
    if (shouldBypassProxy(targetUrl.hostname, parseNoProxy(noProxy))) {
      return undefined;
    }
    return targetUrl.protocol === 'https:' ? httpsProxy || httpProxy : httpProxy;
  }
  return selection;
}
