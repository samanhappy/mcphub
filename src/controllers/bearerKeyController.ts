import { randomBytes } from 'node:crypto';
import { Request, Response } from 'express';
import { ApiResponse, BearerKey, BearerKeyAccessType, BearerKeyKind } from '../types/index.js';
import { getBearerKeyDao, getGroupDao, getUserDao } from '../dao/index.js';
import { logger } from '../utils/logger.js';
import { maskBearerKey, toStoredToken } from '../utils/bearerKeyToken.js';
import { parseBearerKeyExpiryInput } from '../utils/bearerKeyExpiry.js';
import { recordAuditEvent } from '../services/auditService.js';
import {
  listVisiblePersonalKeyServers,
  pinPersonalKeyServerId,
} from '../services/personalKeyServerScope.js';

const BEARER_KEY_AUDIT_FIELDS = new Set([
  'name',
  'enabled',
  'kind',
  'owner',
  'accessType',
  'allowedGroups',
  'allowedServers',
  'excludedGroups',
  'excludedServers',
  'expiresAt',
  'token',
]);

const VALID_ACCESS_TYPES: BearerKeyAccessType[] = [
  'all',
  'groups',
  'servers',
  'custom',
  'exclude',
];
const UUID_REFERENCE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const normalizeStringList = (value: unknown): string[] | undefined =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : undefined;

const validateExcludedScope = (
  accessType: BearerKeyAccessType,
  excludedGroups: string[],
  excludedServers: string[],
  res: Response,
): boolean => {
  if (accessType !== 'exclude') return true;
  if (excludedGroups.length > 0 || excludedServers.length > 0) return true;
  res.status(400).json({
    success: false,
    message: 'Exclude scope requires at least one excluded group or server',
  });
  return false;
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

// Reject malformed fields so that, for example, enabled: "false" cannot be stored as a truthy value.
const validateKeyFields = (
  { name, enabled }: { name?: unknown; enabled?: unknown },
  res: Response,
): boolean => {
  if (name !== undefined && !isNonEmptyString(name)) {
    res.status(400).json({ success: false, message: 'Key name is required' });
    return false;
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    res.status(400).json({ success: false, message: 'enabled must be a boolean' });
    return false;
  }
  return true;
};

type AuthenticatedUser = {
  username?: string;
  isAdmin?: boolean;
};

const getAuthenticatedUser = (req: Request): AuthenticatedUser | undefined =>
  (req as any).user as AuthenticatedUser | undefined;

const sanitizeKey = ({ tokenHash, tokenPrefix, ...key }: BearerKey): BearerKey => ({
  ...key,
  kind: key.kind ?? 'system',
  token: maskBearerKey({ token: key.token, tokenPrefix }),
});

const canManageKey = (user: AuthenticatedUser | undefined, key: BearerKey): boolean =>
  Boolean(user?.isAdmin || (user?.username && key.kind === 'user' && key.owner === user.username));

const validateSystemScope = (
  accessType: BearerKeyAccessType | undefined,
  res: Response,
): accessType is BearerKeyAccessType => {
  if (!accessType || !VALID_ACCESS_TYPES.includes(accessType)) {
    res.status(400).json({ success: false, message: 'Invalid accessType' });
    return false;
  }
  return true;
};

const personalServerOptions = async (owner: string) => {
  const user = await getUserDao().findByUsername(owner);
  const servers = await listVisiblePersonalKeyServers(user ?? null);
  return servers.map(({ id, name }) => ({ id, name }));
};

const resolvePersonalServers = async (
  owner: string,
  references: unknown,
  res: Response,
): Promise<string[] | undefined> => {
  if (
    !Array.isArray(references) ||
    references.length === 0 ||
    !references.every((reference) => typeof reference === 'string' && reference.trim())
  ) {
    res.status(400).json({ success: false, message: 'Select at least one allowed server' });
    return;
  }
  const options = await personalServerOptions(owner);
  const selected = new Map<string, { id: string; name: string }>();
  for (const reference of references) {
    const server =
      options.find(({ id }) => id === reference) ??
      (!UUID_REFERENCE.test(reference) && options.find(({ name }) => name === reference));
    if (!server) {
      res.status(400).json({ success: false, message: 'Allowed server is unavailable' });
      return;
    }
    selected.set(server.id, server);
  }
  const ids: string[] = [];
  for (const server of selected.values()) {
    const id = await pinPersonalKeyServerId(server);
    if (!id) {
      res.status(400).json({ success: false, message: 'Allowed server is unavailable' });
      return;
    }
    ids.push(id);
  }
  return ids;
};

const resolvePersonalScope = async (
  accessType: BearerKeyAccessType | undefined,
  allowedGroups: unknown,
  allowedServers: unknown,
  owner: string,
  res: Response,
): Promise<Partial<BearerKey> | undefined> => {
  if (accessType !== 'all' && accessType !== 'groups' && accessType !== 'servers') {
    res
      .status(400)
      .json({ success: false, message: 'Personal keys support all, groups or servers scope' });
    return;
  }
  const serverIds =
    accessType === 'servers' ? await resolvePersonalServers(owner, allowedServers, res) : [];
  if (!serverIds) return;
  const groupIds = new Set<string>();
  if (accessType === 'groups') {
    if (
      !Array.isArray(allowedGroups) ||
      allowedGroups.length === 0 ||
      !allowedGroups.every((value) => typeof value === 'string' && value.trim().length > 0)
    ) {
      res.status(400).json({ success: false, message: 'Select at least one allowed group' });
      return;
    }
    const dao = getGroupDao();
    for (const reference of allowedGroups as string[]) {
      const group =
        (UUID_REFERENCE.test(reference)
          ? await dao.findById(reference)
          : null) || (await dao.findByName(reference));
      if (!group) {
        res.status(400).json({ success: false, message: 'Allowed group not found' });
        return;
      }
      // Persist IDs so renaming or recreating a group cannot redirect the grant.
      groupIds.add(group.id);
    }
  }
  return {
    accessType,
    allowedGroups: [...groupIds],
    allowedServers: serverIds,
    excludedGroups: [],
    excludedServers: [],
  };
};

export const getPersonalBearerKeyServerOptions = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const user = getAuthenticatedUser(req);
    const owner = req.query.owner ?? user?.username;
    if (
      typeof owner !== 'string' ||
      !user?.username ||
      (owner !== user.username && !user.isAdmin)
    ) {
      res.status(403).json({ success: false, message: 'Forbidden' });
      return;
    }
    res.json({ success: true, data: await personalServerOptions(owner) });
  } catch (error) {
    logger.error('Failed to list personal bearer key servers:', error);
    res.status(500).json({ success: false, message: 'Failed to list personal bearer key servers' });
  }
};

