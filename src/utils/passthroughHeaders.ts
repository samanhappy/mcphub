import { isHostedModeEnabled } from '../services/hostedMode.js';
import { resolveBearerAuthHeaderName, resolveForwardAuthTokenHeaderName } from './bearerAuth.js';
import { getCachedSystemConfig } from './systemConfigCache.js';

const sensitiveHeaders = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-auth-token',
  'x-api-key',
]);

/**
 * Parse a passthrough entry. Either a plain header name ("X-Tenant") or a
 * mapping "Source -> Target" that forwards the Source value under the Target name.
 */
export const parsePassthroughHeader = (entry: string): { source: string; target: string } => {
  const [source, ...rest] = entry.split('->');
  const target = rest.join('->').trim();
  const trimmedSource = source.trim();
  return { source: trimmedSource, target: rest.length > 0 ? target : trimmedSource };
};

/**
 * Return target header names whose source is a sensitive credential header,
 * so cross-origin redirect sanitization strips renamed credentials too.
 */
export const getSensitivePassthroughTargetHeaders = (entries?: string[]): string[] => {
  if (!Array.isArray(entries) || entries.length === 0) {
    return [];
  }
  const targets: string[] = [];
  for (const entry of entries) {
    const { source, target } = parsePassthroughHeader(entry);
    if (target && sensitiveHeaders.has(source.toLowerCase())) {
      targets.push(target);
    }
  }
  return targets;
};

export const isSafePassthroughHeader = (entry: string): boolean => {
  const { source, target } = parsePassthroughHeader(entry);
  const systemConfig = getCachedSystemConfig();
  if (
    !target ||
    target.toLowerCase() === resolveBearerAuthHeaderName(systemConfig).toLowerCase() ||
    target.toLowerCase() === resolveForwardAuthTokenHeaderName(systemConfig)?.toLowerCase()
  ) {
    return false;
  }
  const normalized = source.toLowerCase();
  // Hosted mode always accepts Authorization as a platform credential.
  const allowAuthorization =
    systemConfig?.routing?.allowAuthorizationPassthrough === true && !isHostedModeEnabled();
  // An opt-in must never forward the headers used for MCPHub authentication.
  return (
    Boolean(normalized) &&
    (!sensitiveHeaders.has(normalized) || (normalized === 'authorization' && allowAuthorization)) &&
    normalized !== resolveBearerAuthHeaderName(systemConfig).toLowerCase() &&
    normalized !== resolveForwardAuthTokenHeaderName(systemConfig)?.toLowerCase()
  );
};
