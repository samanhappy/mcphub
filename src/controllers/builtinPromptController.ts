import { Request, Response } from 'express';
import { ApiResponse, BuiltinPrompt } from '../types/index.js';
import { getBuiltinPromptDao } from '../dao/index.js';
import { evaluateManagementPermission } from '../middlewares/managementPermission.js';
import {
  filterVisibleBuiltinItems,
  presentVisibleBuiltinItem,
  validPublicationGroups,
} from '../services/builtinPublication.js';
import { broadcastPromptListChanged } from '../services/mcpService.js';
import { logger } from '../utils/logger.js';
import { getContentPolicy } from '../services/mcpContentPolicy.js';
import { withDashboardContentContext } from './dashboardContentContext.js';

const requirePromptManage = async (req: Request, res: Response): Promise<boolean> => {
  if (!(await evaluateManagementPermission(req, 'prompt.manage'))) {
    res.status(403).json({
      success: false,
      message: 'Admin privileges required',
    });
    return false;
  }
  return true;
};

/**
 * List built-in prompts visible to the requesting user
 */
export const listBuiltinPrompts = async (req: Request, res: Response): Promise<void> => {
  try {
    const prompts = await withDashboardContentContext(req, async () => {
      const visible = await filterVisibleBuiltinItems(
        await getBuiltinPromptDao().findAll(),
        (req as any).user,
      );
      const policy = await getContentPolicy('');
      const target = (prompt: BuiltinPrompt) => ({ id: prompt.id, name: prompt.name });
      // Configuration lists contain templates, not just discovery metadata.
      return policy.filter(
        'prompt.get',
        await policy.filter('prompt.discover', visible, target),
        target,
      );
    });
    const response: ApiResponse<BuiltinPrompt[]> = {
      success: true,
      data: prompts,
    };
    res.json(response);
  } catch (error) {
    logger.error('Error listing built-in prompts:', error);
    res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to list built-in prompts',
    });
  }
};

/**
 * Get a single built-in prompt by ID
 */
export const getBuiltinPrompt = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const prompt = await withDashboardContentContext(req, async () => {
      const visible = await presentVisibleBuiltinItem(
        await getBuiltinPromptDao().findById(id),
        (req as any).user,
      );
      if (!visible) return null;
      const policy = await getContentPolicy('');
      return (await policy.authorize('prompt.get', { id: visible.id, name: visible.name }))
        ? visible
        : null;
    });
    if (!prompt) {
      res.status(404).json({ success: false, message: 'Built-in prompt not found' });
      return;
    }
    const response: ApiResponse<BuiltinPrompt> = { success: true, data: prompt };
    res.json(response);
  } catch (error) {
    logger.error('Error getting built-in prompt:', error);
    res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to get built-in prompt',
    });
  }
};

/**
 * Create a new built-in prompt
 */
export const createBuiltinPrompt = async (req: Request, res: Response): Promise<void> => {
  if (!(await requirePromptManage(req, res))) return;
  try {
    if (!(await validPublicationGroups(req.body.groupIds))) {
      res.status(400).json({ success: false, message: 'Invalid publication group IDs' });
      return;
    }
    const { name, title, description, template, arguments: args, enabled } = req.body;
    if (!name || !template) {
      res.status(400).json({ success: false, message: 'name and template are required' });
      return;
    }
    const prompt = await getBuiltinPromptDao().create({
      name,
      title,
      description,
      template,
      arguments: args,
      groupIds: req.body.groupIds,
      enabled: enabled !== false,
    });
    const response: ApiResponse<BuiltinPrompt> = { success: true, data: prompt };
    broadcastPromptListChanged();
    res.status(201).json(response);
  } catch (error) {
    logger.error('Error creating built-in prompt:', error);
    const status = error instanceof Error && error.message.includes('already exists') ? 409 : 500;
    res.status(status).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to create built-in prompt',
    });
  }
};

/**
 * Update an existing built-in prompt
 */
export const updateBuiltinPrompt = async (req: Request, res: Response): Promise<void> => {
  if (!(await requirePromptManage(req, res))) return;
  try {
    const { id } = req.params;
    if (!(await validPublicationGroups(req.body.groupIds))) {
      res.status(400).json({ success: false, message: 'Invalid publication group IDs' });
      return;
    }
    const updates = req.body;
    const prompt = await getBuiltinPromptDao().update(id, updates);
    if (!prompt) {
      res.status(404).json({ success: false, message: 'Built-in prompt not found' });
      return;
    }
    broadcastPromptListChanged();
    const response: ApiResponse<BuiltinPrompt> = { success: true, data: prompt };
    res.json(response);
  } catch (error) {
    logger.error('Error updating built-in prompt:', error);
    const status = error instanceof Error && error.message.includes('already exists') ? 409 : 500;
    res.status(status).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to update built-in prompt',
    });
  }
};

/**
 * Delete a built-in prompt
 */
export const deleteBuiltinPrompt = async (req: Request, res: Response): Promise<void> => {
  if (!(await requirePromptManage(req, res))) return;
  try {
    const { id } = req.params;
    const deleted = await getBuiltinPromptDao().delete(id);
    if (!deleted) {
      res.status(404).json({ success: false, message: 'Built-in prompt not found' });
      return;
    }
    res.json({ success: true, message: 'Built-in prompt deleted' });
  } catch (error) {
    logger.error('Error deleting built-in prompt:', error);
    res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : 'Failed to delete built-in prompt',
    });
  }
};

export async function setBuiltinPromptGroupLink(req: Request, res: Response): Promise<void> {
  if (!(await requirePromptManage(req, res))) return;
  const { id, groupId } = req.params;
  try {
    if (typeof req.body?.linked !== 'boolean' || !(await validPublicationGroups([groupId]))) {
      res.status(400).json({ success: false, message: 'Invalid group or membership' });
      return;
    }
    const item = await getBuiltinPromptDao().setGroupLink(id, groupId, req.body.linked);
    if (!item) {
      res.status(404).json({ success: false, message: 'Built-in prompt not found' });
      return;
    }
    broadcastPromptListChanged();
    res.json({ success: true, data: item });
  } catch (error) {
    logger.error('Failed to change prompt group membership', error);
    res.status(500).json({ success: false, message: 'Failed to change group membership' });
  }
}
