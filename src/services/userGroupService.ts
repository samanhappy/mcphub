import {
  getGroupDao,
  getServerDao,
  getUserDao,
  getUserGroupDao,
} from '../dao/index.js';
import {
  listSkillSnapshots,
  skillsAvailable,
  updateSkillPublication,
} from './hostedSkillCatalog.js';
import { runAfterTransactionCommit } from '../db/transactionContext.js';
import {
  IUserGroup,
  IUserGroupMemberSummary,
  IUserGroupSummary,
  MANUAL_USER_GROUP_SOURCE,
} from '../types/index.js';
import { logger } from '../utils/logger.js';

export const MAX_USER_GROUP_NAME_LENGTH = 120;
export const MAX_USER_GROUP_DESCRIPTION_LENGTH = 500;

export class UserGroupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserGroupValidationError';
  }
}

export class UserGroupNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserGroupNotFoundError';
  }
}

export class UserGroupConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserGroupConflictError';
  }
}

export interface UserGroupDeleteGuardDecision {
  allow: boolean;
  reason?: string;
}

export type UserGroupDeleteGuard = (
  group: IUserGroup,
) => Promise<UserGroupDeleteGuardDecision> | UserGroupDeleteGuardDecision;

const deleteGuards = new Map<string, UserGroupDeleteGuard>();

/**
 * Register a strategy-scoped guard invoked before deleting a User Group.
 * Follows the multi-strategy SPI contract: unique ID, idempotent unregister,
 * and fail-closed on guard errors.
 */
export const registerUserGroupDeleteGuard = (
  id: string,
  guard: UserGroupDeleteGuard,
): (() => void) => {
  const normalizedId = typeof id === 'string' ? id.trim() : '';
  if (!normalizedId) {
    throw new Error('User group delete guard ID must be a non-empty string');
  }
  if (deleteGuards.has(normalizedId)) {
    throw new Error(`User group delete guard "${normalizedId}" is already registered`);
  }
  deleteGuards.set(normalizedId, guard);
  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    deleteGuards.delete(normalizedId);
  };
};

export const unregisterUserGroupDeleteGuard = (id: string): void => {
  deleteGuards.delete(id);
};

export const checkUserGroupDeleteGuards = async (
  group: IUserGroup,
): Promise<UserGroupDeleteGuardDecision> => {
  for (const [id, guard] of deleteGuards.entries()) {
    try {
      const decision = await guard(group);
      if (!decision || decision.allow !== true) {
        return {
          allow: false,
          reason:
            (typeof decision?.reason === 'string' && decision.reason.trim()) ||
            'User group is currently referenced and cannot be deleted',
        };
      }
    } catch (error) {
      logger.warn('User group delete guard failed; failing closed', { guardId: id }, error);
      return {
        allow: false,
        reason: 'User group deletion blocked because a delete guard failed',
      };
    }
  }
  return { allow: true };
};

export const normalizeUserGroupName = (raw: unknown): string => {
  if (typeof raw !== 'string') {
    throw new UserGroupValidationError('User group name must be a non-empty string');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new UserGroupValidationError('User group name cannot be empty');
  }
  if (trimmed.length > MAX_USER_GROUP_NAME_LENGTH) {
    throw new UserGroupValidationError(
      `User group name must be at most ${MAX_USER_GROUP_NAME_LENGTH} characters`,
    );
  }
  return trimmed;
};

const normalizeUserGroupDescription = (raw: unknown): string | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new UserGroupValidationError('User group description must be a string');
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_USER_GROUP_DESCRIPTION_LENGTH) {
    throw new UserGroupValidationError(
      `User group description must be at most ${MAX_USER_GROUP_DESCRIPTION_LENGTH} characters`,
    );
  }
  return trimmed || undefined;
};

