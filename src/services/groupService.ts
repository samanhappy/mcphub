import { isGroupRouteId } from '../utils/routeGroup.js';
import { randomUUID } from 'node:crypto';
import { getGroupNameError, validateGroupAccess } from '../utils/groupAccess.js';
import { IGroup, IGroupServerConfig } from '../types/index.js';
import {
  broadcastToolListChanged,
  broadcastPromptListChanged,
  broadcastResourceListChanged,
} from './mcpService.js';
import { getDataService } from './services.js';
import { UserContextService } from './userContextService.js';
import { getGroupDao, getServerDao, getSystemConfigDao } from '../dao/index.js';
import { runAfterTransactionCommit, withDatabaseSavepoint } from '../db/transactionContext.js';
import { logger } from '../utils/logger.js';

// Group edits change capability exposure, not upstream connection configuration.
const broadcastGroupListsChanged = (): void => {
  void runAfterTransactionCommit(() => {
    broadcastToolListChanged();
    broadcastPromptListChanged();
    broadcastResourceListChanged();
  });
};

// Helper function to normalize group servers configuration
export const normalizeGroupServers = (
  servers: string[] | IGroupServerConfig[],
): IGroupServerConfig[] => {
  return servers.map((server) => {
    if (typeof server === 'string') {
      // Backward compatibility: string format means all tools
      return { name: server, tools: 'all', prompts: 'all', resources: 'all' };
    }
    // New format: ensure capability selections default to 'all' if not specified
    const alias = server.alias?.trim();
    // Only the controllers validate pinnedTools; template imports and hand-edited
    // settings reach this point unchecked, so keep string entries only.
    const pinnedTools = Array.isArray(server.pinnedTools)
      ? server.pinnedTools.filter((toolName): toolName is string => typeof toolName === 'string')
      : [];
    return {
      name: server.name,
      ...(alias ? { alias } : {}),
      ...(server.preserveToolNames === true ? { preserveToolNames: true } : {}),
      tools: server.tools || 'all',
      prompts: server.prompts || 'all',
      resources: server.resources || 'all',
      ...(server.skills ? { skills: server.skills } : {}),
      ...(pinnedTools.length > 0 ? { pinnedTools } : {}),
    };
  });
};

export const getGroupServerExposedName = (serverConfig: IGroupServerConfig): string => {
  return serverConfig.alias?.trim() || serverConfig.name;
};

const hasDuplicateExposedServerName = (servers: IGroupServerConfig[]): boolean => {
  const seen = new Set<string>();
  for (const server of servers) {
    const exposedName = getGroupServerExposedName(server);
    if (seen.has(exposedName)) {
      return true;
    }
    seen.add(exposedName);
  }
  return false;
};

export const canMutateGroup = (group: IGroup): boolean => {
  const currentUser = UserContextService.getInstance().getCurrentUser();

  if (!currentUser) {
    return false;
  }

  if (currentUser.isAdmin) {
    return true;
  }

  return group.owner === currentUser.username;
};

const getVisibleServerNames = async (): Promise<Set<string> | undefined> => {
  const currentUser = UserContextService.getInstance().getCurrentUser();
  if (!currentUser || currentUser.isAdmin) return undefined;

  const servers = await getServerDao().findAll();
  return new Set(
    getDataService()
      .filterData(servers)
      .map((server) => server.name),
  );
};

// Filter nested entries without mutating the persisted group. Apply on every API response.
export const presentGroup = async (
  group: IGroup,
  visibleServerNames?: Set<string>,
): Promise<IGroup> => {
  const currentUser = UserContextService.getInstance().getCurrentUser();
  if (!currentUser || currentUser.isAdmin) return group;
  const visible = visibleServerNames ?? (await getVisibleServerNames()) ?? new Set<string>();
  return {
    ...group,
    servers: (group.servers || []).filter((entry) =>
      visible.has(typeof entry === 'string' ? entry : entry.name),
    ) as IGroup['servers'],
  };
};

