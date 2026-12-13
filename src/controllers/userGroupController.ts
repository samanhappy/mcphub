import { Request, Response } from 'express';
import { ApiResponse } from '../types/index.js';
import {
  createUserGroup,
  deleteUserGroup,
  getUserGroupById,
  listUserGroupMembers,
  listUserGroups,
  setUserGroupManualMembers,
  updateUserGroup,
  UserGroupConflictError,
  UserGroupNotFoundError,
  UserGroupValidationError,
} from '../services/userGroupService.js';
import { recordAuditEvent } from '../services/auditService.js';
import { logger } from '../utils/logger.js';

const requireAdmin = (req: Request, res: Response): boolean => {
  const user = (req as Request & { user?: { isAdmin?: boolean; username?: string } }).user;
  if (!user || !user.isAdmin) {
    res.status(403).json({
      success: false,
      message: 'Admin privileges required',
    });
    return false;
  }
  return true;
};

const handleServiceError = (res: Response, error: unknown, fallbackMessage: string): void => {
  if (error instanceof UserGroupValidationError) {
    res.status(400).json({ success: false, message: error.message });
    return;
  }
  if (error instanceof UserGroupNotFoundError) {
    res.status(404).json({ success: false, message: error.message });
    return;
  }
  if (error instanceof UserGroupConflictError) {
    res.status(409).json({ success: false, message: error.message });
    return;
  }
  logger.error(fallbackMessage, error);
  res.status(500).json({ success: false, message: fallbackMessage });
};

export const getUserGroups = async (req: Request, res: Response): Promise<void> => {
  if (!requireAdmin(req, res)) return;
  try {
    const groups = await listUserGroups();
    const response: ApiResponse = { success: true, data: groups };
    res.json(response);
  } catch (error) {
    handleServiceError(res, error, 'Failed to list user groups');
  }
};

export const getUserGroup = async (req: Request, res: Response): Promise<void> => {
  if (!requireAdmin(req, res)) return;
  try {
    const group = await getUserGroupById(req.params.id);
    if (!group) {
      res.status(404).json({ success: false, message: 'User group not found' });
      return;
    }
    res.json({ success: true, data: group });
  } catch (error) {
    handleServiceError(res, error, 'Failed to get user group');
  }
};

export const createUserGroupHandler = async (req: Request, res: Response): Promise<void> => {
  if (!requireAdmin(req, res)) return;
  try {
    const { name, description } = req.body ?? {};
    const created = await createUserGroup({ name, description });
    await recordAuditEvent(req, {
      action: 'user_group.create',
      targetType: 'user_group',
      targetId: created.id,
      changedFields: ['name', ...(created.description ? ['description'] : [])],
      detail: { groupName: created.name },
    });
    res.status(201).json({
      success: true,
      data: { ...created, memberCount: 0 },
      message: 'User group created successfully',
    });
  } catch (error) {
    handleServiceError(res, error, 'Failed to create user group');
  }
};

export const updateUserGroupHandler = async (req: Request, res: Response): Promise<void> => {
  if (!requireAdmin(req, res)) return;
  try {
    const { name, description } = req.body ?? {};
    const updated = await updateUserGroup(req.params.id, { name, description });
    await recordAuditEvent(req, {
      action: 'user_group.update',
      targetType: 'user_group',
      targetId: updated.id,
      changedFields: [
        ...(name !== undefined ? ['name'] : []),
        ...(description !== undefined ? ['description'] : []),
      ],
      detail: { groupName: updated.name },
    });
    res.json({
      success: true,
      data: updated,
      message: 'User group updated successfully',
    });
  } catch (error) {
    handleServiceError(res, error, 'Failed to update user group');
  }
};

export const deleteUserGroupHandler = async (req: Request, res: Response): Promise<void> => {
  if (!requireAdmin(req, res)) return;
  try {
    const deleted = await deleteUserGroup(req.params.id);
    await recordAuditEvent(req, {
      action: 'user_group.delete',
      targetType: 'user_group',
      targetId: deleted.id,
      detail: { groupName: deleted.name },
    });
    res.json({
      success: true,
      message: 'User group deleted successfully',
    });
  } catch (error) {
    handleServiceError(res, error, 'Failed to delete user group');
  }
};

export const getUserGroupMembersHandler = async (req: Request, res: Response): Promise<void> => {
  if (!requireAdmin(req, res)) return;
  try {
    const members = await listUserGroupMembers(req.params.id);
    res.json({ success: true, data: members });
  } catch (error) {
    handleServiceError(res, error, 'Failed to get user group members');
  }
};

export const updateUserGroupMembersHandler = async (req: Request, res: Response): Promise<void> => {
  if (!requireAdmin(req, res)) return;
  try {
    const { usernames } = req.body ?? {};
    const actorUsername = (req as Request & { user?: { username?: string } }).user?.username;
    const members = await setUserGroupManualMembers(req.params.id, usernames, actorUsername);
    await recordAuditEvent(req, {
      action: 'user_group.members.update',
      targetType: 'user_group',
      targetId: req.params.id,
      changedFields: ['members'],
      detail: { count: members.length },
    });
    res.json({
      success: true,
      data: members,
      message: 'User group members updated successfully',
    });
  } catch (error) {
    handleServiceError(res, error, 'Failed to update user group members');
  }
};