const ensureGroupByName = async (name: string): Promise<IUserGroup> => {
  const userGroupDao = getUserGroupDao();
  const existing = await userGroupDao.findByName(name);
  if (existing) return existing;
  try {
    return await userGroupDao.create({ name });
  } catch {
    const concurrent = await userGroupDao.findByName(name);
    if (concurrent) return concurrent;
    throw new UserGroupConflictError(`User group "${name}" already exists`);
  }
};

/**
 * Recompute the materialized `users.userGroups` string projection from
 * `user_group_memberships` for the specified usernames.
 */
export const syncUserGroupsProjectionForUsers = async (
  usernames: Iterable<string>,
): Promise<Map<string, string[]>> => {
  const uniqueUsernames = [...new Set(usernames)].filter(Boolean);
  const result = new Map<string, string[]>();
  if (uniqueUsernames.length === 0) return result;

  const userGroupDao = getUserGroupDao();
  const userDao = getUserDao();
  const allGroups = await userGroupDao.findAll();
  const nameById = new Map(allGroups.map((g) => [g.id, g.name]));

  for (const username of uniqueUsernames) {
    const memberships = await userGroupDao.listMemberships({ username });
    const effectiveNames = [
      ...new Set(
        memberships
          .map((m) => nameById.get(m.groupId))
          .filter((name): name is string => Boolean(name)),
      ),
    ].sort();
    await userDao.update(username, { userGroups: effectiveNames });
    result.set(username, effectiveNames);
  }

  return result;
};

/**
 * Idempotently backfill first-class User Groups and manual memberships from
 * legacy `users.userGroups`, `servers.sharedWithUserGroups`, and
 * `groups.sharedWithUserGroups`.
 */
export const ensureUserGroupsBackfilled = async (): Promise<void> => {
  const userDao = getUserDao();
  const serverDao = getServerDao();
  const groupDao = getGroupDao();
  const userGroupDao = getUserGroupDao();

  const [users, servers, serverGroups, existingUserGroups] = await Promise.all([
    userDao.findAll(),
    serverDao.findAll(),
    groupDao.findAll(),
    userGroupDao.findAll(),
  ]);

  const groupByName = new Map(existingUserGroups.map((g) => [g.name, g]));

  const discoveredNames = new Set<string>();
  for (const user of users) {
    for (const raw of user.userGroups ?? []) {
      const name = typeof raw === 'string' ? raw.trim() : '';
      if (name && name.length <= MAX_USER_GROUP_NAME_LENGTH) {
        discoveredNames.add(name);
      }
    }
  }
  for (const server of servers) {
    for (const raw of server.sharedWithUserGroups ?? []) {
      const name = typeof raw === 'string' ? raw.trim() : '';
      if (name && name.length <= MAX_USER_GROUP_NAME_LENGTH) {
        discoveredNames.add(name);
      }
    }
  }
  for (const group of serverGroups) {
    for (const raw of group.sharedWithUserGroups ?? []) {
      const name = typeof raw === 'string' ? raw.trim() : '';
      if (name && name.length <= MAX_USER_GROUP_NAME_LENGTH) {
        discoveredNames.add(name);
      }
    }
  }
  if (skillsAvailable()) {
    try {
      for (const skill of listSkillSnapshots((snapshot) => snapshot.skill)) {
        for (const raw of skill.sharedWithUserGroups ?? []) {
          const name = typeof raw === 'string' ? raw.trim() : '';
          if (name && name.length <= MAX_USER_GROUP_NAME_LENGTH) {
            discoveredNames.add(name);
          }
        }
      }
    } catch (error) {
      logger.warn('Could not scan hosted skills during user group backfill:', error);
    }
  }

  for (const name of discoveredNames) {
    if (!groupByName.has(name)) {
      const created = await ensureGroupByName(name);
      groupByName.set(created.name, created);
    }
  }

  for (const user of users) {
    const legacyNames = [...new Set((user.userGroups ?? []).map((n) => n.trim()).filter(Boolean))];
    if (legacyNames.length === 0) continue;

    const existingMemberships = await userGroupDao.listMemberships({ username: user.username });
    const alreadyCoveredGroupIds = new Set(existingMemberships.map((m) => m.groupId));
    const existingManualGroupIds = new Set(
      existingMemberships
        .filter((m) => m.source === MANUAL_USER_GROUP_SOURCE)
        .map((m) => m.groupId),
    );

    let needsManualUpdate = false;
    for (const name of legacyNames) {
      const group = groupByName.get(name);
      if (group && !alreadyCoveredGroupIds.has(group.id)) {
        existingManualGroupIds.add(group.id);
        needsManualUpdate = true;
      }
    }

    if (needsManualUpdate) {
      await userGroupDao.setMembershipsForUserBySource(
        user.username,
        MANUAL_USER_GROUP_SOURCE,
        [...existingManualGroupIds],
      );
    }
  }
};

