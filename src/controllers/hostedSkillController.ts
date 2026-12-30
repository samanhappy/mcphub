import type { Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import { getGroupDao, getSystemConfigDao, getUserDao } from '../dao/DaoFactory.js';
import { listAvailableUserGroupNames } from '../services/userGroupService.js';
import {
  isSkillVersion,
  listSkillRevisions,
  listSkillSnapshots,
  MAX_SKILL_BYTES,
  readSkillPreview,
  readSkillRevision,
  readSkillSnapshotById,
  readSkillSnapshotByName,
  removeSkill,
  restoreSkillRevision,
  saveSkillSnapshot,
  SkillInputError,
  SkillNameConflict,
  SkillRevisionNotFound,
  skillsAvailable,
  SkillVersionConflict,
  updateGroupSkillLinks,
  updateSkillPublication,
} from '../services/hostedSkillCatalog.js';
import { importSkillArchive, InvalidSkillArchiveError } from '../services/hostedSkillArchive.js';
import { scanSkillRepository } from '../services/hostedSkillRepository.js';
import {
  importRemoteSkill,
  importSkillDirectory,
  searchSkillsCatalog,
  SkillSearchError,
} from '../services/hostedSkillImport.js';
import { recordAuditEvent } from '../services/auditService.js';
import { canMutateGroup, getGroupByIdOrName } from '../services/groupService.js';
import { broadcastToolListChanged, previewGroupSkills } from '../services/mcpService.js';
import { getDataService } from '../services/services.js';
import { UserContextService } from '../services/userContextService.js';
import type { HostedSkill, SkillRevisionActor } from '../types/hostedSkill.js';
import type { IUser } from '../types/index.js';
import { validateGroupAccess } from '../utils/groupAccess.js';
import { logger } from '../utils/logger.js';
import { isGroupRouteId } from '../utils/routeGroup.js';

const failure = (res: Response, status: number, message: string) =>
  res.status(status).json({ success: false, message });

const getRequestUser = (req: Request): IUser | undefined =>
  ((req as Request & { user?: IUser }).user ??
    UserContextService.getInstance().getCurrentUser() ??
    undefined);

/** Who is making this request, for the revision history. Never includes the bearer token. */
const getRevisionActor = (req: Request): SkillRevisionActor => {
  const { user, authVia, bearerKey } = req as Request & {
    user?: IUser;
    authVia?: unknown;
    bearerKey?: { id?: unknown; name?: unknown };
  };
  const via = typeof authVia === 'string' && authVia ? authVia : bearerKey ? 'bearer' : 'jwt';
  return {
    username: user?.username?.trim() || 'admin',
    via,
    ...(via === 'bearer' && typeof bearerKey?.id === 'string' ? { keyId: bearerKey.id } : {}),
    ...(via === 'bearer' && typeof bearerKey?.name === 'string' ? { keyName: bearerKey.name } : {}),
  };
};

/** Optional `expectedVersion` from a JSON or multipart body. */
const getExpectedVersion = (req: Request): string | undefined => {
  const value: unknown = req.body?.expectedVersion;
  if (value === undefined || value === '') return undefined;
  if (!isSkillVersion(value)) throw new SkillInputError('Invalid expectedVersion');
  return value;
};

/**
 * Skill writes are serialized so the audit event recorded before a filesystem change describes
 * exactly that change. The catalog only runs on a single instance (`skillsAvailable`).
 */
let skillWriteQueue: Promise<unknown> = Promise.resolve();
const withSkillWriteLock = <T>(work: () => Promise<T>): Promise<T> => {
  const result = skillWriteQueue.then(work, work);
  skillWriteQueue = result.catch(() => undefined);
  return result;
};

type SkillAuditAction = 'skill.create' | 'skill.replace' | 'skill.restore' | 'skill.delete';

/**
 * Records the audit event before the filesystem change. In database mode the request runs in the
 * configuration transaction: when the change then fails, the response is an error and the event
 * is rolled back; when the audit write fails, the Skill is left unchanged. Without audit logging
 * this is a no-op.
 */
const auditSkillChange = (
  req: Request,
  action: SkillAuditAction,
  skill: Pick<HostedSkill, 'id' | 'name'>,
  detail: Record<string, unknown> = {},
) =>
  recordAuditEvent(req, {
    action,
    targetType: 'skill',
    targetId: skill.id,
    detail: { skillName: skill.name, ...detail },
  });

const canViewSkillForUser = (skill: HostedSkill, user?: IUser): boolean => {
  if (!user) return false;
  if (user.isAdmin) return true;
  if (!user.username) return false;
  return getDataService().filterData([skill], user).length > 0;
};

const canMutateSkill = (skill: HostedSkill, user?: IUser): boolean => {
  if (!user) return false;
  if (user.isAdmin) return true;
  if (!user.username) return false;
  return (skill.owner?.trim() || 'admin') === user.username;
};

const getVisibleGroupIds = async (user?: IUser): Promise<Set<string> | undefined> => {
  if (!user || user.isAdmin) return undefined;
  const groups = await getGroupDao().findAll();
  return new Set(
    getDataService()
      .filterData(groups, user)
      .map((group: { id: string }) => group.id),
  );
};

const presentSkill = (
  skill: HostedSkill,
  user: IUser | undefined,
  visibleGroupIds?: Set<string>,
): HostedSkill => {
  if (user?.isAdmin) return skill;
  const groupIds = visibleGroupIds
    ? skill.groupIds.filter((id) => visibleGroupIds.has(id))
    : skill.groupIds;
  if (canMutateSkill(skill, user)) {
    return { ...skill, groupIds };
  }
  const { sharedWithUsers: _users, sharedWithUserGroups: _groups, ...rest } = skill;
  return { ...rest, groupIds };
};

const isUserSkillImportAllowed = async (user?: IUser): Promise<boolean> => {
  if (!user) return false;
  if (user.isAdmin) return true;
  if (!user.username) return false;
  const systemConfig = await getSystemConfigDao().get({ failClosed: true });
  return systemConfig?.install?.allowUserSkillImport === true;
};

export const withSkillsApi =
  (handle: (req: Request, res: Response) => Promise<void> | void): RequestHandler =>
  async (req, res) => {
    if (!skillsAvailable()) {
      failure(res, 503, 'The Skills catalog is available in single-instance mode');
      return;
    }
    try {
      await handle(req, res);
    } catch (error) {
      if (error instanceof SkillNameConflict) {
        res
          .status(409)
          .json({ success: false, code: 'SKILL_NAME_CONFLICT', message: error.message });
        return;
      }
      if (error instanceof SkillVersionConflict) {
        res.status(409).json({
          success: false,
          code: 'SKILL_VERSION_CONFLICT',
          message: error.message,
          ...(error.currentVersion ? { currentVersion: error.currentVersion } : {}),
        });
        return;
      }
      if (error instanceof SkillRevisionNotFound) {
        failure(res, 404, error.message);
        return;
      }
      if (error instanceof InvalidSkillArchiveError) {
        const { t } = req as Request & {
          t?: (key: string, options: { defaultValue: string }) => string;
        };
        res.status(400).json({
          success: false,
          code: error.code,
          message:
            t?.('api.errors.invalid_skill_archive', { defaultValue: error.message }) ??
            error.message,
        });
        return;
      }
      if (error instanceof SkillInputError) {
        failure(res, 400, error.message);
        return;
      }
      if (error instanceof SkillSearchError) {
        failure(res, 502, error.message);
        return;
      }
      logger.error('Skills catalog request failed', error);
      failure(res, 500, 'Skills catalog request failed');
    }
  };

export const requireSkillImportAllowed: RequestHandler = async (req, res, next) => {
  if (!skillsAvailable()) {
    failure(res, 503, 'The Skills catalog is available in single-instance mode');
    return;
  }
  try {
    if (!(await isUserSkillImportAllowed(getRequestUser(req)))) {
      failure(res, 403, 'Skill import is disabled for non-admin users');
      return;
    }
    next();
  } catch (error) {
    logger.error('Failed to verify Skill import permission', error);
    failure(res, 500, 'Skills catalog request failed');
  }
};

const receiveSkillUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: Math.ceil((MAX_SKILL_BYTES * 4) / 3) + 1024 * 1024,
    files: 1,
    // The only text field is the optional expectedVersion hash.
    fields: 1,
    fieldSize: 128,
  },
}).fields([
  { name: 'directory', maxCount: 1 },
  { name: 'archive', maxCount: 1 },
]);