// Replacement edits affect only servers the caller can see. Hidden entries remain unchanged.
const mergeVisibleServers = async (
  servers: IGroup['servers'],
  existing: IGroup['servers'] = [],
): Promise<IGroupServerConfig[]> => {
  const allServers = await getServerDao().findAll();
  const visible = new Set(
    getDataService()
      .filterData(allServers)
      .map((server) => server.name),
  );
  const requested = normalizeGroupServers(servers).filter((server) => visible.has(server.name));
  const currentUser = UserContextService.getInstance().getCurrentUser();
  if (!currentUser || currentUser.isAdmin) return requested;
  return [
    ...normalizeGroupServers(existing).filter((server) => !visible.has(server.name)),
    ...requested,
  ];
};

// Get all groups
export const getAllGroups = async (): Promise<IGroup[]> => {
  const groupDao = getGroupDao();
  const groups = await groupDao.findAll();
  const dataService = getDataService();
  const visibleGroups = dataService.filterData ? dataService.filterData(groups) : groups;
  const visibleServerNames = await getVisibleServerNames();
  return Promise.all(visibleGroups.map((group) => presentGroup(group, visibleServerNames)));
};

// Get group by ID or name
export const getGroupByIdOrName = async (key: string): Promise<IGroup | undefined> => {
  const systemConfigDao = getSystemConfigDao();

  const systemConfig = await systemConfigDao.get();
  const routingConfig = {
    enableGlobalRoute: systemConfig?.routing?.enableGlobalRoute ?? true,
    enableGroupNameRoute: systemConfig?.routing?.enableGroupNameRoute ?? true,
  };

  const groups = await getAllGroups();
  return (
    groups.find((group) => group.id === key) ??
    groups.find((group) => routingConfig.enableGroupNameRoute && group.name === key)
  );
};

// Group names share a route namespace with server names and group UUIDs.
const conflictsWithRoute = async (name: string): Promise<boolean> =>
  isGroupRouteId(name) || (await getServerDao().findAll()).some((server) => server.name === name);

// Create a new group
export const createGroup = async (
  name: string,
  description?: string,
  servers: string[] | IGroupServerConfig[] = [],
  owner?: string,
  access: Pick<
    IGroup,
    'visibility' | 'sharedWithUsers' | 'sharedWithUserGroups' | 'instructions' | 'skillsDelivery'
  > = {},
): Promise<IGroup | null> => {
  if (getGroupNameError(name)) return null;
  name = name.trim();

  return withDatabaseSavepoint(async () => {
    const groupDao = getGroupDao();

    if (validateGroupAccess(access)) return null;

    // Check if group with same name already exists
    const existingGroup = await groupDao.findByName(name);
    if (existingGroup || (await conflictsWithRoute(name))) {
      return null;
    }

    const validServers = await mergeVisibleServers(servers);
    if (hasDuplicateExposedServerName(validServers)) {
      return null;
    }

    const newGroup: IGroup = {
      id: randomUUID(),
      name,
      description,
      ...(access.instructions ? { instructions: access.instructions } : {}),
      ...(access.skillsDelivery ? { skillsDelivery: access.skillsDelivery } : {}),
      servers: validServers,
      owner: owner || 'admin',
      visibility: access.visibility ?? 'private',
      sharedWithUsers: [...new Set(access.sharedWithUsers?.map((name) => name.trim()) || [])],
      sharedWithUserGroups: [
        ...new Set(access.sharedWithUserGroups?.map((name) => name.trim()) || []),
      ],
    };

    const createdGroup = await groupDao.create(newGroup);
    return createdGroup;
  }).catch((error) => {
    logger.error('Failed to create group:', error);
    return null;
  });
};