export const listUserGroups = async (): Promise<IUserGroupSummary[]> => {
  const userGroupDao = getUserGroupDao();
  const [groups, memberships] = await Promise.all([
    userGroupDao.findAll(),
    userGroupDao.listMemberships(),
  ]);

  const membersByGroupId = new Map<string, Set<string>>();
  for (const membership of memberships) {
    let set = membersByGroupId.get(membership.groupId);
    if (!set) {
      set = new Set<string>();
      membersByGroupId.set(membership.groupId, set);
    }
    set.add(membership.username);
  }

  return groups.map((group) => ({
    ...group,
    memberCount: membersByGroupId.get(group.id)?.size ?? 0,
  }));
};

export const getUserGroupById = async (id: string): Promise<IUserGroup | null> => {
  return await getUserGroupDao().findById(id);
};

export const createUserGroup = async (input: {
  name: unknown;
  description?: unknown;
}): Promise<IUserGroup> => {
  const name = normalizeUserGroupName(input.name);
  const description = normalizeUserGroupDescription(input.description);
  const userGroupDao = getUserGroupDao();

  const existing = await userGroupDao.findByName(name);
  if (existing) {
    throw new UserGroupConflictError(`User group "${name}" already exists`);
  }

  try {
    return await userGroupDao.create({ name, description });
  } catch (error) {
    if (error instanceof Error && /already exists|duplicate key/i.test(error.message)) {
      throw new UserGroupConflictError(`User group "${name}" already exists`);
    }
    throw error;
  }
};

const cascadeGroupNameChangeInSharedResources = async (
  oldName: string,
  newName: string | null,
): Promise<void> => {
  const serverDao = getServerDao();
  const groupDao = getGroupDao();

  const [servers, serverGroups] = await Promise.all([serverDao.findAll(), groupDao.findAll()]);
  const serverVisibilityUpdates: Array<{
    name: string;
    visibility: 'private' | 'group' | 'public' | undefined;
    sharedWithUsers: string[] | undefined;
    sharedWithUserGroups: string[];
  }> = [];

  for (const server of servers) {
    if (!server.sharedWithUserGroups?.includes(oldName)) continue;
    const nextList = [
      ...new Set(
        server.sharedWithUserGroups
          .map((item) => (item === oldName ? newName : item))
          .filter((item): item is string => Boolean(item)),
      ),
    ];
    await serverDao.update(server.name, { sharedWithUserGroups: nextList });
    serverVisibilityUpdates.push({
      name: server.name,
      visibility: server.visibility,
      sharedWithUsers: server.sharedWithUsers,
      sharedWithUserGroups: nextList,
    });
  }

  for (const serverGroup of serverGroups) {
    if (!serverGroup.sharedWithUserGroups?.includes(oldName)) continue;
    const nextList = [
      ...new Set(
        serverGroup.sharedWithUserGroups
          .map((item) => (item === oldName ? newName : item))
          .filter((item): item is string => Boolean(item)),
      ),
    ];
    await groupDao.update(serverGroup.id, { sharedWithUserGroups: nextList });
  }

  let skillPublicationChanged = false;
  if (skillsAvailable()) {
    try {
      for (const skill of listSkillSnapshots((snapshot) => snapshot.skill)) {
        if (!skill.sharedWithUserGroups?.includes(oldName)) continue;
        const nextList = [
          ...new Set(
            skill.sharedWithUserGroups
              .map((item) => (item === oldName ? newName : item))
              .filter((item): item is string => Boolean(item)),
          ),
        ];
        const result = updateSkillPublication(skill.id, {
          enabled: skill.enabled,
          global: skill.global,
          groupIds: skill.groupIds,
          visibility: skill.visibility,
          sharedWithUsers: skill.sharedWithUsers,
          sharedWithUserGroups: nextList,
        });
        if (result?.publicationChanged) {
          skillPublicationChanged = true;
        }
      }
    } catch (error) {
      logger.warn('Could not cascade user group change to hosted skills:', error);
    }
  }

  if (serverVisibilityUpdates.length > 0) {
    await runAfterTransactionCommit(async () => {
      const { updateServerInfoVisibility } = await import('./mcpService.js');
      for (const item of serverVisibilityUpdates) {
        updateServerInfoVisibility(
          item.name,
          item.visibility,
          item.sharedWithUsers,
          item.sharedWithUserGroups,
        );
      }
    });
  }

  if (skillPublicationChanged) {
    await runAfterTransactionCommit(async () => {
      const { broadcastToolListChanged } = await import('./mcpService.js');
      broadcastToolListChanged();
    });
  }
};

