import { Request, Response } from 'express';
import { ApiResponse, TemplateExportOptions } from '../types/index.js';
import {
  exportTemplate,
  exportGroupTemplate,
  importTemplate,
} from '../services/templateService.js';
import { recordAuditEvent } from '../services/auditService.js';
import { startImportedServers } from '../services/mcpService.js';
import { runAfterTransactionCommit } from '../db/transactionContext.js';
import { logger } from '../utils/logger.js';

// Export full configuration template
export const exportConfigTemplate = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, description, groupIds, includeDisabledServers } =
      req.body as TemplateExportOptions;

    if (!name) {
      res.status(400).json({
        success: false,
        message: 'Template name is required',
      } as ApiResponse);
      return;
    }

    const template = await exportTemplate({
      name,
      description,
      groupIds,
      includeDisabledServers: includeDisabledServers ?? false,
      requestingUser: (req as any).user,
    });

    res.json({
      success: true,
      data: template,
    } as ApiResponse);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to export configuration template',
    } as ApiResponse);
  }
};

// Export a single group as template
export const exportGroupAsTemplate = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name } = req.query;

    if (!id) {
      res.status(400).json({
        success: false,
        message: 'Group ID is required',
      } as ApiResponse);
      return;
    }

    const template = await exportGroupTemplate(
      id,
      name as string | undefined,
      (req as any).user,
    );

    if (!template) {
      res.status(404).json({
        success: false,
        message: 'Group not found',
      } as ApiResponse);
      return;
    }

    res.json({
      success: true,
      data: template,
    } as ApiResponse);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to export group template',
    } as ApiResponse);
  }
};

// Import a configuration template
export const importConfigTemplate = async (req: Request, res: Response): Promise<void> => {
  try {
    const template = req.body;

    if (!template || typeof template !== 'object') {
      res.status(400).json({
        success: false,
        message: 'Template data is required in request body',
      } as ApiResponse);
      return;
    }

    const currentUser = (req as any).user;
    const owner = currentUser?.username || 'admin';

    const result = await importTemplate(template, owner, currentUser);

    if (result.success) {
      await recordAuditEvent(req, {
        action: 'template.import',
        targetType: 'template',
        targetId: 'import',
        detail: {
          createdServers: result.serversCreated,
          createdGroups: result.groupsCreated,
          skippedCount: (result.serversSkipped ?? 0) + (result.groupsSkipped ?? 0),
        },
      });
    }

    const created = result.details.filter(
      ({ type, action }) => type === 'server' && action === 'created',
    );
    if (created.length > 0) {
      await runAfterTransactionCommit(() => {
        // Not awaited: connecting can take much longer than the import itself.
        startImportedServers(created).catch((error) => {
          logger.error('Failed to connect imported servers:', error);
        });
      });
    }

    const statusCode = result.success ? 200 : 400;
    res.status(statusCode).json({
      success: result.success,
      data: result,
      message: result.success
        ? `Imported ${result.serversCreated} servers and ${result.groupsCreated} groups`
        : 'Import failed - no items were created',
    } as ApiResponse);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to import configuration template',
    } as ApiResponse);
  }
};
