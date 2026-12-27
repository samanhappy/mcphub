import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { ServerInfo } from '../types/index.js';
import { LegacyMcpClient } from '../clients/legacyMcpClient.js';
import { maxMcpEventBytes } from './mcpEventWebhook.js';

const cursor = z.string().nullable();
const error = z.object({ error: z.object({ code: z.number().int(), message: z.string() }) });
const frames = {
  active: z.object({
    cursor,
    truncated: z.boolean(),
    heartbeatMs: z.number().int().positive().max(600_000),
  }),
  heartbeat: z.object({ cursor }),
  event: z.object({
    eventId: z.string().min(1),
    name: z.string(),
    timestamp: z.iso.datetime({ offset: true }),
    data: z.json(),
    cursor: cursor.optional(),
  }),
  error,
  terminated: error,
};
type Kind = keyof typeof frames;
type EventFrame = { [K in Kind]: { kind: K; params: z.infer<(typeof frames)[K]> } }[Kind];

export type EventStreamSource =
  | Pick<ServerInfo, 'client'>
  | Pick<LegacyMcpClient, 'openEventStream'>;

export async function runEventStream(
  runtime: EventStreamSource,
  params: Record<string, unknown>,
  headers: Record<string, string>,
  signal: AbortSignal,
  authorized: () => Promise<boolean>,
  deliver: (frame: EventFrame) => Promise<void>,
  onStatus: (status: 'online' | 'reconnecting') => void,
) {
  let position = params.cursor;
  let retries = 0;
  let established = false;
  while (!signal.aborted && (await authorized())) {
    const connection = new AbortController();
    const combined = AbortSignal.any([signal, connection.signal]);
    let active = false;
    let ended = false;
    let failed = false;
    let disconnected = false;
    let pending = 0;
    let queue = Promise.resolve();
    let timeout = 10_000;
    const expire = () => {
      disconnected = true;
      connection.abort();
    };
    let timer = setTimeout(expire, timeout);
    const stop = () => {
      failed = true;
      connection.abort();
    };
    try {
      // Shared reconnects replace the client on the same authorized runtime.
      const client =
        'openEventStream' in runtime
          ? runtime
          : runtime.client instanceof LegacyMcpClient
            ? runtime.client
            : undefined;
      if (!client) throw new Error('Event client unavailable');
      await client.openEventStream(
        { ...params, cursor: position },
        headers,
        combined,
        (method, raw) => {
          if (ended || combined.aborted) return;
          const kind = method.slice('notifications/events/'.length) as Kind;
          if (
            !Object.prototype.hasOwnProperty.call(frames, kind) ||
            pending >= 32 ||
            Buffer.byteLength(JSON.stringify(raw)) > maxMcpEventBytes
          )
            return stop();
          const parsed = frames[kind].safeParse(raw);
          if (!parsed.success || (!active && kind !== 'active')) return stop();
          const frame = { kind, params: parsed.data } as EventFrame;
          if (frame.kind === 'event' && frame.params.name !== params.name) return stop();
          if (frame.kind === 'active') {
            active = true;
            timeout = 3 * frame.params.heartbeatMs;
          }
          if (kind === 'terminated') ended = true;
          clearTimeout(timer);
          timer = setTimeout(expire, timeout);
          pending++;
          queue = queue
            .then(async () => {
              if (failed || signal.aborted) return;
              if (!(await authorized()) || signal.aborted || failed) return stop();
              await deliver(frame);
              if ('cursor' in frame.params) position = frame.params.cursor;
              if (kind === 'active') {
                established = true;
                onStatus('online');
              }
              if (kind === 'event' || kind === 'heartbeat') retries = 0;
              if (kind === 'terminated') connection.abort();
            })
            .catch(stop)
            .finally(() => {
              pending--;
            });
        },
      );
    } catch {
      disconnected = true;
    } finally {
      clearTimeout(timer);
      await queue;
      connection.abort();
    }
    if (failed || !established) throw new Error('Invalid or unavailable event stream');
    if (ended || signal.aborted || !disconnected) return;
    if (retries >= 5) throw new Error('Event stream reconnect limit reached');
    onStatus('reconnecting');
    await delay(250 * 2 ** retries++ + Math.random() * 250, undefined, { signal });
  }
}