// Update an existing group
export const updateGroup = async (id: string, data: Partial<IGroup>): Promise<IGroup | null> => {
  try {
    const groupDao = getGroupDao();

    const existingGroup = await groupDao.findById(id);
    if (validateGroupAccess(data)) return null;
    if (!existingGroup || !canMutateGroup(existingGroup)) {
      return null;
    }

    if (data.name !== undefined) {
      if (getGroupNameError(data.name)) return null;
      data = { ...data, name: data.name.trim() };
    }

    // Check for name uniqueness if name is being updated
    if (data.name !== undefined && data.name !== existingGroup.name) {
      const groupWithName = await groupDao.findByName(data.name);
      if (groupWithName || (await conflictsWithRoute(data.name))) {
        return null;
      }
    }

    // If servers array is provided, validate server existence and normalize format
    if (data.servers) {
      const servers = await mergeVisibleServers(data.servers, existingGroup.servers);
      data = { ...data, servers };
      if (hasDuplicateExposedServerName(servers)) {
        return null;
      }
    }

    // A rename also moves bearer key scopes to the new name in the same atomic write, and
    // is rejected if the new name equals a group ID (keys match groups by name or ID).
    const renamed = data.name !== undefined && data.name !== existingGroup.name;
    const updatedGroup = renamed
      ? await groupDao.updateWithKeyScopes(id, data)
      : await groupDao.update(id, data);

    if (updatedGroup) {
      broadcastGroupListsChanged();
    }

    return updatedGroup;
  } catch (error) {
    logger.error(`Failed to update group ${id}:`, error);
    return null;
  }
};

// Update servers in a group (batch update)
// Update group servers (maintaining backward compatibility)
export const updateGroupServers = async (
  groupId: string,
  servers: string[] | IGroupServerConfig[],
): Promise<IGroup | null> => {
  try {
    const groupDao = getGroupDao();

    const existingGroup = await groupDao.findById(groupId);
    if (!existingGroup || !canMutateGroup(existingGroup)) {
      return null;
    }

    const validServers = await mergeVisibleServers(servers, existingGroup.servers);
    if (hasDuplicateExposedServerName(validServers)) {
      return null;
    }

    const updatedGroup = await groupDao.update(groupId, { servers: validServers });

    if (updatedGroup) {
      broadcastGroupListsChanged();
    }

    return updatedGroup;
  } catch (error) {
    logger.error(`Failed to update servers for group ${groupId}:`, error);
    return null;
  }
};

// Delete a group
export const deleteGroup = async (id: string): Promise<boolean> => {
  try {
    const groupDao = getGroupDao();

    const existingGroup = await groupDao.findById(id);
    if (!existingGroup || !canMutateGroup(existingGroup)) {
      return false;
    }

    const deleted = await groupDao.delete(id);
    if (deleted) {
      await runAfterTransactionCommit(async () => {
        try {
          const { removeTarget } = await import('./plugins/gitTarget.js');
          removeTarget(existingGroup.id);
        } catch {
          logger.error('Failed to remove Git marketplace settings', { groupId: existingGroup.id });
        }
      });
    }
    return deleted;
  } catch (error) {
    logger.error(`Failed to delete group ${id}:`, error);
    return false;
  }
};

// Add server to group
export const addServerToGroup = async (
  groupId: string,
  serverName: string,
): Promise<IGroup | null> => {
  try {
    const groupDao = getGroupDao();
    const serverDao = getServerDao();

    // Verify server exists
    const server = await serverDao.findById(serverName);
    if (!server || getDataService().filterData([server]).length === 0) {
      return null;
    }

    const group = await groupDao.findById(groupId);
    if (!group || !canMutateGroup(group)) {
      return null;
    }

    const normalizedServers = normalizeGroupServers(group.servers);

    // Add server to group if not already in it
    if (!normalizedServers.some((s) => s.name === serverName)) {
      normalizedServers.push({ name: serverName, tools: 'all', prompts: 'all', resources: 'all' });
      if (hasDuplicateExposedServerName(normalizedServers)) {
        return null;
      }

      const updatedGroup = await groupDao.update(groupId, { servers: normalizedServers });

      if (updatedGroup) {
        broadcastGroupListsChanged();
      }

      return updatedGroup;
    }

    return group;
  } catch (error) {
    logger.error(`Failed to add server ${serverName} to group ${groupId}:`, error);
    return null;
  }
};