export const uploadSkillDirectory: RequestHandler = (req, res, next) => {
  if (!skillsAvailable()) {
    failure(res, 503, 'The Skills catalog is available in single-instance mode');
    return;
  }
  receiveSkillUpload(req, res, (error) => {
    if (error) {
      const field = error instanceof multer.MulterError ? error.field : undefined;
      failure(
        res,
        400,
        field === 'archive'
          ? 'Invalid or oversized Skill archive upload'
          : 'Invalid or oversized Skill directory upload',
      );
      return;
    }
    const uploaded = req.files as
      | { directory?: Express.Multer.File[]; archive?: Express.Multer.File[] }
      | undefined;
    const directory = uploaded?.directory?.[0];
    const archive = uploaded?.archive?.[0];
    if (directory && archive) {
      failure(res, 400, 'Invalid or oversized Skill directory upload');
      return;
    }
    req.file = archive ?? directory;
    next();
  });
};

export const listHostedSkills = withSkillsApi(async (req, res) => {
  const user = getRequestUser(req);
  if (!user || (!user.isAdmin && !user.username)) {
    failure(res, 403, 'Authentication required');
    return;
  }
  const visibleGroupIds = await getVisibleGroupIds(user);
  const skills = listSkillSnapshots(({ skill }) => skill)
    .filter((skill) => canViewSkillForUser(skill, user))
    .map((skill) => presentSkill(skill, user, visibleGroupIds));
  res.json({ success: true, data: skills });
});

