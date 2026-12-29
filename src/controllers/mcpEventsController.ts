import type { Request, Response } from 'express';
import { getSystemConfigDao } from '../dao/index.js';
import { runAfterTransactionCommit } from '../db/transactionContext.js';
import {
  authorizeMcpEventDelivery,
  applyMcpEventSettings,
  discoverMcpEventNames,
  getMcpEventCancellationFailures,
  defaultMcpEventsSettings,
  listMcpEventSubscriptions,
  mcpEventsAvailable,
  parseMcpEventsSettings,
  relayMcpEventWebhook,
  revokeMcpEventSubscription,
} from '../services/mcpEventsService.js';
import { UserContextService } from '../services/userContextService.js';
import { parseBearerAuthorization } from '../utils/bearerAuth.js';
import { logger } from '../utils/logger.js';

export async function checkMcpEventDelivery(req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  const token = parseBearerAuthorization(req.get('Authorization'));
  const status = token
    ? await authorizeMcpEventDelivery(token).catch(() => {
        logger.warn('MCP event delivery authorization is temporarily unavailable');
        return 'unavailable' as const;
      })
    : 'denied';
  if (status === 'pending' || status === 'unavailable') {
    res.set('Retry-After', status === 'pending' ? '1' : '5').sendStatus(503);
    return;
  }
  if (status === 'denied') {
    res.sendStatus(403);
    return;
  }
  res.sendStatus(204);
}

export async function receiveMcpEventRelay(req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  if (!Buffer.isBuffer(req.body)) {
    res.sendStatus(415);
    return;
  }
  try {
    const result = await relayMcpEventWebhook(req.params.relay, req.body, {
      id: req.get('webhook-id') ?? '',
      timestamp: req.get('webhook-timestamp') ?? '',
      signature: req.get('webhook-signature') ?? '',
      subscriptionId: req.get('x-mcp-subscription-id') ?? '',
    });
    if (result.challenge !== undefined) {
      res.status(result.status).json({ challenge: result.challenge });
      return;
    }
    res.sendStatus(result.status);
  } catch {
    res.set('Retry-After', '5').sendStatus(503);
  }
}

export async function getMcpEventsManagement(req: Request, res: Response) {
  const user = UserContextService.getInstance().getCurrentUser();
  if (!user) {
    res.sendStatus(403);
    return;
  }
  if (typeof req.query.server === 'string' && typeof req.query.serverId === 'string') {
    res.set('Cache-Control', 'no-store');
    if (!user.isAdmin || !mcpEventsAvailable()) {
      res.sendStatus(403);
      return;
    }
    const { getServerByName } = await import('../services/mcpService.js');
    const server = getServerByName(req.query.server);
    try {
      const names = server ? await discoverMcpEventNames(server, req.query.serverId) : [];
      res.json({ success: true, data: { names } });
    } catch {
      res.status(502).json({ success: false });
    }
    return;
  }
  const stored = user.isAdmin ? (await getSystemConfigDao().get()).routing?.events : undefined;
  const config = parseMcpEventsSettings(stored);
  res.set('Cache-Control', 'no-store').json({
    success: true,
    data: {
      settings: user.isAdmin
        ? config.success
          ? config.data
          : defaultMcpEventsSettings
        : undefined,
      cancellationFailures: user.isAdmin ? getMcpEventCancellationFailures() : undefined,
      available: mcpEventsAvailable(),
      subscriptions: listMcpEventSubscriptions(user),
    },
  });
}

export async function updateMcpEventsSettings(req: Request, res: Response) {
  if (!UserContextService.getInstance().isAdmin()) {
    res.sendStatus(403);
    return;
  }
  const settings = parseMcpEventsSettings(req.body);
  if (!settings.success) {
    res.status(400).json({ success: false, message: settings.error.issues[0].message });
    return;
  }
  if (settings.data.enabled && !mcpEventsAvailable()) {
    res
      .status(400)
      .json({ success: false, message: 'MCP Events require a single self-hosted instance' });
    return;
  }
  const dao = getSystemConfigDao();
  const { routing } = await dao.get();
  const previous = parseMcpEventsSettings(routing?.events);
  await dao.update({ routing: { ...routing, events: settings.data } });
  await runAfterTransactionCommit(() => applyMcpEventSettings(previous.data, settings.data));
  res.json({ success: true, data: settings.data });
}

export async function deleteMcpEventSubscription(req: Request, res: Response) {
  const user = UserContextService.getInstance().getCurrentUser();
  if (!user) {
    res.sendStatus(403);
    return;
  }
  revokeMcpEventSubscription(req.params.id, user);
  res.json({ success: true });
}