export const updateUserGroup = async (
  id: string,
  input: { name?: unknown; description?: unknown },
): Promise<IUserGroup> => {
  const userGroupDao = getUserGroupDao();
  const existing = await userGroupDao.findById(id);
  if (!existing) {
    throw new UserGroupNotFoundError('User group not found');
  }

  const updateData: { name?: string; description?: string } = {};
  if (input.name !== undefined) {
    updateData.name = normalizeUserGroupName(input.name);
  }
  if (input.description !== undefined) {
    updateData.description = normalizeUserGroupDescription(input.description) ?? '';
  }

  if (Object.keys(updateData).length === 0) {
    throw new UserGroupValidationError('At least one update field is required');
  }

  if (updateData.name && updateData.name !== existing.name) {
    const duplicate = await userGroupDao.findByName(updateData.name);
    if (duplicate && duplicate.id !== id) {
      throw new UserGroupConflictError(`User group "${updateData.name}" already exists`);
    }
  }

  const updated = await userGroupDao.update(id, updateData);
  if (!updated) {
    throw new UserGroupNotFoundError('User group not found');
  }

  if (updateData.name && updateData.name !== existing.name) {
    await cascadeGroupNameChangeInSharedResources(existing.name, updated.name);
    const memberships = await userGroupDao.listMemberships({ groupId: id });
    await syncUserGroupsProjectionForUsers(memberships.map((m) => m.username));
  }

  return updated;
};

export const deleteUserGroup = async (id: string): Promise<IUserGroup> => {
  const userGroupDao = getUserGroupDao();
  const existing = await userGroupDao.findById(id);
  if (!existing) {
    throw new UserGroupNotFoundError('User group not found');
  }

  const guardDecision = await checkUserGroupDeleteGuards(existing);
  if (!guardDecision.allow) {
    throw new UserGroupConflictError(
      guardDecision.reason || 'User group is currently referenced and cannot be deleted',
    );
  }

  const memberships = await userGroupDao.listMemberships({ groupId: id });
  const affectedUsernames = [...new Set(memberships.map((m) => m.username))];

  const deleted = await userGroupDao.delete(id);
  if (!deleted) {
    throw new UserGroupNotFoundError('User group not found');
  }

  await cascadeGroupNameChangeInSharedResources(existing.name, null);
  await syncUserGroupsProjectionForUsers(affectedUsernames);

  return existing;
};

