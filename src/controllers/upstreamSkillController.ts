import type { Request, Response } from 'express';
import { getServerByName, getServersInfo } from '../services/mcpService.js';
import { getDataService } from '../services/services.js';
import { UserContextService } from '../services/userContextService.js';
import { canProxySkills } from '../services/upstreamSkills.js';
import {
  accessibleUpstreamSkills,
  previewUpstreamSkillFile,
} from '../services/upstreamSkillCatalog.js';
import type { IUser } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { summarizeErrorForLogging } from '../utils/serialization.js';

const getRequestUser = (req: Request): IUser | undefined =>
  (req as Request & { user?: IUser }).user ??
  UserContextService.getInstance().getCurrentUser() ??
  undefined;

const failure = (res: Response, status: number, message: string) =>
  res.status(status).json({ success: false, message });

/** Whether this user may see the server at all, the same filter the dashboard applies. */
const visible = (info: ReturnType<typeof getServerByName>, user: IUser): boolean =>
  Boolean(info) && getDataService().filterData([info], user).length > 0;

/** Live runtime info for every server the user can see, so Skills are not listed for others. */
const visibleServerInfos = async (user: IUser) => {
  const listed = await getServersInfo(1, undefined, user);
  return listed.flatMap(({ name }) => {
    const info = getServerByName(name);
    return info && visible(info, user) ? [info] : [];
  });
};

export const listAccessibleUpstreamSkills = async (req: Request, res: Response) => {
  const user = getRequestUser(req);
  if (!user) {
    failure(res, 403, 'Authentication required');
    return;
  }
  try {
    const data = await accessibleUpstreamSkills(await visibleServerInfos(user));
    res.set('Cache-Control', 'private, no-store').json({ success: true, data });
  } catch (error) {
    logger.warn('[skills] Could not list upstream Skills:', summarizeErrorForLogging(error));
    failure(res, 500, 'Could not list upstream Skills');
  }
};

export const previewAccessibleUpstreamSkillFile = async (req: Request, res: Response) => {
  const user = getRequestUser(req);
  const { server, skill, path } = req.query;
  if (!user) {
    failure(res, 403, 'Authentication required');
    return;
  }
  if (
    typeof server !== 'string' ||
    typeof skill !== 'string' ||
    !skill.endsWith('/SKILL.md') ||
    typeof path !== 'string'
  ) {
    failure(res, 400, 'Provide a server, a Skill URI and a file path');
    return;
  }
  const info = getServerByName(server);
  // An unreadable Skill and an unknown server answer the same way, so the page cannot probe.
  if (!info || !canProxySkills(info.config) || !visible(info, user)) {
    failure(res, 404, 'Skill file not found');
    return;
  }
  try {
    const data = await previewUpstreamSkillFile(info, skill, path);
    res.set('Cache-Control', 'private, no-store').json({ success: true, data });
  } catch (error) {
    logger.debug(
      '[skills] Could not preview upstream Skill file:',
      summarizeErrorForLogging(error),
    );
    failure(res, 404, 'Skill file not found');
  }
};
