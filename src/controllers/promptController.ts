import { Request, Response } from 'express';
import { ApiResponse } from '../types/index.js';
import { handleGetPromptRequest } from '../services/mcpService.js';
import { logger } from '../utils/logger.js';
import { withDashboardContentContext } from './dashboardContentContext.js';

/**
 * Get a specific prompt by server and prompt name
 */
export const getPrompt = async (req: Request, res: Response): Promise<void> => {
  try {
    // Decode URL-encoded parameters to handle slashes in server/prompt names
    const serverName = decodeURIComponent(req.params.serverName);
    // Express already decodes route params once; preserve literal `%` sequences.
    const promptName = req.params.promptName;
    if (!serverName || !promptName) {
      res.status(400).json({
        success: false,
        message: 'serverName and promptName are required',
      });
      return;
    }

    const promptArgs = {
      params: { name: promptName, arguments: req.body.arguments },
    };
    const result = await withDashboardContentContext(req, () =>
      handleGetPromptRequest(promptArgs, { server: serverName }),
    );
    if (result.isError) {
      res.status(500).json({
        success: false,
        message: 'Failed to get prompt',
      });
      return;
    }

    const response: ApiResponse = {
      success: true,
      data: result,
    };

    res.json(response);
  } catch (error) {
    logger.error('Error getting prompt:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get prompt',
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    });
  }
};
