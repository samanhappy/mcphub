import { isSkillsDeliveryMode, SKILLS_DELIVERY_MODES } from '../types/hostedSkill.js';
import { getSmartRoutingNameError } from '../utils/smartRoutingPath.js';
import { getGroupDao, getUserDao } from '../dao/index.js';
import { validateGroupAccess } from '../utils/groupAccess.js';
import { Request, Response } from 'express';
import { logger } from '../utils/logger.js';
import { recordAuditEvent } from '../services/auditService.js';

const GROUP_AUDIT_FIELDS = new Set([
  'name',
  'description',
  'instructions',
  'skillsDelivery',
  'servers',
  'visibility',
  'sharedWithUsers',
  'sharedWithUserGroups',
]);
import {
  ApiResponse,
  IGroup,
  AddGroupRequest,
  BatchCreateGroupsRequest,
  BatchCreateGroupsResponse,
  BatchGroupResult,
} from '../types/index.js';
import {
  getAllGroups,
  presentGroup,
  canMutateGroup,
  getGroupByIdOrName,
  createGroup,
  updateGroup,
  updateGroupServers,
  deleteGroup,
  addServerToGroup,
  removeServerFromGroup,
  getServerConfigInGroup,
  getServerConfigsInGroup,
  updateServerToolsInGroup,
} from '../services/groupService.js';

const isValidCapabilitySelection = (value: unknown): boolean => {
  return (
    value === undefined ||
    value === 'all' ||
    (Array.isArray(value) && value.every((item) => typeof item === 'string'))
  );
};

const isValidPreserveToolNames = (value: unknown): boolean =>
  value === undefined || typeof value === 'boolean';

const isValidServerAlias = (value: unknown): boolean => {
  return value === undefined || typeof value === 'string';
};

const isValidPinnedTools = (value: unknown): boolean => {
  return (
    value === undefined || (Array.isArray(value) && value.every((item) => typeof item === 'string'))
  );
};

const PINNED_TOOLS_MESSAGE = 'Server pinnedTools must be an array of tool names';

const GROUP_NAME_MESSAGE = 'Group name must be a non-empty string';

// Group names are routed as /mcp/:group, so an empty or non-string name would leave the group unreachable.
const getGroupNameError = (name: unknown): string | undefined =>
  typeof name === 'string' && name.trim() !== '' ? undefined : GROUP_NAME_MESSAGE;

const trimGroupName = <T>(name: T): T => (typeof name === 'string' ? (name.trim() as T) : name);

const validateGroupServersConfig = (servers: unknown): string | null => {
  if (servers === undefined) {
    return null;
  }

  if (!Array.isArray(servers)) {
    return 'Group servers must be an array';
  }

  for (const server of servers) {
    if (typeof server === 'string') {
      continue;
    }

    if (typeof server !== 'object' || server === null) {
      return 'Group server entries must be strings or objects';
    }

    const serverConfig = server as Record<string, unknown>;

    if (typeof serverConfig.name !== 'string' || serverConfig.name.length === 0) {
      return 'Server configuration must have a name property';
    }

    if (!isValidPreserveToolNames(serverConfig.preserveToolNames)) {
      return 'Server preserveToolNames must be a boolean when provided';
    }

    if (!isValidServerAlias(serverConfig.alias)) {
      return 'Server alias must be a string when provided';
    }

    if (!isValidPinnedTools(serverConfig.pinnedTools)) {
      return PINNED_TOOLS_MESSAGE;
    }

    if (
      !isValidCapabilitySelection(serverConfig.tools) ||
      !isValidCapabilitySelection(serverConfig.prompts) ||
      !isValidCapabilitySelection(serverConfig.resources)
    ) {
      return 'Server tools, prompts, and resources must each be "all" or an array of names';
    }
  }

  return null;
};

// Get all groups
const getInstructionsError = (instructions: unknown): string | undefined =>
  instructions !== undefined && typeof instructions !== 'string'
    ? 'Group instructions must be a string'
    : undefined;

const getSkillsDeliveryError = (skillsDelivery: unknown): string | undefined =>
  skillsDelivery !== undefined &&
  !isSkillsDeliveryMode(skillsDelivery)
    ? `Group skillsDelivery must be one of: ${SKILLS_DELIVERY_MODES.join(', ')}`
    : undefined;

export const getGroups = async (_: Request, res: Response): Promise<void> => {
  try {
    const groups = await getAllGroups();
    const response: ApiResponse = {
      success: true,
      data: groups,
    };
    res.json(response);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to get groups information',
    });
  }
};

