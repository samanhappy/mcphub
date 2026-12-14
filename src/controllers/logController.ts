// filepath: /Users/sunmeng/code/github/mcphub/src/controllers/logController.ts
import { Request, Response } from 'express';
import logService, { type LogStreamEvent } from '../services/logService.js';
import { logger } from '../utils/logger.js';
import { requireAdmin } from '../utils/requireAdmin.js';

type ServerFilter = { ok: true; serverName?: string } | { ok: false };

// `?server=<name>` narrows the logs to one upstream server. A repeated or empty
// key is rejected rather than silently widened to every server.
const readServerFilter = (req: Request, res: Response): ServerFilter => {
  const value = req.query?.server;
  if (value === undefined) return { ok: true };
  if (typeof value === 'string' && value !== '') return { ok: true, serverName: value };
  res.status(400).json({
    success: false,
    message: 'The server query parameter must be a single non-empty server name',
  });
  return { ok: false };
};

const belongsToServer = (event: LogStreamEvent, serverName: string): boolean =>
  event.type === 'log'
    ? event.log.serverName === serverName
    : event.progress.serverName === serverName;

// Get all logs
export const getAllLogs = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAdmin(req, res))) return;
  const filter = readServerFilter(req, res);
  if (!filter.ok) return;

  try {
    const logs = logService.getLogs(filter.serverName);
    res.json({ success: true, data: logs });
  } catch (error) {
    logger.error('Error getting logs:', error);
    res.status(500).json({ success: false, error: 'Error getting logs' });
  }
};

// Clear all logs
export const clearLogs = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAdmin(req, res))) return;

  try {
    logService.clearLogs();
    res.json({ success: true, message: 'Logs cleared successfully' });
  } catch (error) {
    logger.error('Error clearing logs:', error);
    res.status(500).json({ success: false, error: 'Error clearing logs' });
  }
};

// Stream logs via SSE
export const streamLogs = async (req: Request, res: Response): Promise<void> => {
  if (!(await requireAdmin(req, res))) return;
  const filter = readServerFilter(req, res);
  if (!filter.ok) return;
  const { serverName } = filter;

  try {
    // Set headers for SSE
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    // Send initial data
    const logs = logService.getLogs(serverName);
    res.write(`data: ${JSON.stringify({ type: 'initial', logs })}\n\n`);

    // Subscribe to log and auxiliary stream events
    const unsubscribe = logService.subscribeToStream((event) => {
      if (serverName !== undefined && !belongsToServer(event, serverName)) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    });

    // Handle client disconnect
    req.on('close', () => {
      unsubscribe();
      logger.log('Client disconnected from log stream');
    });
  } catch (error) {
    logger.error('Error streaming logs:', error);
    res.status(500).json({ success: false, error: 'Error streaming logs' });
  }
};
