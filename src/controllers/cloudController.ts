import { Request, Response } from 'express';
import { ApiResponse, CloudServer, CloudTool } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { requireAdmin } from '../utils/requireAdmin.js';
import { formatErrorForLogging } from '../utils/serialization.js';
import { getActivityLoggingService } from '../services/activityLoggingService.js';
import {
  getCloudServers,
  getCloudServerByName,
  getCloudServerTools,
  callCloudServerTool,
  getCloudCategories,
  getCloudTags,
  searchCloudServers,
  filterCloudServersByCategory,
  filterCloudServersByTag,
} from '../services/cloudService.js';

const MAX_ACTIVITY_IDENTIFIER_LENGTH = 255;
const CLOUD_ACTIVITY_SERVER_PREFIX = 'cloud:';
const MAX_CLOUD_SERVER_IDENTIFIER_LENGTH =
  MAX_ACTIVITY_IDENTIFIER_LENGTH - CLOUD_ACTIVITY_SERVER_PREFIX.length;

const safeDecodeParam = (value: string | undefined): string => {
  if (!value) {
    return '';
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const sanitizeAuditIdentifier = (value: string, maxLength: number): string => {
  let cleaned = '';
  for (let i = 0; i < value.length && cleaned.length < maxLength; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += value[i];
    }
  }
  return cleaned;
};

const formatCloudActivityServer = (serverName: string): string => {
  const sanitized = sanitizeAuditIdentifier(serverName, MAX_CLOUD_SERVER_IDENTIFIER_LENGTH);
  return sanitized
    ? `${CLOUD_ACTIVITY_SERVER_PREFIX}${sanitized}`
    : `${CLOUD_ACTIVITY_SERVER_PREFIX}unknown`;
};

const formatCloudActivityTool = (toolName: string): string =>
  sanitizeAuditIdentifier(toolName, MAX_ACTIVITY_IDENTIFIER_LENGTH) || 'unknown';

// Get all cloud market servers
export const getAllCloudServers = async (_: Request, res: Response): Promise<void> => {
  try {
    const cloudServers = await getCloudServers();
    const response: ApiResponse<CloudServer[]> = {
      success: true,
      data: cloudServers,
    };
    res.json(response);
  } catch (error) {
    logger.error('Error getting cloud market servers:', error);
    const errorMessage =
      error instanceof Error ? error.message : 'Failed to get cloud market servers';
    res.status(500).json({
      success: false,
      message: errorMessage,
    });
  }
};

// Get a specific cloud market server by name
export const getCloudServer = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.params;
    if (!name) {
      res.status(400).json({
        success: false,
        message: 'Server name is required',
      });
      return;
    }

    const server = await getCloudServerByName(name);
    if (!server) {
      res.status(404).json({
        success: false,
        message: 'Cloud server not found',
      });
      return;
    }

    // Fetch tools for this server
    try {
      const tools = await getCloudServerTools(server.server_key);
      server.tools = tools;
    } catch (toolError) {
      logger.warn(`Failed to fetch tools for server ${server.name}:`, toolError);
      // Continue without tools
    }

    const response: ApiResponse<CloudServer> = {
      success: true,
      data: server,
    };
    res.json(response);
  } catch (error) {
    logger.error('Error getting cloud market server:', error);
    const errorMessage =
      error instanceof Error ? error.message : 'Failed to get cloud market server';
    res.status(500).json({
      success: false,
      message: errorMessage,
    });
  }
};

// Get all cloud market categories
export const getAllCloudCategories = async (_: Request, res: Response): Promise<void> => {
  try {
    const categories = await getCloudCategories();
    const response: ApiResponse<string[]> = {
      success: true,
      data: categories,
    };
    res.json(response);
  } catch (error) {
    logger.error('Error getting cloud market categories:', error);
    const errorMessage =
      error instanceof Error ? error.message : 'Failed to get cloud market categories';
    res.status(500).json({
      success: false,
      message: errorMessage,
    });
  }
};

// Get all cloud market tags
export const getAllCloudTags = async (_: Request, res: Response): Promise<void> => {
  try {
    const tags = await getCloudTags();
    const response: ApiResponse<string[]> = {
      success: true,
      data: tags,
    };
    res.json(response);
  } catch (error) {
    logger.error('Error getting cloud market tags:', error);
    const errorMessage = error instanceof Error ? error.message : 'Failed to get cloud market tags';
    res.status(500).json({
      success: false,
      message: errorMessage,
    });
  }
};

// Search cloud market servers
export const searchCloudServersByQuery = async (req: Request, res: Response): Promise<void> => {
  try {
    const query = req.query.query as string;
    if (!query || query.trim() === '') {
      res.status(400).json({
        success: false,
        message: 'Search query is required',
      });
      return;
    }

    const servers = await searchCloudServers(query);
    const response: ApiResponse<CloudServer[]> = {
      success: true,
      data: servers,
    };
    res.json(response);
  } catch (error) {
    logger.error('Error searching cloud market servers:', error);
    const errorMessage =
      error instanceof Error ? error.message : 'Failed to search cloud market servers';
    res.status(500).json({
      success: false,
      message: errorMessage,
    });
  }
};