// Get a specific group by ID
export const getGroup = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({
        success: false,
        message: 'Group ID is required',
      });
      return;
    }

    const group = await getGroupByIdOrName(id);
    if (!group) {
      res.status(404).json({
        success: false,
        message: 'Group not found',
      });
      return;
    }

    const response: ApiResponse = {
      success: true,
      data: group,
    };
    res.json(response);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to get group information',
    });
  }
};

// Create a new group
export const createNewGroup = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      description,
      instructions,
      skillsDelivery,
      servers,
      visibility,
      sharedWithUsers,
      sharedWithUserGroups,
    } = req.body;
    const name = trimGroupName(req.body.name);
    const accessError =
      getSmartRoutingNameError(name) ||
      validateGroupAccess({ visibility, sharedWithUsers, sharedWithUserGroups }) ||
      getInstructionsError(instructions) ||
      getSkillsDeliveryError(skillsDelivery);
    if (accessError) {
      res.status(400).json({ success: false, message: accessError });
      return;
    }
    if (name === undefined || name === null) {
      res.status(400).json({
        success: false,
        message: 'Group name is required',
      });
      return;
    }
    const nameError = getGroupNameError(name);
    if (nameError) {
      res.status(400).json({ success: false, message: nameError });
      return;
    }

    const serverList = Array.isArray(servers) ? servers : [];
    const validationError = validateGroupServersConfig(serverList);
    if (validationError) {
      res.status(400).json({
        success: false,
        message: validationError,
      });
      return;
    }

    // Set owner property - use current user's username, default to 'admin'
    const currentUser = (req as any).user;
    const owner = currentUser?.username || 'admin';

    const newGroup = await createGroup(name, description, serverList, owner, {
      visibility,
      sharedWithUsers,
      sharedWithUserGroups,
      instructions,
      skillsDelivery,
    });
    if (!newGroup) {
      res.status(400).json({
        success: false,
        message: 'Failed to create group or group name already exists',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'group.create',
      targetType: 'group',
      targetId: newGroup.id,
      changedFields: Object.keys(req.body ?? {}),
      changedFieldAllowlist: GROUP_AUDIT_FIELDS,
      detail: {
        groupName: newGroup.name,
        serverCount: newGroup.servers?.length ?? 0,
      },
    });

    const response: ApiResponse = {
      success: true,
      data: await presentGroup(newGroup),
      message: 'Group created successfully',
    };
    res.status(201).json(response);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Batch create groups - validates and creates multiple groups in one request
export const batchCreateGroups = async (req: Request, res: Response): Promise<void> => {
  try {
    const { groups } = req.body as BatchCreateGroupsRequest;

    // Validate request body
    if (!groups || !Array.isArray(groups)) {
      res.status(400).json({
        success: false,
        message: 'Request body must contain a "groups" array',
      });
      return;
    }

    if (groups.length === 0) {
      res.status(400).json({
        success: false,
        message: 'Groups array cannot be empty',
      });
      return;
    }

    // Helper function to validate a single group configuration
    const validateGroupConfig = (group: AddGroupRequest): { valid: boolean; message?: string } => {
      const nameError = getGroupNameError(group.name);
      if (nameError) {
        return { valid: false, message: nameError };
      }

      if (group.description !== undefined && typeof group.description !== 'string') {
        return { valid: false, message: 'Group description must be a string' };
      }

      const instructionsError = getInstructionsError(group.instructions);
      if (instructionsError) {
        return { valid: false, message: instructionsError };
      }

      const skillsDeliveryError = getSkillsDeliveryError(group.skillsDelivery);
      if (skillsDeliveryError) {
        return { valid: false, message: skillsDeliveryError };
      }

      if (group.servers !== undefined && !Array.isArray(group.servers)) {
        return { valid: false, message: 'Group servers must be an array' };
      }

      // Validate server configurations if provided in new format
      if (group.servers) {
        for (const server of group.servers) {
          if (typeof server === 'object' && server !== null) {
            if (!server.name || typeof server.name !== 'string') {
              return {
                valid: false,
                message: 'Server configuration must have a name property',
              };
            }

            if (!isValidPreserveToolNames(server.preserveToolNames)) {
              return {
                valid: false,
                message: 'Server preserveToolNames must be a boolean when provided',
              };
            }

            if (!isValidServerAlias(server.alias)) {
              return {
                valid: false,
                message: 'Server alias must be a string when provided',
              };
            }

            if (!isValidPinnedTools(server.pinnedTools)) {
              return { valid: false, message: PINNED_TOOLS_MESSAGE };
            }

            if (
              !isValidCapabilitySelection(server.tools) ||
              !isValidCapabilitySelection(server.prompts) ||
              !isValidCapabilitySelection(server.resources)
            ) {
              return {
                valid: false,
                message:
                  'Server tools, prompts, and resources must each be "all" or an array of names',
              };
            }
          }
        }
      }

      return { valid: true };
    };

    // Process each group
    const results: BatchGroupResult[] = [];
    const createdIds: string[] = [];
    let successCount = 0;
    let failureCount = 0;

    // Get current user for owner field
    const currentUser = (req as any).user;
    const defaultOwner = currentUser?.username || 'admin';

    for (const rawGroupData of groups) {
      const groupData = { ...rawGroupData, name: trimGroupName(rawGroupData.name) };
      const {
        name,
        description,
        instructions,
        skillsDelivery,
        servers,
        visibility,
        sharedWithUsers,
        sharedWithUserGroups,
      } = groupData;

      // Validate group configuration
      const accessError =
        getSmartRoutingNameError(groupData.name) || validateGroupAccess(groupData);
      const validation = accessError
        ? { valid: false, message: accessError }
        : validateGroupConfig(groupData);
      if (!validation.valid) {
        results.push({
          name: name || 'unknown',
          success: false,
          message: validation.message,
        });
        failureCount++;
        continue;
      }

      try {
        const serverList = Array.isArray(servers) ? servers : [];
        const newGroup = await createGroup(name, description, serverList, defaultOwner, {
          visibility,
          sharedWithUsers,
          sharedWithUserGroups,
          instructions,
          skillsDelivery,
        });

        if (newGroup) {
          results.push({
            name,
            success: true,
            message: 'Group created successfully',
          });
          createdIds.push(newGroup.id);
          successCount++;
        } else {
          results.push({
            name,
            success: false,
            message: 'Failed to create group or group name already exists',
          });
          failureCount++;
        }
      } catch (error) {
        results.push({
          name,
          success: false,
          message: error instanceof Error ? error.message : 'Failed to create group',
        });
        failureCount++;
      }
    }

    // Return response
    const response: BatchCreateGroupsResponse = {
      success: successCount > 0,
      successCount,
      failureCount,
      results,
    };

    if (createdIds.length > 0) {
      await recordAuditEvent(req, {
        action: 'group.batch_create',
        targetType: 'group',
        targetId: 'batch',
        detail: {
          count: createdIds.length,
          targetIds: createdIds,
          skippedCount: failureCount,
        },
      });
    }

    // Use 207 Multi-Status if there were partial failures, 200 if all succeeded
    const statusCode = failureCount > 0 && successCount > 0 ? 207 : successCount > 0 ? 200 : 400;
    res.status(statusCode).json(response);
  } catch (error) {
    logger.error('Batch create groups error:', error);
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Update an existing group
export const updateExistingGroup = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      description,
      instructions,
      skillsDelivery,
      servers,
      visibility,
      sharedWithUsers,
      sharedWithUserGroups,
    } = req.body;
    const name = trimGroupName(req.body.name);
    const accessError =
      getSmartRoutingNameError(name) ||
      validateGroupAccess({ visibility, sharedWithUsers, sharedWithUserGroups }) ||
      getInstructionsError(instructions) ||
      getSkillsDeliveryError(skillsDelivery) ||
      (name !== undefined ? getGroupNameError(name) : undefined);
    if (accessError) {
      res.status(400).json({ success: false, message: accessError });
      return;
    }
    if (!id) {
      res.status(400).json({
        success: false,
        message: 'Group ID is required',
      });
      return;
    }

    // Allow updating servers along with other fields
    const updateData: Partial<IGroup> = {};
    if (visibility !== undefined) updateData.visibility = visibility;
    if (sharedWithUserGroups !== undefined)
      updateData.sharedWithUserGroups = [
        ...new Set<string>(sharedWithUserGroups.map((name: string) => name.trim())),
      ];
    if (sharedWithUsers !== undefined)
      updateData.sharedWithUsers = [
        ...new Set<string>(sharedWithUsers.map((name: string) => name.trim())),
      ];
    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;
    if (instructions !== undefined) updateData.instructions = instructions;
    if (skillsDelivery !== undefined) updateData.skillsDelivery = skillsDelivery;
    if (servers !== undefined) {
      const validationError = validateGroupServersConfig(servers);
      if (validationError) {
        res.status(400).json({
          success: false,
          message: validationError,
        });
        return;
      }
      updateData.servers = servers;
    }

    if (Object.keys(updateData).length === 0) {
      res.status(400).json({
        success: false,
        message:
          'At least one field (name, description, instructions, skillsDelivery, servers, visibility, or sharedWithUsers) is required to update',
      });
      return;
    }

    const updatedGroup = await updateGroup(id, updateData);
    if (!updatedGroup) {
      res.status(404).json({
        success: false,
        message: 'Group not found or name already exists',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'group.update',
      targetType: 'group',
      targetId: updatedGroup.id,
      changedFields: Object.keys(updateData),
      changedFieldAllowlist: GROUP_AUDIT_FIELDS,
      detail: {
        groupName: updatedGroup.name,
      },
    });

    const response: ApiResponse = {
      success: true,
      data: await presentGroup(updatedGroup),
      message: 'Group updated successfully',
    };
    res.json(response);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Update servers in a group (batch update) - supports both string[] and server config format
export const updateGroupServersBatch = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { servers } = req.body;

    if (!id) {
      res.status(400).json({
        success: false,
        message: 'Group ID is required',
      });
      return;
    }

    if (!Array.isArray(servers)) {
      res.status(400).json({
        success: false,
        message: 'Servers must be an array of server names or server configurations',
      });
      return;
    }

    // Validate server configurations if provided in new format
    for (const server of servers) {
      if (typeof server === 'object' && server !== null) {
        if (!server.name || typeof server.name !== 'string') {
          res.status(400).json({
            success: false,
            message: 'Each server configuration must have a valid name',
          });
          return;
        }
        if (!isValidPreserveToolNames(server.preserveToolNames)) {
          res
            .status(400)
            .json({
              success: false,
              message: 'Server preserveToolNames must be a boolean when provided',
            });
          return;
        }

        if (!isValidServerAlias(server.alias)) {
          res.status(400).json({
            success: false,
            message: 'Server alias must be a string when provided',
          });
          return;
        }
        if (!isValidPinnedTools(server.pinnedTools)) {
          res.status(400).json({ success: false, message: PINNED_TOOLS_MESSAGE });
          return;
        }
        if (
          !isValidCapabilitySelection(server.tools) ||
          !isValidCapabilitySelection(server.prompts) ||
          !isValidCapabilitySelection(server.resources)
        ) {
          res.status(400).json({
            success: false,
            message: 'Tools, prompts, and resources must each be "all" or an array of strings',
          });
          return;
        }
      }
    }

    const updatedGroup = await updateGroupServers(id, servers);
    if (!updatedGroup) {
      res.status(404).json({
        success: false,
        message: 'Group not found',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'group.servers.update',
      targetType: 'group',
      targetId: updatedGroup.id,
      changedFields: ['servers'],
      changedFieldAllowlist: GROUP_AUDIT_FIELDS,
      detail: {
        groupName: updatedGroup.name,
        serverCount: servers.length,
      },
    });

    const response: ApiResponse = {
      success: true,
      data: await presentGroup(updatedGroup),
      message: 'Group servers updated successfully',
    };
    res.json(response);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Delete a group
export const deleteExistingGroup = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({
        success: false,
        message: 'Group ID is required',
      });
      return;
    }

    const existingGroup = await getGroupByIdOrName(id);
    const success = await deleteGroup(id);
    if (!success) {
      res.status(404).json({
        success: false,
        message: 'Group not found or failed to delete',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'group.delete',
      targetType: 'group',
      targetId: existingGroup?.id ?? id,
      detail: existingGroup?.name ? { groupName: existingGroup.name } : undefined,
    });

    res.json({
      success: true,
      message: 'Group deleted successfully',
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Add server to a group
export const addServerToExistingGroup = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { serverName } = req.body;
    if (!id) {
      res.status(400).json({
        success: false,
        message: 'Group ID is required',
      });
      return;
    }

    if (!serverName) {
      res.status(400).json({
        success: false,
        message: 'Server name is required',
      });
      return;
    }

    const updatedGroup = await addServerToGroup(id, serverName);
    if (!updatedGroup) {
      res.status(404).json({
        success: false,
        message: 'Group or server not found',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'group.server.add',
      targetType: 'group',
      targetId: updatedGroup.id,
      changedFields: ['servers'],
      changedFieldAllowlist: GROUP_AUDIT_FIELDS,
      detail: {
        groupName: updatedGroup.name,
        serverName,
      },
    });

    const response: ApiResponse = {
      success: true,
      data: await presentGroup(updatedGroup),
      message: 'Server added to group successfully',
    };
    res.json(response);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Remove server from a group
export const removeServerFromExistingGroup = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id, serverName } = req.params;
    if (!id || !serverName) {
      res.status(400).json({
        success: false,
        message: 'Group ID and server name are required',
      });
      return;
    }

    const updatedGroup = await removeServerFromGroup(id, serverName);
    if (!updatedGroup) {
      res.status(404).json({
        success: false,
        message: 'Group not found',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'group.server.remove',
      targetType: 'group',
      targetId: updatedGroup.id,
      changedFields: ['servers'],
      changedFieldAllowlist: GROUP_AUDIT_FIELDS,
      detail: {
        groupName: updatedGroup.name,
        serverName,
      },
    });

    const response: ApiResponse = {
      success: true,
      data: await presentGroup(updatedGroup),
      message: 'Server removed from group successfully',
    };
    res.json(response);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Get servers in a group
export const getGroupServers = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({
        success: false,
        message: 'Group ID is required',
      });
      return;
    }

    const group = await getGroupByIdOrName(id);
    if (!group) {
      res.status(404).json({
        success: false,
        message: 'Group not found',
      });
      return;
    }

    const response: ApiResponse = {
      success: true,
      data: group.servers,
    };
    res.json(response);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to get group servers',
    });
  }
};

// Get server configurations in a group (including tool selections)
export const getGroupServerConfigs = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({
        success: false,
        message: 'Group ID is required',
      });
      return;
    }

    const serverConfigs = await getServerConfigsInGroup(id);
    const response: ApiResponse = {
      success: true,
      data: serverConfigs,
    };
    res.json(response);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to get group server configurations',
    });
  }
};