export const getBearerKeys = async (req: Request, res: Response): Promise<void> => {
  try {
    const user = getAuthenticatedUser(req);
    if (!user?.username) {
      res.status(403).json({ success: false, message: 'Authentication required' });
      return;
    }

    const dao = getBearerKeyDao();
    const keys = user.isAdmin ? await dao.findAll() : await dao.findByOwner(user.username);
    const response: ApiResponse = {
      success: true,
      data: keys.map(sanitizeKey),
    };
    res.json(response);
  } catch (error) {
    logger.error('Failed to get bearer keys:', error);
    res.status(500).json({ success: false, message: 'Failed to get bearer keys' });
  }
};

export const createBearerKey = async (req: Request, res: Response): Promise<void> => {
  try {
    const user = getAuthenticatedUser(req);
    if (!user?.username) {
      res.status(403).json({ success: false, message: 'Authentication required' });
      return;
    }

    const {
      name,
      enabled,
      kind: requestedKind,
      owner,
      accessType,
      allowedGroups,
      allowedServers,
      excludedGroups,
      excludedServers,
    } = req.body as Partial<BearerKey>;

    if (!isNonEmptyString(name)) {
      res.status(400).json({ success: false, message: 'Key name is required' });
      return;
    }
    if (!validateKeyFields({ enabled }, res)) return;

    const kind: BearerKeyKind = user.isAdmin ? (requestedKind ?? 'system') : 'user';
    if (!['system', 'user'].includes(kind)) {
      res.status(400).json({ success: false, message: 'Invalid key kind' });
      return;
    }

    const resolvedOwner = kind === 'user' ? (user.isAdmin ? owner : user.username) : undefined;
    if (kind === 'user') {
      if (!resolvedOwner || typeof resolvedOwner !== 'string') {
        res.status(400).json({ success: false, message: 'User-level keys require an owner' });
        return;
      }
      if (!(await getUserDao().findByUsername(resolvedOwner))) {
        res.status(400).json({ success: false, message: 'Bearer key owner not found' });
        return;
      }
    }

    const resolvedAccessType = kind === 'user' && accessType === undefined ? 'all' : accessType;
    const personalScope =
      kind === 'user' && resolvedOwner
        ? await resolvePersonalScope(
            resolvedAccessType,
            allowedGroups,
            allowedServers,
            resolvedOwner,
            res,
          )
        : undefined;
    if (kind === 'user' && !personalScope) return;
    if (kind === 'system' && !validateSystemScope(resolvedAccessType, res)) {
      return;
    }

    const resolvedExcludedGroups =
      kind === 'system' ? (normalizeStringList(excludedGroups) ?? []) : [];
    const resolvedExcludedServers =
      kind === 'system' ? (normalizeStringList(excludedServers) ?? []) : [];
    if (
      !validateExcludedScope(
        resolvedAccessType ?? 'all',
        resolvedExcludedGroups,
        resolvedExcludedServers,
        res,
      )
    ) {
      return;
    }

    const expiryResult = parseBearerKeyExpiryInput(req.body as Record<string, unknown>);
    if (!expiryResult.ok) {
      res.status(400).json({ success: false, message: expiryResult.message });
      return;
    }

    const key = await getBearerKeyDao().create({
      name: name.trim(),
      token: `mcphub_${randomBytes(32).toString('hex')}`,
      enabled: enabled ?? true,
      kind,
      owner: resolvedOwner,
      accessType: resolvedAccessType ?? 'all',
      allowedGroups: kind === 'system' && Array.isArray(allowedGroups) ? allowedGroups : [],
      allowedServers: kind === 'system' && Array.isArray(allowedServers) ? allowedServers : [],
      excludedGroups: resolvedExcludedGroups,
      excludedServers: resolvedExcludedServers,
      ...(expiryResult.specified && expiryResult.expiresAt
        ? { expiresAt: expiryResult.expiresAt }
        : {}),
      ...personalScope,
    });

    await recordAuditEvent(req, {
      action: 'key.create',
      targetType: 'bearer_key',
      targetId: key.id,
      changedFields: Object.keys(req.body ?? {}),
      changedFieldAllowlist: BEARER_KEY_AUDIT_FIELDS,
      detail: {
        kind: key.kind ?? 'system',
        accessType: key.accessType,
      },
    });

    const { tokenHash: _hash, ...created } = key;
    res.status(201).json({
      success: true,
      data: created,
      message: 'Bearer key created. The token is only shown once.',
    } satisfies ApiResponse);
  } catch (error) {
    logger.error('Failed to create bearer key:', error);
    res.status(500).json({ success: false, message: 'Failed to create bearer key' });
  }
};

