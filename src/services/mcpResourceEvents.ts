import { randomUUID } from 'node:crypto';
import { ProtocolError } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { LegacyMcpClient } from '../clients/legacyMcpClient.js';
import type { subscribeResourceForClient } from './mcpService.js';
import type { ResourceSubscriptionHandle } from './mcpResourceSubscriptions.js';

export const resourceUpdated = 'resource.updated';
const args = z.strictObject({ uri: z.string().regex(/^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]+$/) });
const schema = z.toJSONSchema(args);

export const resourceUpdatedDefinition = {
  name: resourceUpdated,
  description: 'A subscribed resource changed. Read the advertised URI to fetch the new contents.',
  inputSchema: schema,
  payloadSchema: schema,
};

// Adapt resource notifications at the stream boundary. All downstream frames go
// through the same bounded queue, delivery checks and Webhook retries as push events.
export function resourceEventStream(
  subscribe: typeof subscribeResourceForClient,
  target: { name: string; id: string },
  input: unknown,
  authorized: () => Promise<boolean>,
  verifyCallback?: () => Promise<boolean>,
) {
  const parsed = args.safeParse(input);
  if (!parsed.success) throw new ProtocolError(-32602, 'Expected a resource URI');
  const { uri } = parsed.data;
  let handle: ResourceSubscriptionHandle | undefined;

  const openEventStream: LegacyMcpClient['openEventStream'] = async (
    params,
    _headers,
    signal,
    receive,
  ) => {
    const heartbeatMs = Math.max(1000, Math.min(Number(params.heartbeatMs ?? 30000), 600000));
    const stopped = new AbortController();
    const done = AbortSignal.any([signal, stopped.signal]);
    // Only challenge a receiver after the URI has resolved to this server.
    // A revoked or expired pending grant must never activate after the challenge.
    let verified = !verifyCallback;
    const authorizeTarget = async () => {
      if (done.aborted || !(await authorized())) return false;
      if (!verified && verifyCallback) {
        verified = await verifyCallback();
        return verified && !done.aborted && (await authorized());
      }
      return !done.aborted;
    };
    const binding = await subscribe({
      uri,
      sessionId: 'event:' + randomUUID(),
      protocol: 'modern',
      eventTarget: { ...target, authorized: authorizeTarget },
      signal: done,
      onRevoked: () => stopped.abort(),
      deliver: ({ downstreamUri }) => {
        if (done.aborted || !handle) return;
        receive('notifications/events/event', {
          eventId: randomUUID(),
          name: resourceUpdated,
          timestamp: new Date().toISOString(),
          data: { uri: downstreamUri },
          cursor: null,
        });
      },
    });
    handle = binding;
    const timer = setInterval(
      () => receive('notifications/events/heartbeat', { cursor: null }),
      heartbeatMs,
    );
    timer.unref();
    try {
      if (done.aborted) return;
      receive('notifications/events/active', {
        heartbeatMs,
        cursor: null,
        truncated: params.cursor != null,
      });
      if (!done.aborted) {
        await new Promise<void>((resolve) =>
          done.addEventListener('abort', () => resolve(), { once: true }),
        );
      }
    } finally {
      clearInterval(timer);
      await binding.unsubscribe();
    }
  };
  return {
    openEventStream,
    // Once bound, the manager rechecks both permissions. Repeat this on each
    // queued delivery and retry, even if no new native notification arrives.
    check: () => (handle ? handle.isAuthorized() : authorized()),
  };
}