// Remove server from group
export const removeServerFromGroup = async (
  groupId: string,
  serverName: string,
): Promise<IGroup | null> => {
  try {
    const groupDao = getGroupDao();

    const group = await groupDao.findById(groupId);
    if (!group || !canMutateGroup(group)) {
      return null;
    }

    const server = await getServerDao().findById(serverName);
    if (!server || getDataService().filterData([server]).length === 0) return null;

    const normalizedServers = normalizeGroupServers(group.servers);
    const filteredServers = normalizedServers.filter((server) => server.name !== serverName);

    const updatedGroup = await groupDao.update(groupId, { servers: filteredServers });

    if (updatedGroup) {
      broadcastGroupListsChanged();
    }

    return updatedGroup;
  } catch (error) {
    logger.error(`Failed to remove server ${serverName} from group ${groupId}:`, error);
    return null;
  }
};

const getRawGroupForRoute = async (groupId: string) => {
  const dao = getGroupDao();
  return (isGroupRouteId(groupId) ? await dao.findById(groupId) : null) ?? dao.findByName(groupId);
};

// Data-plane capability filters must use the complete group selection. The directory
// helpers below strip servers the caller cannot see directly, which would drop a
// group-granted server's selected tools, prompts, resources, or Skills.
const getGroupForRead = async (
  groupId: string,
  options?: { raw?: boolean },
): Promise<IGroup | undefined | null> =>
  options?.raw ? await getRawGroupForRoute(groupId) : await getGroupByIdOrName(groupId);

// Get all servers in a group
export const getServersInGroup = async (
  groupId: string,
  options?: { raw?: boolean },
): Promise<string[]> => {
  const group = await getGroupForRead(groupId, options);
  if (!group) return [];
  const normalizedServers = normalizeGroupServers(group.servers);
  return normalizedServers.map((server) => server.name);
};

// Get server configuration from group (including tool selection)
export const getServerConfigInGroup = async (
  groupId: string,
  serverName: string,
  options?: { raw?: boolean },
): Promise<IGroupServerConfig | undefined> => {
  const group = await getGroupForRead(groupId, options);
  if (!group) return undefined;
  const normalizedServers = normalizeGroupServers(group.servers);
  return normalizedServers.find((server) => server.name === serverName);
};

// Get all server configurations in a group
export const getServerConfigsInGroup = async (
  groupId: string,
  options?: { raw?: boolean },
): Promise<IGroupServerConfig[]> => {
  const group = await getGroupForRead(groupId, options);
  if (!group) return [];
  return normalizeGroupServers(group.servers);
};

// Update tools selection for a specific server in a group
export const updateServerToolsInGroup = async (
  groupId: string,
  serverName: string,
  tools: string[] | 'all',
): Promise<IGroup | null> => {
  try {
    const groupDao = getGroupDao();
    const serverDao = getServerDao();

    const group = await groupDao.findById(groupId);
    if (!group || !canMutateGroup(group)) {
      return null;
    }

    // Verify server exists
    const server = await serverDao.findById(serverName);
    if (!server || getDataService().filterData([server]).length === 0) {
      return null;
    }

    const normalizedServers = normalizeGroupServers(group.servers);

    const serverIndex = normalizedServers.findIndex((s) => s.name === serverName);
    if (serverIndex === -1) {
      return null; // Server not in group
    }

    // Update the tools configuration for the server; like the dashboard editor,
    // a tool that is no longer selected loses its pin
    const serverConfig = normalizedServers[serverIndex];
    serverConfig.tools = tools;
    if (Array.isArray(tools) && serverConfig.pinnedTools) {
      const pinnedTools = serverConfig.pinnedTools.filter((toolName) => tools.includes(toolName));
      if (pinnedTools.length > 0) {
        serverConfig.pinnedTools = pinnedTools;
      } else {
        delete serverConfig.pinnedTools;
      }
    }

    const updatedGroup = await groupDao.update(groupId, { servers: normalizedServers });

    if (updatedGroup) {
      void runAfterTransactionCommit(() => {
        broadcastToolListChanged();
      });
    }

    return updatedGroup;
  } catch (error) {
    logger.error(`Failed to update tools for server ${serverName} in group ${groupId}:`, error);
    return null;
  }
};