export const listUserGroupMembers = async (id: string): Promise<IUserGroupMemberSummary[]> => {
  const userGroupDao = getUserGroupDao();
  const group = await userGroupDao.findById(id);
  if (!group) {
    throw new UserGroupNotFoundError('User group not found');
  }

  const [memberships, users] = await Promise.all([
    userGroupDao.listMemberships({ groupId: id }),
    getUserDao().findAll(),
  ]);

  const userByUsername = new Map(users.map((u) => [u.username, u]));
  const sourcesByUsername = new Map<string, Set<string>>();

  for (const membership of memberships) {
    let sources = sourcesByUsername.get(membership.username);
    if (!sources) {
      sources = new Set<string>();
      sourcesByUsername.set(membership.username, sources);
    }
    sources.add(membership.source);
  }

  return [...sourcesByUsername.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([username, sources]) => {
      const user = userByUsername.get(username);
      return {
        username,
        email: user?.email ?? null,
        disabled: Boolean(user?.disabled),
        sources: [...sources].sort(),
      };
    });
};

/**
 * Replaces the members one source grants to a group, keeps memberships from every
 * other source, and recomputes affected users' `users.userGroups` projection.
 */
export const setUserGroupMembersForSource = async (
  id: string,
  source: string,
  usernames: unknown,
  grantedBy?: string,
): Promise<void> => {
  if (!Array.isArray(usernames) || !usernames.every((u) => typeof u === 'string' && u.trim())) {
    throw new UserGroupValidationError('usernames must be an array of non-empty strings');
  }

  const userGroupDao = getUserGroupDao();
  const group = await userGroupDao.findById(id);
  if (!group) {
    throw new UserGroupNotFoundError('User group not found');
  }

  const normalizedUsernames = [...new Set(usernames.map((u: string) => u.trim()))];
  const allUsers = await getUserDao().findAll();
  const validUsernames = new Set(allUsers.map((u) => u.username));
  const missingUsernames = normalizedUsernames.filter((u) => !validUsernames.has(u));
  if (missingUsernames.length > 0) {
    throw new UserGroupValidationError(`Unknown user(s): ${missingUsernames.join(', ')}`);
  }

  const previous = await userGroupDao.listMemberships({ groupId: id, source });
  const affectedUsernames = new Set<string>([
    ...previous.map((m) => m.username),
    ...normalizedUsernames,
  ]);

  await userGroupDao.setMembershipsForGroupBySource(id, source, normalizedUsernames, grantedBy);
  await syncUserGroupsProjectionForUsers(affectedUsernames);
};

export const setUserGroupManualMembers = async (
  id: string,
  usernames: unknown,
  grantedBy?: string,
): Promise<IUserGroupMemberSummary[]> => {
  await setUserGroupMembersForSource(id, MANUAL_USER_GROUP_SOURCE, usernames, grantedBy);
  return await listUserGroupMembers(id);
};

/**
 * Reconciles manual memberships for a user when updated through the legacy
 * `PUT /api/users/:username` `userGroups: string[]` payload. Preserves all
 * externally managed memberships (`source !== 'manual'`) and returns the
 * materialized union.
 */
export const reconcileManualUserGroupsByNames = async (
  username: string,
  manualGroupNames: string[],
  grantedBy?: string,
): Promise<string[]> => {
  const normalizedNames = [
    ...new Set(manualGroupNames.map((raw) => normalizeUserGroupName(raw))),
  ];

  const userGroupDao = getUserGroupDao();
  const existingMemberships = await userGroupDao.listMemberships({ username });
  const existingManualGroupIds = new Set(
    existingMemberships
      .filter((m) => m.source === MANUAL_USER_GROUP_SOURCE)
      .map((m) => m.groupId),
  );
  const externalOnlyGroupIds = new Set(
    existingMemberships
      .filter((m) => m.source !== MANUAL_USER_GROUP_SOURCE && !existingManualGroupIds.has(m.groupId))
      .map((m) => m.groupId),
  );

  const groupIds: string[] = [];
  for (const name of normalizedNames) {
    const group = await ensureGroupByName(name);
    // Legacy callers (such as EditUserForm) echo the effective `user.userGroups`
    // union back on unrelated profile edits. Do not silently promote an
    // external-only membership into a manual grant; explicit manual additions
    // are managed via `PUT /api/user-groups/:id/members`.
    if (externalOnlyGroupIds.has(group.id)) {
      continue;
    }
    groupIds.push(group.id);
  }

  await userGroupDao.setMembershipsForUserBySource(
    username,
    MANUAL_USER_GROUP_SOURCE,
    groupIds,
    grantedBy,
  );
  const projections = await syncUserGroupsProjectionForUsers([username]);
  return projections.get(username) ?? [];
};