// Get cloud market servers by category
export const getCloudServersByCategory = async (req: Request, res: Response): Promise<void> => {
  try {
    const { category } = req.params;
    if (!category) {
      res.status(400).json({
        success: false,
        message: 'Category is required',
      });
      return;
    }

    const servers = await filterCloudServersByCategory(category);
    const response: ApiResponse<CloudServer[]> = {
      success: true,
      data: servers,
    };
    res.json(response);
  } catch (error) {
    logger.error('Error getting cloud market servers by category:', error);
    const errorMessage =
      error instanceof Error ? error.message : 'Failed to get cloud market servers by category';
    res.status(500).json({
      success: false,
      message: errorMessage,
    });
  }
};

// Get cloud market servers by tag
export const getCloudServersByTag = async (req: Request, res: Response): Promise<void> => {
  try {
    const { tag } = req.params;
    if (!tag) {
      res.status(400).json({
        success: false,
        message: 'Tag is required',
      });
      return;
    }

    const servers = await filterCloudServersByTag(tag);
    const response: ApiResponse<CloudServer[]> = {
      success: true,
      data: servers,
    };
    res.json(response);
  } catch (error) {
    logger.error('Error getting cloud market servers by tag:', error);
    const errorMessage =
      error instanceof Error ? error.message : 'Failed to get cloud market servers by tag';
    res.status(500).json({
      success: false,
      message: errorMessage,
    });
  }
};

// Get tools for a specific cloud server
export const getCloudServerToolsList = async (req: Request, res: Response): Promise<void> => {
  try {
    // Decode URL-encoded parameter to handle slashes in server name
    const serverName = decodeURIComponent(req.params.serverName);
    if (!serverName) {
      res.status(400).json({
        success: false,
        message: 'Server name is required',
      });
      return;
    }

    const tools = await getCloudServerTools(serverName);
    const response: ApiResponse<CloudTool[]> = {
      success: true,
      data: tools,
    };
    res.json(response);
  } catch (error) {
    logger.error('Error getting cloud server tools:', error);
    const errorMessage =
      error instanceof Error ? error.message : 'Failed to get cloud server tools';
    res.status(500).json({
      success: false,
      message: errorMessage,
    });
  }
};

// Call a tool on a cloud server
export const callCloudTool = async (req: Request, res: Response): Promise<void> => {
  const user = (req as any).user as { username?: string } | undefined;
  const bearerKey = (req as any).bearerKey as { id?: string; name?: string } | undefined;
  const sourceIp = req.ip || req.socket?.remoteAddress;
  const activityLogger = getActivityLoggingService();

  if (!(await requireAdmin(req, res))) {
    const rawServerName = safeDecodeParam(req.params?.serverName);
    const rawToolName = safeDecodeParam(req.params?.toolName);
    await activityLogger.logToolCall({
      policy: { decision: 'deny', reason: 'admin-required' },
      server: formatCloudActivityServer(rawServerName),
      tool: formatCloudActivityTool(rawToolName),
      duration: 0,
      status: 'error',
      username: user?.username,
      keyId: bearerKey?.id,
      keyName: bearerKey?.name,
      sourceIp,
      errorMessage: 'Admin privileges required',
    });
    return;
  }

  let serverName: string;
  let toolName: string;
  try {
    // Decode URL-encoded parameters to handle slashes in server/tool names
    serverName = req.params?.serverName ? decodeURIComponent(req.params.serverName) : '';
    toolName = req.params?.toolName ? decodeURIComponent(req.params.toolName) : '';
  } catch {
    res.status(400).json({
      success: false,
      message: 'Invalid server or tool name encoding',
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

  if (!toolName) {
    res.status(400).json({
      success: false,
      message: 'Tool name is required',
    });
    return;
  }

  const rawArgs = req.body && typeof req.body === 'object' ? (req.body as any).arguments : undefined;
  const toolArgs =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const startTime = Date.now();

  const auditServer = formatCloudActivityServer(serverName);
  const auditTool = formatCloudActivityTool(toolName);

  try {
    const result = await callCloudServerTool(serverName, toolName, toolArgs);
    const isToolError = Boolean(result?.isError);
    await activityLogger.logToolCall({
      server: auditServer,
      tool: auditTool,
      duration: Date.now() - startTime,
      status: isToolError ? 'error' : 'success',
      input: toolArgs,
      output: result,
      username: user?.username,
      keyId: bearerKey?.id,
      keyName: bearerKey?.name,
      sourceIp,
      errorMessage: isToolError ? 'Tool returned error response' : undefined,
    });
    const response: ApiResponse = {
      success: true,
      data: result,
    };
    res.json(response);
  } catch (error) {
    logger.error('Error calling cloud server tool:', error);
    await activityLogger.logToolCall({
      server: auditServer,
      tool: auditTool,
      duration: Date.now() - startTime,
      status: 'error',
      input: toolArgs,
      username: user?.username,
      keyId: bearerKey?.id,
      keyName: bearerKey?.name,
      sourceIp,
      errorMessage: formatErrorForLogging(error),
    });
    const errorMessage =
      error instanceof Error ? error.message : 'Failed to call cloud server tool';
    res.status(500).json({
      success: false,
      message: errorMessage,
    });
  }
};