export const previewHostedSkillFile = withSkillsApi((req, res) => {
  const user = getRequestUser(req);
  const { path } = req.query;
  if (typeof path !== 'string') throw new SkillInputError('Provide a Skill file path');
  const snapshot = readSkillSnapshotById(req.params.id);
  if (!snapshot || !canViewSkillForUser(snapshot.skill, user)) {
    failure(res, 404, 'Skill file not found');
    return;
  }
  const preview = readSkillPreview(req.params.id, path);
  if (!preview) {
    failure(res, 404, 'Skill file not found');
    return;
  }
  res.set('Cache-Control', 'private, no-store').json({ success: true, data: preview });
});

export const getHostedSkillShareCandidates = withSkillsApi(async (req, res) => {
  const user = getRequestUser(req);
  const snapshot = readSkillSnapshotById(req.params.id);
  if (!snapshot || !canMutateSkill(snapshot.skill, user)) {
    failure(res, 404, 'Skill not found');
    return;
  }
  const [users, userGroups] = await Promise.all([
    getUserDao().findAll(),
    listAvailableUserGroupNames(),
  ]);
  res.json({
    success: true,
    userGroups,
    data: users
      .map((entry) => entry.username)
      .filter((username) => username !== snapshot.skill.owner)
      .sort((a, b) => a.localeCompare(b)),
  });
});

export const discoverHostedSkills = withSkillsApi(async (req, res) => {
  if (!(await isUserSkillImportAllowed(getRequestUser(req)))) {
    failure(res, 403, 'Skill import is disabled for non-admin users');
    return;
  }
  res.json({ success: true, data: await searchSkillsCatalog(req.query.q) });
});

export const previewSkillRepository = withSkillsApi(async (req, res) => {
  const data = await scanSkillRepository(req.body?.url, req.body?.ref);
  res.json({ success: true, data });
});

export const importHostedSkill = withSkillsApi(async (req, res) => {
  const user = getRequestUser(req);
  if (!(await isUserSkillImportAllowed(user))) {
    failure(res, 403, 'Skill import is disabled for non-admin users');
    return;
  }
  const expectedVersion = getExpectedVersion(req);
  const url: unknown = req.body?.url;
  const snapshot = req.file
    ? req.file.fieldname === 'archive'
      ? importSkillArchive(req.file.buffer)
      : importSkillDirectory(req.file.buffer)
    : typeof url === 'string' && url.length <= 4096
      ? await importRemoteSkill(url)
      : undefined;
  if (!snapshot)
    throw new SkillInputError(
      'Provide a directory, zip archive, GitHub directory URL, or skills.sh Skill URL',
    );
  snapshot.skill.owner = user?.username?.trim() || 'admin';
  snapshot.skill.visibility = 'private';
  const visibleGroupIds = await getVisibleGroupIds(user);
  const { skill, replaced, revisionCreated } = await withSkillWriteLock(async () => {
    const existing = readSkillSnapshotByName(snapshot.skill.name)?.skill;
    // Uploads with identical content change no files and record no event.
    if (existing?.version !== snapshot.skill.version) {
      await auditSkillChange(
        req,
        existing ? 'skill.replace' : 'skill.create',
        existing ?? snapshot.skill,
      );
    }
    return saveSkillSnapshot(snapshot, (current) => canMutateSkill(current, user), {
      expectedVersion,
      actor: getRevisionActor(req),
    });
  });
  if (replaced && revisionCreated && skill.enabled) broadcastToolListChanged();
  res.status(replaced ? 200 : 201).json({ success: true, data: presentSkill(skill, user, visibleGroupIds) });
});

const isIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === 'string');

