import type { ServerConfig } from '../types/index.js';
import { ServerConfigValidationError } from './serverConfigValidation.js';

// Preserve the v1 preference order for legacy handshakes, including auto fallback.
export const LEGACY_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
];

/**
 * SDK v2 reports an inconclusive `server/discover` probe (5xx answer, network
 * failure, mid-probe close) as a connect error rather than an era verdict, and
 * never uses this code for an auth wall - a 401/403 probe rejection carries
 * `CLIENT_HTTP_AUTHENTICATION` / `CLIENT_HTTP_FORBIDDEN` instead. A connect that
 * failed this way may therefore be retried with the legacy handshake.
 */
export const isEraNegotiationFailure = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === 'ERA_NEGOTIATION_FAILED';

const isStdioConfig = (config: ServerConfig): boolean =>
  config.type === 'stdio' ||
  (!config.type && !config.url && Boolean(config.command || config.args?.length));

/**
 * Whether the transport and settings of a server allow its Skills to be proxied.
 * Skills are read live, so an on-demand STDIO server, which is usually stopped,
 * is excluded, as is a STDIO server pinned to the legacy protocol.
 */
export const allowsSkillsProxy = (config?: ServerConfig): boolean =>
  !!config &&
  config.proxySkills !== false &&
  (config.type === 'streamable-http' ||
    (isStdioConfig(config) &&
      config.startOnDemand !== true &&
      config.protocolNegotiation !== 'legacy'));

/** STDIO and Streamable HTTP discovery is automatic except for elicitation relays without an explicit opt-in. */
export const resolveUpstreamProtocolMode = (
  config: ServerConfig,
  legacyElicitation = false,
): 'auto' | 'legacy' => {
  // Nullable database columns use null for an omitted override.
  const mode = config.protocolNegotiation ?? undefined;
  if (mode !== undefined && mode !== 'auto' && mode !== 'legacy') {
    throw new ServerConfigValidationError('protocolNegotiation must be auto or legacy');
  }
  if (!isStdioConfig(config) && config.type !== 'streamable-http') {
    if (mode !== 'auto') return 'legacy';
    throw new ServerConfigValidationError(
      'protocolNegotiation auto requires streamable-http or stdio',
    );
  }
  return mode ?? (legacyElicitation ? 'legacy' : 'auto');
};
