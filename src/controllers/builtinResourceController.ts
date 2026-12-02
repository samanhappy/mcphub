import { Request, Response } from 'express';
import { ApiResponse, BuiltinResource } from '../types/index.js';
import { getBuiltinResourceDao } from '../dao/index.js';
import { handleReadResourceRequest } from '../services/mcpService.js';
import { requireAdmin } from '../utils/requireAdmin.js';
import { validPublicationGroups } from '../services/builtinPublication.js';
import { broadcastResourceListChanged } from '../services/mcpService.js';
import { logger } from '../utils/logger.js';

/**
 * List all built-in resources
 */
export const listBuiltinResources = async (_req: Request, res: Response): Promise<void> => {
  try {
    const resources = await getBuiltinResourceDao().findAll();
    const response: ApiResponse<BuiltinResource[]> = {
      success: true,
      data: resources,
    };
    res.json(response);
  } catch (error) {
    logger.error('Error listing built-in resources:', error);
    res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to list built-in resources',
    });
  }
};

/**
 * Get a single built-in resource by ID
 */
export const getBuiltinResource = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const resource = await getBuiltinResourceDao().findById(id);
    if (!resource) {
      res.status(404).json({ success: false, message: 'Built-in resource not found' });
      return;
    }
    const response: ApiResponse<BuiltinResource> = { success: true, data: resource };
    res.json(response);
  } catch (error) {
    logger.error('Error getting built-in resource:', error);
    res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to get built-in resource',
    });
  }
};

/**
 * Create a new built-in resource
 */
export const createBuiltinResource = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAdmin(req, res))) return;
  try {
    if (!(await validPublicationGroups(req.body.groupIds))) {
      res.status(400).json({ success: false, message: 'Invalid publication group IDs' });
      return;
    }
    const { uri, name, description, mimeType, content, enabled } = req.body;
    if (!uri || !content) {
      res.status(400).json({ success: false, message: 'uri and content are required' });
      return;
    }
    const resource = await getBuiltinResourceDao().create({
      uri,
      name,
      description,
      mimeType: mimeType || 'text/plain',
      content,
      groupIds: req.body.groupIds,
      enabled: enabled !== false,
    });
    const response: ApiResponse<BuiltinResource> = { success: true, data: resource };
    broadcastResourceListChanged();
    res.status(201).json(response);
  } catch (error) {
    logger.error('Error creating built-in resource:', error);
    const status = error instanceof Error && error.message.includes('already exists') ? 409 : 500;
    res.status(status).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to create built-in resource',
    });
  }
};

/**
 * Update an existing built-in resource
 */
export const updateBuiltinResource = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAdmin(req, res))) return;
  try {
    const { id } = req.params;
    if (!(await validPublicationGroups(req.body.groupIds))) {
      res.status(400).json({ success: false, message: 'Invalid publication group IDs' });
      return;
    }
    const updates = req.body;
    const resource = await getBuiltinResourceDao().update(id, updates);
    if (!resource) {
      res.status(404).json({ success: false, message: 'Built-in resource not found' });
      return;
    }
    broadcastResourceListChanged();
    const response: ApiResponse<BuiltinResource> = { success: true, data: resource };
    res.json(response);
  } catch (error) {
    logger.error('Error updating built-in resource:', error);
    const status = error instanceof Error && error.message.includes('already exists') ? 409 : 500;
    res.status(status).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to update built-in resource',
    });
  }
};

/**
 * Delete a built-in resource
 */
export const deleteBuiltinResource = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAdmin(req, res))) return;
  try {
    const { id } = req.params;
    const deleted = await getBuiltinResourceDao().delete(id);
    if (!deleted) {
      res.status(404).json({ success: false, message: 'Built-in resource not found' });
      return;
    }
    res.json({ success: true, message: 'Built-in resource deleted' });
  } catch (error) {
    logger.error('Error deleting built-in resource:', error);
    res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to delete built-in resource',
    });
  }
};

/**
 * Read a resource by URI (built-in or from a connected MCP server)
 */
export const readResource = async (req: Request, res: Response): Promise<void> => {
  try {
    const { uri } = req.body;
    if (!uri) {
      res.status(400).json({ success: false, message: 'uri is required' });
      return;
    }
    // Dashboard catalog reads are independent of an item's MCP publication scope.
    const resource = await getBuiltinResourceDao().findByUri(uri);
    const result =
      resource && resource.enabled !== false
        ? {
            contents: [
              {
                uri: resource.uri,
                mimeType: resource.mimeType || 'text/plain',
                text: resource.content,
              },
            ],
          }
        : await handleReadResourceRequest({ params: { uri } }, {});
    const response: ApiResponse = { success: true, data: result };
    res.json(response);
  } catch (error) {
    logger.error('Error reading resource:', error);
    res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to read resource',
    });
  }
};

export async function setBuiltinResourceGroupLink(req: Request, res: Response): Promise<void> {
  if (!(await requireAdmin(req, res))) return;
  const { id, groupId } = req.params;
  try {
    if (typeof req.body?.linked !== 'boolean' || !(await validPublicationGroups([groupId]))) {
      res.status(400).json({ success: false, message: 'Invalid group or membership' });
      return;
    }
    const item = await getBuiltinResourceDao().setGroupLink(id, groupId, req.body.linked);
    if (!item) {
      res.status(404).json({ success: false, message: 'Built-in resource not found' });
      return;
    }
    broadcastResourceListChanged();
    res.json({ success: true, data: item });
  } catch (error) {
    logger.error('Failed to change resource group membership', error);
    res.status(500).json({ success: false, message: 'Failed to change group membership' });
  }
}
