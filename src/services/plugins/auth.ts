import { DEFAULT_OAUTH_SERVER_CONFIG } from '../../constants/oauthServerDefaults.js';
import type { SystemConfig } from '../../types/index.js';
import { resolveBearerAuthHeaderName } from '../../utils/bearerAuth.js';
import { usesMarketplaceOAuth } from '../../utils/marketplaceBase.js';

// Omit static credentials so clients can discover OAuth on the first 401.
export function pluginTokenHeader(config?: SystemConfig | null): string | undefined {
  const header = resolveBearerAuthHeaderName(config);
  const oauth = { ...DEFAULT_OAUTH_SERVER_CONFIG, ...config?.oauthServer };
  return usesMarketplaceOAuth(header, oauth) ? undefined : header;
}