/**
 * Generic reconciliation seam for external identity strategies (e.g. OIDC Group Mapping).
 * Atomically replaces memberships for a non-manual source, validates every target
 * User Group ID exists, preserves manual and other-source memberships, and recomputes
 * the materialized `users.userGroups` projection.
 */
export const replaceUserGroupMembershipsForSource = async (
  username: string,
  source: string,
  groupIds: string[],
  grantedBy?: string,
): Promise<{
  addedGroupIds: string[];
  removedGroupIds: string[];
  effectiveGroupNames: string[];
}> => {
  const normalizedSource = typeof source === 'string' ? source.trim() : '';
  if (!normalizedSource || normalizedSource === MANUAL_USER_GROUP_SOURCE) {
    throw new UserGroupValidationError(
      'External membership source must be a non-empty non-manual identifier',
    );
  }

  const userGroupDao = getUserGroupDao();
  const allGroups = await userGroupDao.findAll();
  const validGroupIds = new Set(allGroups.map((g) => g.id));
  const desiredGroupIds = [...new Set(groupIds)];
  const invalidGroupIds = desiredGroupIds.filter((id) => !validGroupIds.has(id));
  if (invalidGroupIds.length > 0) {
    throw new UserGroupValidationError(
      `Unknown user group ID(s): ${invalidGroupIds.join(', ')}`,
    );
  }

  const previous = await userGroupDao.listMemberships({ username, source: normalizedSource });
  const previousIds = new Set(previous.map((m) => m.groupId));
  const desiredSet = new Set(desiredGroupIds);

  const addedGroupIds = desiredGroupIds.filter((id) => !previousIds.has(id));
  const removedGroupIds = [...previousIds].filter((id) => !desiredSet.has(id));

  await userGroupDao.setMembershipsForUserBySource(
    username,
    normalizedSource,
    desiredGroupIds,
    grantedBy,
  );
  const projections = await syncUserGroupsProjectionForUsers([username]);
  return {
    addedGroupIds,
    removedGroupIds,
    effectiveGroupNames: projections.get(username) ?? [],
  };
};

/**
 * Removes all memberships managed by a given external source and recomputes
 * affected users' materialized `users.userGroups` projection.
 */
export const clearUserGroupMembershipsBySource = async (source: string): Promise<string[]> => {
  const normalizedSource = typeof source === 'string' ? source.trim() : '';
  if (!normalizedSource || normalizedSource === MANUAL_USER_GROUP_SOURCE) {
    throw new UserGroupValidationError(
      'External membership source must be a non-empty non-manual identifier',
    );
  }

  const affectedUsernames = await getUserGroupDao().deleteMembershipsBySource(normalizedSource);
  await syncUserGroupsProjectionForUsers(affectedUsernames);
  return affectedUsernames;
};

/**
 * Lists all selectable User Group names for resource sharing dropdowns
 * (servers, server groups, hosted skills).
 */
export const listAvailableUserGroupNames = async (): Promise<string[]> => {
  const [groups, users] = await Promise.all([
    typeof getUserGroupDao === 'function' ? getUserGroupDao().findAll() : Promise.resolve([]),
    getUserDao().findAll(),
  ]);
  return [
    ...new Set([
      ...groups.map((g) => g.name),
      ...users.flatMap((u) => u.userGroups ?? []),
    ]),
  ]
    .map((n) => n.trim())
    .filter(Boolean)
    .sort();
};