export const publishHostedSkill = withSkillsApi(async (req, res) => {
  const user = getRequestUser(req);
  const snapshot = readSkillSnapshotById(req.params.id);
  if (!snapshot || !canViewSkillForUser(snapshot.skill, user)) {
    failure(res, 404, 'Skill not found');
    return;
  }
  if (!canMutateSkill(snapshot.skill, user)) {
    failure(res, 403, 'Only the Skill owner or an administrator can modify this Skill');
    return;
  }
  const { enabled, global, groupIds, visibility, sharedWithUsers, sharedWithUserGroups } =
    req.body ?? {};
  if (
    typeof enabled !== 'boolean' ||
    typeof global !== 'boolean' ||
    !isIdList(groupIds)
  ) {
    throw new SkillInputError('Invalid Skill publication settings');
  }
  const accessError = validateGroupAccess({ visibility, sharedWithUsers, sharedWithUserGroups });
  if (accessError) {
    throw new SkillInputError(accessError);
  }
  if (!user?.isAdmin && global !== snapshot.skill.global) {
    failure(res, 403, 'Only administrators can publish Skills globally');
    return;
  }
  const allGroups = await getGroupDao().findAll();
  const groupById = new Map(allGroups.map((group) => [group.id, group]));
  for (const id of groupIds) {
    const group = groupById.get(id);
    if (!group) {
      throw new SkillInputError('Unknown publication group');
    }
    if (!user?.isAdmin && !canMutateGroup(group) && !snapshot.skill.groupIds.includes(id)) {
      failure(res, 403, 'You do not have permission to publish to one or more selected groups');
      return;
    }
  }
  const requestedUniqueIds = [...new Set<string>(groupIds)];
  let finalGroupIds = requestedUniqueIds;
  if (!user?.isAdmin) {
    // Preserve links on groups the Skill owner cannot mutate (e.g. linked by another group owner).
    const preservedUnmutableIds = snapshot.skill.groupIds.filter((id) => {
      const group = groupById.get(id);
      return group !== undefined && !canMutateGroup(group);
    });
    const mutableRequestedIds = requestedUniqueIds.filter((id) => {
      const group = groupById.get(id);
      return group !== undefined && canMutateGroup(group);
    });
    finalGroupIds = [...new Set<string>([...mutableRequestedIds, ...preservedUnmutableIds])];
  }
  const result = updateSkillPublication(req.params.id, {
    enabled,
    global,
    groupIds: finalGroupIds,
    ...(visibility !== undefined ? { visibility } : {}),
    ...(sharedWithUsers !== undefined ? { sharedWithUsers } : {}),
    ...(sharedWithUserGroups !== undefined ? { sharedWithUserGroups } : {}),
  });
  if (!result) {
    failure(res, 404, 'Skill not found');
    return;
  }
  if (result.publicationChanged) broadcastToolListChanged();
  const visibleGroupIds = await getVisibleGroupIds(user);
  res.json({ success: true, data: presentSkill(result.skill, user, visibleGroupIds) });
});

// Not limited to hosted Skills, so it also works where those are unavailable.
export const getGroupSkills = async (req: Request, res: Response): Promise<void> => {
  try {
    const group = await getGroupByIdOrName(req.params.id);
    if (!group) {
      failure(res, 404, 'Group not found');
      return;
    }
    // Routes resolve only UUIDs as IDs. Groups in a settings file can have others.
    const data = await previewGroupSkills(isGroupRouteId(group.id) ? group.id : group.name);
    res.json({ success: true, data });
  } catch (error) {
    logger.error('Failed to list group Skills:', error);
    failure(res, 500, 'Failed to list group Skills');
  }
};

export const updateGroupHostedSkills = withSkillsApi(async (req, res) => {
  const user = getRequestUser(req);
  const { add, remove } = req.body ?? {};
  if (!isIdList(add) || !isIdList(remove)) throw new SkillInputError('Invalid Skill link changes');
  const additions = new Set(add);
  const removals = new Set(remove);
  if (remove.some((id) => additions.has(id))) {
    throw new SkillInputError('A Skill cannot be added and removed in the same request');
  }
  const group = await getGroupDao().findById(req.params.id);
  if (!group) {
    failure(res, 404, 'Group not found');
    return;
  }
  if (!user?.isAdmin && !canMutateGroup(group)) {
    failure(res, 403, 'You do not have permission to manage Skills for this group');
    return;
  }
  const data = updateGroupSkillLinks(
    group.id,
    additions,
    removals,
    broadcastToolListChanged,
    user?.isAdmin ? undefined : (skill) => canViewSkillForUser(skill, user),
  );
  const visibleGroupIds = await getVisibleGroupIds(user);
  res.json({
    success: true,
    data: data.map((skill) => presentSkill(skill, user, visibleGroupIds)),
  });
});