// Get specific server configuration in a group
export const getGroupServerConfig = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id, serverName } = req.params;
    if (!id || !serverName) {
      res.status(400).json({
        success: false,
        message: 'Group ID and server name are required',
      });
      return;
    }

    const serverConfig = await getServerConfigInGroup(id, serverName);
    if (!serverConfig) {
      res.status(404).json({
        success: false,
        message: 'Server not found in group',
      });
      return;
    }

    const response: ApiResponse = {
      success: true,
      data: serverConfig,
    };
    res.json(response);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to get server configuration',
    });
  }
};

// Update tools for a specific server in a group
export const updateGroupServerTools = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id, serverName } = req.params;
    const { tools } = req.body;

    if (!id || !serverName) {
      res.status(400).json({
        success: false,
        message: 'Group ID and server name are required',
      });
      return;
    }

    // Validate tools parameter
    if (
      tools !== 'all' &&
      (!Array.isArray(tools) || !tools.every((tool) => typeof tool === 'string'))
    ) {
      res.status(400).json({
        success: false,
        message: 'Tools must be "all" or an array of strings',
      });
      return;
    }

    const updatedGroup = await updateServerToolsInGroup(id, serverName, tools);
    if (!updatedGroup) {
      res.status(404).json({
        success: false,
        message: 'Group or server not found',
      });
      return;
    }

    await recordAuditEvent(req, {
      action: 'group.server.tools.update',
      targetType: 'group',
      targetId: updatedGroup.id,
      changedFields: ['servers'],
      changedFieldAllowlist: GROUP_AUDIT_FIELDS,
      detail: {
        groupName: updatedGroup.name,
        serverName,
      },
    });

    const response: ApiResponse = {
      success: true,
      data: await presentGroup(updatedGroup),
      message: 'Server tools updated successfully',
    };
    res.json(response);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Internal server error',
    });
  }
};

// Username-only candidates are restricted to the group owner/admin, like server sharing.
export const getGroupShareCandidates = async (req: Request, res: Response): Promise<void> => {
  try {
    const group = await getGroupDao().findById(req.params.id);
    if (!group || !canMutateGroup(group)) {
      res.status(404).json({ success: false, message: 'Group not found' });
      return;
    }
    const users = await getUserDao().findAll();
    res.json({
      success: true,
      userGroups: [...new Set(users.flatMap((user) => user.userGroups ?? []))].sort(),
      data: users
        .map((user) => user.username)
        .filter((username) => username !== group.owner)
        .sort((a, b) => a.localeCompare(b)),
    });
  } catch (error) {
    logger.error('Failed to get group share candidates:', error);
    res.status(500).json({ success: false, message: 'Failed to get group share candidates' });
  }
};
