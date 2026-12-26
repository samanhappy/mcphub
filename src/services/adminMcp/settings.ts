import defaultConfig from '../../config/index.js';
import type { SystemConfig } from '../../types/index.js';
import { isHostedModeEnabled } from '../hostedMode.js';

/** Environment override for `systemConfig.adminMcp.enabled` (ADR 0007 §3). */
export const ADMIN_MCP_ENV = 'MCPHUB_ADMIN_MCP';

/** Route path of the endpoint, relative to the base path. */
export const ADMIN_MCP_PATH = '/mcp-admin';

export interface ResolvedAdminMcpSettings {
  /** Whether the endpoint answers at all. */
  enabled: boolean;
  /** Whether only read tools are listed and callable. */
  readOnly: boolean;
  /** Set when `MCPHUB_ADMIN_MCP` decides `enabled`, so the dashboard can show it. */
  envOverridden: boolean;
  /** Hosted mode never serves the endpoint, whatever the configuration says. */
  hosted: boolean;
}

const parseEnvBoolean = (value: string | undefined): boolean | undefined => {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
};

export const resolveAdminMcpSettings = (
  systemConfig?: SystemConfig | null,
): ResolvedAdminMcpSettings => {
  const envEnabled = parseEnvBoolean(process.env[ADMIN_MCP_ENV]);
  const hosted = isHostedModeEnabled();
  const configured = systemConfig?.adminMcp;
  const enabled = !hosted && (envEnabled ?? configured?.enabled === true);
  // The server-wide READONLY switch already refuses every dashboard write, so
  // the admin endpoint can only ever be read-only under it.
  const readOnly = defaultConfig.readonly || configured?.readOnly !== false;
  return { enabled, readOnly, envOverridden: envEnabled !== undefined, hosted };
};
