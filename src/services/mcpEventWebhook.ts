import { createHmac, randomBytes } from 'node:crypto';
import { Agent, fetch } from 'undici';
import { z } from 'zod';
import { safeCompare } from '../utils/safeCompare.js';
import { assertSafeUrl, createSafeLookup } from '../utils/ssrf.js';

export const maxMcpEventBytes = 256 * 1024;
const callbackTimeoutMs = 5000;
const timestampToleranceSeconds = 300;
const dispatcher = new Agent({ connect: { lookup: createSafeLookup(undefined, []) } });

export const webhookMessageId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const challengeSchema = z.object({
  type: z.literal('verification'),
  challenge: z.string().min(1).max(512),
});
const eventSchema = z.union([
  z.object({
    eventId: z.string(),
    name: z.string(),
    timestamp: z.iso.datetime({ offset: true }),
    data: z.unknown(),
    cursor: z.string().nullable().optional(),
  }),
  z.object({ type: z.literal('gap'), cursor: z.string() }),
  z.object({
    type: z.literal('terminated'),
    error: z.object({ code: z.number(), message: z.string() }),
  }),
]);

const sign = (key: Buffer, id: string, timestamp: string, body: Buffer) =>
  `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest('base64')}`;

export interface McpEventWebhookHeaders {
  id: string;
  timestamp: string;
  signature: string;
  subscriptionId: string;
}

export function verifyMcpEventWebhook(raw: Buffer, headers: McpEventWebhookHeaders, key: Buffer) {
  if (
    Buffer.byteLength(raw) > maxMcpEventBytes ||
    !webhookMessageId.safeParse(headers.id).success ||
    !/^\d{1,13}$/.test(headers.timestamp) ||
    Math.abs(Date.now() / 1000 - Number(headers.timestamp)) > timestampToleranceSeconds ||
    !headers.subscriptionId ||
    !headers.signature ||
    headers.signature.length > 512
  )
    return undefined;

  const expectedSignature = sign(key, headers.id, headers.timestamp, raw);
  if (!headers.signature.split(' ').some((candidate) => safeCompare(candidate, expectedSignature)))
    return undefined;

  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return undefined;
  }
  const challenge = challengeSchema.safeParse(body);
  if (challenge.success) return challenge.data;
  const event = eventSchema.safeParse(body);
  return event.success ? event.data : undefined;
}

export interface McpEventCallback {
  url: string;
  key: Buffer;
  priorKey?: { value: Buffer; expiresAt: number };
}

export function updateMcpEventCallback(
  url: string,
  key: Buffer,
  previous?: McpEventCallback,
): McpEventCallback {
  if (!previous) return { url, key };
  return {
    url,
    key,
    priorKey: previous.key.equals(key)
      ? previous.priorKey
      : { value: previous.key, expiresAt: Date.now() + timestampToleranceSeconds * 1000 },
  };
}

export async function postMcpEventWebhook(
  callback: McpEventCallback,
  id: string,
  subscriptionId: string,
  body: Buffer,
) {
  const url = new URL(callback.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('Invalid MCP Events callback URL');
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signatures = [sign(callback.key, id, timestamp, body)];
  if (callback.priorKey && callback.priorKey.expiresAt > Date.now()) {
    signatures.push(sign(callback.priorKey.value, id, timestamp, body));
  }
  return fetch(url, {
    dispatcher,
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(callbackTimeoutMs),
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': timestamp,
      'webhook-signature': signatures.join(' '),
      'x-mcp-subscription-id': subscriptionId,
    },
    body,
  });
}

export async function verifyMcpEventCallback(callback: McpEventCallback, subscriptionId: string) {
  // Check address literals before activating the callback. The dedicated
  // dispatcher validates hostnames at every new connection.
  await assertSafeUrl(callback.url, { allowedCidrs: [] });
  const challenge = randomBytes(32).toString('hex');
  const response = await postMcpEventWebhook(
    callback,
    `msg_verification_${challenge}`,
    subscriptionId,
    Buffer.from(JSON.stringify({ type: 'verification', challenge })),
  );
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return false;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) return false;
      chunks.push(value);
    }
    const reply = z
      .object({ challenge: z.string() })
      .safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    return reply.success && safeCompare(reply.data.challenge, challenge);
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}