export const updateBearerKey = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ success: false, message: 'Key id is required' });
      return;
    }

    const dao = getBearerKeyDao();
    const existing = await dao.findById(id);
    if (!existing) {
      res.status(404).json({ success: false, message: 'Bearer key not found' });
      return;
    }

    const user = getAuthenticatedUser(req);
    if (!canManageKey(user, existing)) {
      res.status(403).json({ success: false, message: 'Forbidden' });
      return;
    }

    const { name, enabled, accessType, allowedGroups, allowedServers, excludedGroups, excludedServers } =
      req.body as Partial<BearerKey>;
    if (!validateKeyFields({ name, enabled }, res)) return;
    const expiryResult = parseBearerKeyExpiryInput(req.body as Record<string, unknown>);
    if (!expiryResult.ok) {
      res.status(400).json({ success: false, message: expiryResult.message });
      return;
    }

    const updates: Partial<BearerKey> = {};
    if (name !== undefined) updates.name = name.trim();
    if (enabled !== undefined) updates.enabled = enabled;
    if (expiryResult.specified) {
      updates.expiresAt = expiryResult.expiresAt;
    }

    if (existing.kind === 'user' && existing.owner) {
      const resultingScope = accessType === undefined ? existing.accessType : accessType;
      if (existing.accessType === 'servers' && resultingScope === 'servers') {
        if (allowedServers !== undefined) {
          const serverIds = await resolvePersonalServers(existing.owner, allowedServers, res);
          if (!serverIds) return;
          updates.allowedServers = serverIds;
        }
      } else if (
        accessType !== undefined ||
        (resultingScope === 'groups' && allowedGroups !== undefined)
      ) {
        const scope = await resolvePersonalScope(
          resultingScope,
          allowedGroups === undefined ? existing.allowedGroups : allowedGroups,
          allowedServers,
          existing.owner,
          res,
        );
        if (!scope) return;
        Object.assign(updates, scope);
      }
    }

    if (existing.kind !== 'user' && user?.isAdmin) {
      if (accessType !== undefined) {
        if (!validateSystemScope(accessType, res)) return;
        updates.accessType = accessType;
      }
      if (allowedGroups !== undefined) {
        updates.allowedGroups = Array.isArray(allowedGroups) ? allowedGroups : [];
      }
      if (allowedServers !== undefined) {
        updates.allowedServers = Array.isArray(allowedServers) ? allowedServers : [];
      }
      if (excludedGroups !== undefined) {
        updates.excludedGroups = normalizeStringList(excludedGroups) ?? [];
      }
      if (excludedServers !== undefined) {
        updates.excludedServers = normalizeStringList(excludedServers) ?? [];
      }

      const resultingAccessType = updates.accessType ?? existing.accessType;
      if (resultingAccessType !== 'exclude') {
        // Drop exclusions when the key no longer uses the exclude scope.
        updates.excludedGroups = [];
        updates.excludedServers = [];
      } else {
        const resultingExcludedGroups =
          updates.excludedGroups ?? existing.excludedGroups ?? [];
        const resultingExcludedServers =
          updates.excludedServers ?? existing.excludedServers ?? [];
        if (
          !validateExcludedScope(
            resultingAccessType,
            resultingExcludedGroups,
            resultingExcludedServers,
            res,
          )
        ) {
          return;
        }
      }
    }

    const updated = await dao.update(id, updates);
    if (!updated) {
      res.status(404).json({ success: false, message: 'Bearer key not found' });
      return;
    }
    await recordAuditEvent(req, {
      action: 'key.update',
      targetType: 'bearer_key',
      targetId: id,
      changedFields: Object.keys(updates),
      changedFieldAllowlist: BEARER_KEY_AUDIT_FIELDS,
      detail: {
        kind: existing.kind ?? 'system',
        accessType: updated.accessType ?? existing.accessType,
      },
    });
    res.json({ success: true, data: sanitizeKey(updated) } satisfies ApiResponse);
  } catch (error) {
    logger.error('Failed to update bearer key:', error);
    res.status(500).json({ success: false, message: 'Failed to update bearer key' });
  }
};