export const deleteHostedSkill = withSkillsApi(async (req, res) => {
  const user = getRequestUser(req);
  const snapshot = readSkillSnapshotById(req.params.id);
  if (!snapshot || !canViewSkillForUser(snapshot.skill, user)) {
    failure(res, 404, 'Skill not found');
    return;
  }
  if (!canMutateSkill(snapshot.skill, user)) {
    failure(res, 403, 'Only the Skill owner or an administrator can delete this Skill');
    return;
  }
  const result = await withSkillWriteLock(async () => {
    await auditSkillChange(req, 'skill.delete', snapshot.skill);
    return removeSkill(req.params.id);
  });
  if (!result) {
    failure(res, 404, 'Skill not found');
    return;
  }
  if (result.wasPublished) broadcastToolListChanged();
  res.json({ success: true });
});

const findMutableSkill = (req: Request, res: Response) => {
  const user = getRequestUser(req);
  const snapshot = readSkillSnapshotById(req.params.id);
  if (!snapshot || !canViewSkillForUser(snapshot.skill, user)) {
    failure(res, 404, 'Skill not found');
    return;
  }
  if (!canMutateSkill(snapshot.skill, user)) {
    failure(res, 403, 'Only the Skill owner or an administrator can manage this Skill');
    return;
  }
  return { user, snapshot };
};

export const listHostedSkillRevisions = withSkillsApi((req, res) => {
  if (!findMutableSkill(req, res)) return;
  const revisions = listSkillRevisions(req.params.id);
  if (!revisions) {
    failure(res, 404, 'Skill not found');
    return;
  }
  res.set('Cache-Control', 'private, no-store').json({ success: true, data: revisions });
});

export const restoreHostedSkillRevision = withSkillsApi(async (req, res) => {
  const found = findMutableSkill(req, res);
  if (!found) return;
  const revision = Number(req.params.revision);
  if (!/^[1-9][0-9]*$/.test(String(req.params.revision)) || !Number.isSafeInteger(revision)) {
    failure(res, 404, 'Skill revision not found');
    return;
  }
  const expectedVersion = getExpectedVersion(req);
  // Everything that can fail after the restore is loaded first: an error past the write would
  // roll the audit event back while the restored files stay live.
  const visibleGroupIds = await getVisibleGroupIds(found.user);
  const result = await withSkillWriteLock(async () => {
    const live = readSkillSnapshotById(req.params.id)?.skill;
    const target = listSkillRevisions(req.params.id)?.find(
      (entry) => entry.revision === revision && !entry.current,
    );
    // Restoring content that is already live records no event. Unknown revisions fail below.
    if (live && target && target.version !== live.version) {
      await auditSkillChange(req, 'skill.restore', live, { restoredFrom: revision });
    }
    return restoreSkillRevision(req.params.id, revision, {
      expectedVersion,
      actor: getRevisionActor(req),
    });
  });
  if (!result) {
    failure(res, 404, 'Skill not found');
    return;
  }
  if (result.revisionCreated && result.skill.enabled) broadcastToolListChanged();
  res.json({ success: true, data: presentSkill(result.skill, found.user, visibleGroupIds) });
});

const parseRevision = (value: unknown): number | undefined => {
  const revision = Number(value);
  return typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(revision)
    ? revision
    : undefined;
};

export const getHostedSkillRevision = withSkillsApi((req, res) => {
  if (!findMutableSkill(req, res)) return;
  const revision = parseRevision(req.params.revision);
  const detail = revision === undefined ? undefined : readSkillRevision(req.params.id, revision);
  if (!detail) {
    failure(res, 404, 'Skill revision not found');
    return;
  }
  res.set('Cache-Control', 'private, no-store').json({ success: true, data: detail });
});

export const previewHostedSkillRevisionFile = withSkillsApi((req, res) => {
  if (!findMutableSkill(req, res)) return;
  const { path } = req.query;
  if (typeof path !== 'string') throw new SkillInputError('Provide a Skill file path');
  const revision = parseRevision(req.params.revision);
  const preview =
    revision === undefined ? undefined : readSkillPreview(req.params.id, path, revision);
  if (!preview) {
    failure(res, 404, 'Skill file not found');
    return;
  }
  res.set('Cache-Control', 'private, no-store').json({ success: true, data: preview });
});
