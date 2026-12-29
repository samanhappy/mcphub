import { conflictingPluginNames, marketplacePluginName } from '../utils/marketplaceBase.js';
import { pluginTokenHeader } from '../services/plugins/auth.js';
import type { Request, Response } from 'express';
import { getBearerKeyDao, getGroupDao, getSystemConfigDao, getUserDao } from '../dao/DaoFactory.js';
import { buildMarketplace, marketplaceBase } from '../services/plugins/distributions/claudeHttp.js';
import { MarketplaceLimit } from '../services/plugins/snapshot.js';
import { skillsAvailable } from '../services/hostedSkillCatalog.js';
import { getDataService } from '../services/services.js';
import { getBearerTokenFromHeaders } from '../utils/bearerAuth.js';
import { isBearerKeyExpired } from '../utils/bearerKeyExpiry.js';
import { bearerKeyMatches } from '../utils/bearerKeyToken.js';
import { scheduleBearerKeyUsage } from '../utils/bearerKeyUsage.js';
import { keyHasGroupGrant } from '../utils/groupKeyScope.js';
import { resolveInstallBaseUrl } from '../utils/installBaseUrl.js';
import { isUserAccessAllowed } from '../utils/userSession.js';

export async function claudeMarketplace(req: Request, res: Response) {
  res.set('Cache-Control', 'private, no-store');
  try {
    const config = await getSystemConfigDao().get();
    const token = getBearerTokenFromHeaders(req.headers, config);
    const key =
      token &&
      config?.routing?.enableBearerAuth !== false &&
      (await getBearerKeyDao().findEnabled()).find(
        (k) => k.enabled && !isBearerKeyExpired(k) && bearerKeyMatches(k, token),
      );
    if (!key) return res.sendStatus(401);
    const user =
      key.kind === 'user' && key.owner ? await getUserDao().findByUsername(key.owner) : undefined;
    if (key.kind === 'user' && !(await isUserAccessAllowed(user))) return res.sendStatus(401);
    if (
      key.accessType !== 'groups' &&
      key.accessType !== 'all' &&
      !(key.kind !== 'user' && key.accessType === 'custom' && key.allowedGroups?.length)
    )
      return res.sendStatus(403);
    const base = marketplaceBase(resolveInstallBaseUrl(config));
    if (!base || !skillsAvailable()) return res.sendStatus(503);
    const { id, digest } = req.params;
    if (id && !/^[a-f0-9]{64}$/.test(digest)) return res.sendStatus(404);
    // Directory visibility and publication grants are both required. A system key has no user.
    const visible = (await getGroupDao().findAll()).filter(
      (group) =>
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(group.id) &&
        keyHasGroupGrant(key, group) &&
        (user ? getDataService().filterData([group], user).length : group.visibility === 'public'),
    );
    // A direct download must still have an unambiguous entry in this caller's catalog.
    const groups = id ? visible.filter((group) => group.id === id) : visible;
    if (
      id &&
      (!groups.length || conflictingPluginNames(visible).has(marketplacePluginName(groups[0])))
    )
      return res.sendStatus(404);
    scheduleBearerKeyUsage(key.id);
    const result = buildMarketplace(groups, base, pluginTokenHeader(config), digest);
    if (!result) return res.sendStatus(404);
    if (Buffer.isBuffer(result)) return res.type('application/zip').send(result);
    return res.json(result);
  } catch (error) {
    return res.sendStatus(error instanceof MarketplaceLimit ? 413 : 500);
  }
}