// Rotate only the secret; keep ownership, enabled state and resource scope intact.
export const resetBearerKey = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ success: false, message: 'Key id is required' });
      return;
    }
    const dao = getBearerKeyDao();
    const existing = await dao.findById(id);
    if (!existing) {
      res.status(404).json({ success: false, message: 'Bearer key not found' });
      return;
    }
    if (!canManageKey(getAuthenticatedUser(req), existing)) {
      res.status(403).json({ success: false, message: 'Forbidden' });
      return;
    }
    const expiryResult = parseBearerKeyExpiryInput(req.body as Record<string, unknown> | undefined);
    if (!expiryResult.ok) {
      res.status(400).json({ success: false, message: expiryResult.message });
      return;
    }
    const token = `mcphub_${randomBytes(32).toString('hex')}`;
    const updated = await dao.update(id, {
      ...toStoredToken(token),
      token: undefined,
      ...(expiryResult.specified ? { expiresAt: expiryResult.expiresAt } : {}),
    });
    if (!updated) {
      res.status(404).json({ success: false, message: 'Bearer key not found' });
      return;
    }
    await recordAuditEvent(req, {
      action: 'key.reset',
      targetType: 'bearer_key',
      targetId: id,
      changedFields: expiryResult.specified ? ['token', 'expiresAt'] : ['token'],
      changedFieldAllowlist: BEARER_KEY_AUDIT_FIELDS,
      detail: {
        kind: existing.kind ?? 'system',
      },
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: { ...sanitizeKey(updated), token } } satisfies ApiResponse);
  } catch (error) {
    logger.error('Failed to reset bearer key:', error);
    res.status(500).json({ success: false, message: 'Failed to reset bearer key' });
  }
};

export const deleteBearerKey = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ success: false, message: 'Key id is required' });
      return;
    }

    const dao = getBearerKeyDao();
    const existing = await dao.findById(id);
    if (!existing) {
      res.status(404).json({ success: false, message: 'Bearer key not found' });
      return;
    }

    if (!canManageKey(getAuthenticatedUser(req), existing)) {
      res.status(403).json({ success: false, message: 'Forbidden' });
      return;
    }

    const deleted = await dao.delete(id);
    if (!deleted) {
      res.status(404).json({ success: false, message: 'Bearer key not found' });
      return;
    }
    await recordAuditEvent(req, {
      action: 'key.delete',
      targetType: 'bearer_key',
      targetId: id,
      detail: {
        kind: existing.kind ?? 'system',
      },
    });
    res.json({ success: true } satisfies ApiResponse);
  } catch (error) {
    logger.error('Failed to delete bearer key:', error);
    res.status(500).json({ success: false, message: 'Failed to delete bearer key' });
  }
};
