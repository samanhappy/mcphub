import { recordAuditEvent } from '../services/auditService.js';
import {
  changeTarget,
  publicTarget,
  readTarget,
  validGroupId,
} from '../services/plugins/gitTarget.js';
import {
  GitBranchExists,
  GitConflict,
  InvalidTarget,
} from '../services/plugins/publishers/git.js';
import { UnsafeUrlError } from '../utils/ssrf.js';
import type { Request, Response } from 'express';
import { getGroupDao, getSystemConfigDao } from '../dao/DaoFactory.js';
import { skillsAvailable } from '../services/hostedSkillCatalog.js';
import { buildPluginArchive } from '../services/plugins/archive.js';
import { buildGitMarketplace, InvalidGitPath } from '../services/plugins/distributions/git.js';
import { buildPluginSnapshots, MarketplaceLimit } from '../services/plugins/snapshot.js';
import { resolveBearerAuthHeaderName } from '../utils/bearerAuth.js';
import { resolveInstallBaseUrl } from '../utils/installBaseUrl.js';
import { marketplaceBase, marketplacePluginName } from '../utils/marketplaceBase.js';

type Action = 'export' | 'read' | 'save' | 'publish' | 'delete';
export const gitMarketplace = (action: Action) => async (req: Request, res: Response) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const { id } = req.params;
    if (!validGroupId(id)) return res.sendStatus(404);
    const group = await getGroupDao().findById(id);
    if (!group || group.id !== id) return res.sendStatus(404);
    if (!skillsAvailable()) return res.sendStatus(503);
    if (action === 'read')
      return res.json({ success: true, data: publicTarget(readTarget(group.id)) });
    const update = async (
      op: 'save' | 'delete' | 'publish',
      files?: ReadonlyMap<string, Buffer>,
    ) => {
      // Audit after validation but before writes that the database cannot roll back.
      const audit = () =>
        recordAuditEvent(req, {
          action: 'group.marketplace.' + op,
          targetType: 'group',
          targetId: id,
        });
      const data = await changeTarget(group.id, op, req.body ?? {}, audit, files);
      return res.json({ success: true, data });
    };
    if (action === 'delete' || action === 'save') return await update(action);
    const config = await getSystemConfigDao().get();
    const base = marketplaceBase(resolveInstallBaseUrl(config));
    if (!base || config?.routing?.enableBearerAuth === false) return res.sendStatus(503);
    const [snapshot] = buildPluginSnapshots([group], base);
    if (
      !snapshot ||
      (await getGroupDao().findAll()).some(
        (other) => other.id !== id && marketplacePluginName(other) === snapshot.name,
      )
    )
      return res.status(409).json({ success: false, code: 'pluginName' });
    const files = buildGitMarketplace(snapshot, resolveBearerAuthHeaderName(config));
    if (action === 'publish') return await update(action, files);
    return res.attachment('mcphub-' + snapshot.name + '.zip').send(buildPluginArchive(files).zip);
  } catch (error) {
    // Never forward Git stderr or credentials.
    if (error instanceof GitBranchExists)
      return res.status(409).json({ success: false, code: 'branchExists' });
    if (error instanceof GitConflict)
      return res.status(409).json({ success: false, code: 'conflict' });
    if (error instanceof InvalidTarget || error instanceof UnsafeUrlError)
      return res.status(400).json({ success: false, code: 'invalid' });
    if (error instanceof InvalidGitPath) return res.sendStatus(422);
    return res.sendStatus(error instanceof MarketplaceLimit ? 413 : 500);
  }
};

export const exportGitMarketplace = gitMarketplace('export');
