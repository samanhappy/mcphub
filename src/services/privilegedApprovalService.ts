import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getDataDir } from '../utils/dataDir.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { isSensitiveKey, logger, maskSecretPatterns } from '../utils/logger.js';
import type { AuthorizationSubject } from './authorization/types.js';

const APPROVAL_TTL_MS = 10 * 60_000;
const WEBHOOK_TIMEOUT_MS = 4_000;
const MAX_RESPONSE_BYTES = 4_096;
const MAX_REVIEW_BYTES = 16_384;
const diagnosticKey = randomBytes(32);
const diagnosticDispatchFields = new Set([
  'baggage',
  'callId',
  'correlationId',
  'headers',
  'io.modelcontextprotocol/related-task',
  'openai/session',
  'requestId',
  'stateId',
  'traceparent',
  'tracestate',
  'x-codex-turn-metadata',
]);

export const requiresToolApproval = (tags?: readonly string[]): boolean =>
  tags?.some((tag) => tag.trim().toLowerCase() === 'privileged') ?? false;

type ApprovalDecision = 'pending' | 'allow' | 'deny';
type StoredApproval = {
  id: string;
  expiresAt: number;
  state: 'pending' | 'denied' | 'consumed';
};

interface ApprovalInvocation {
  subject: AuthorizationSubject;
  server: string;
  serverId?: string;
  serverConfig: unknown;
  tool: string;
  route?: string;
  groupId?: string;
  sessionId?: string;
  arguments: unknown;
  dispatchContext?: unknown;
}

export class ToolApprovalError extends Error {
  constructor(
    public readonly status: 'pending' | 'denied' | 'consumed' | 'unavailable',
    public readonly approvalId?: string,
  ) {
    super(
      status === 'pending'
        ? `Approval pending (${approvalId}). Retry the same tool call after approval.`
        : status === 'denied'
          ? 'Tool approval was denied.'
          : status === 'consumed'
            ? 'This approval was already used. Check the upstream result before retrying.'
            : 'Tool approval is unavailable. The call was blocked.',
    );
    this.name = 'ToolApprovalError';
  }
}

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
};

const diagnosticFingerprint = (name: string, value: unknown) =>
  createHmac('sha256', diagnosticKey)
    .update(canonicalJson([name, value]))
    .digest('hex')
    .slice(0, 24);

const logApprovalScope = (requestId: string, scope: Record<string, unknown>) => {
  const { dispatchContext } = scope;
  const dispatchFields =
    dispatchContext && typeof dispatchContext === 'object' ? Object.entries(dispatchContext) : [];
  logger.info('Privileged approval scope', {
    requestId,
    fingerprints: Object.fromEntries(
      Object.entries(scope).map(([name, value]) => [name, diagnosticFingerprint(name, value)]),
    ),
    dispatchFields: dispatchFields
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, 32)
      .map(([name, value]) => ({
        field: diagnosticDispatchFields.has(name) ? name : diagnosticFingerprint('fieldName', name),
        fingerprint: diagnosticFingerprint(name, value),
      })),
  });
};

const redactArguments = (value: unknown): unknown => {
  if (typeof value === 'string') return maskSecretPatterns(value);
  if (Array.isArray(value)) return value.map(redactArguments);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      isSensitiveKey(key) ? '[REDACTED]' : redactArguments(entry),
    ]),
  );
};

const sign = (
  secret: string,
  messageType: 'request' | 'response' | 'scope',
  content: string | Buffer,
) =>
  createHmac('sha256', secret)
    .update(`mcphub-approval-${messageType}-v1\n`)
    .update(content)
    .digest('hex');

const readDecision = async (
  response: Response,
  secret: string,
  id: string,
): Promise<ApprovalDecision> => {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Invalid approval HTTP response');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) throw new Error('Approval response is too large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }

  const body = Buffer.concat(chunks);
  const signature = response.headers.get('x-mcphub-approval-signature') ?? '';
  if (
    !/^[a-f0-9]{64}$/.test(signature) ||
    !timingSafeEqual(
      Buffer.from(signature, 'hex'),
      Buffer.from(sign(secret, 'response', body), 'hex'),
    )
  ) {
    throw new Error('Invalid approval signature');
  }
  const result = JSON.parse(body.toString('utf8'));
  if (result?.requestId !== id || !['pending', 'allow', 'deny'].includes(result?.decision)) {
    throw new Error('Invalid approval decision');
  }
  return result.decision;
};

export class PrivilegedApprovalService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly send: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tool_approvals (
        scope TEXT PRIMARY KEY,
        id TEXT NOT NULL,
        expiresAt INTEGER NOT NULL,
        state TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tool_approvals_expiry ON tool_approvals (expiresAt);
    `);
  }

  private getApproval(scope: string): StoredApproval {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = this.now();
      this.db.prepare('DELETE FROM tool_approvals WHERE expiresAt <= ?').run(now);
      const existing = this.db
        .prepare('SELECT id, expiresAt, state FROM tool_approvals WHERE scope = ?')
        .get(scope) as StoredApproval | undefined;
      const approval: StoredApproval = existing ?? {
        id: randomUUID(),
        expiresAt: now + APPROVAL_TTL_MS,
        state: 'pending',
      };
      if (!existing) {
        this.db
          .prepare('INSERT INTO tool_approvals (scope, id, expiresAt, state) VALUES (?, ?, ?, ?)')
          .run(scope, approval.id, approval.expiresAt, approval.state);
      }
      this.db.exec('COMMIT');
      return approval;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async authorize(
    invocation: ApprovalInvocation,
    url: URL,
    secret: string,
    includeArguments: boolean,
  ) {
    const { subject, server, serverId, serverConfig, tool, route, groupId, sessionId } = invocation;
    const caller = {
      authMethod: subject.authMethod,
      userId: subject.principal?.userId ?? subject.principal?.username,
      username: subject.principal?.username,
      groups: subject.principal?.userGroups,
      keyId: subject.credential?.keyId,
      actor: subject.actor,
      delegatedForUserId: subject.delegatedForUserId,
    };
    if (
      ['anonymous', 'skip_auth'].includes(caller.authMethod) ||
      !(caller.userId || caller.keyId || caller.actor?.id)
    ) {
      throw new ToolApprovalError('unavailable');
    }
    const session = sessionId ? sign(secret, 'scope', sessionId) : undefined;
    const scope = {
      url: url.href,
      caller,
      server,
      serverId,
      serverConfig,
      tool,
      route,
      groupId,
      session,
      arguments: invocation.arguments,
      dispatchContext: invocation.dispatchContext,
    };
    const scopeId = sign(secret, 'scope', canonicalJson(scope));
    const approval = this.getApproval(scopeId);
    if (process.env.MCPHUB_APPROVAL_DIAGNOSTICS === 'true') {
      logApprovalScope(approval.id, scope);
    }
    if (approval.state !== 'pending') throw new ToolApprovalError(approval.state, approval.id);

    const reviewArguments = includeArguments ? redactArguments(invocation.arguments) : undefined;
    const body = JSON.stringify({
      version: 1,
      requestId: approval.id,
      expiresAt: new Date(approval.expiresAt).toISOString(),
      sentAt: new Date(this.now()).toISOString(),
      caller,
      server,
      serverId,
      tool,
      route,
      groupId,
      session,
      argumentNames: Object.keys(invocation.arguments ?? {}),
      arguments:
        reviewArguments !== undefined &&
        Buffer.byteLength(JSON.stringify(reviewArguments)) <= MAX_REVIEW_BYTES
          ? reviewArguments
          : undefined,
    });

    const response = await this.send(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        'x-mcphub-approval-signature': sign(secret, 'request', body),
      },
      body,
    });
    const decision = await readDecision(response, secret, approval.id);
    if (decision === 'pending') throw new ToolApprovalError('pending', approval.id);

    const state = decision === 'allow' ? 'consumed' : 'denied';
    const updated = this.db
      .prepare(
        `
      UPDATE tool_approvals SET state = ?
      WHERE scope = ? AND id = ? AND state = 'pending' AND expiresAt > ?
    `,
      )
      .run(state, scopeId, approval.id, this.now());
    if (!updated.changes) throw new ToolApprovalError('unavailable', approval.id);
    if (state === 'denied') throw new ToolApprovalError('denied', approval.id);
    return approval.id;
  }
}

let service: Promise<PrivilegedApprovalService> | undefined;

const openApprovalService = async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = getDataDir();
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'tool-approvals.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL;');
    return new PrivilegedApprovalService(db);
  } catch (error) {
    db.close();
    throw error;
  }
};

export const authorizePrivilegedTool = async (invocation: ApprovalInvocation): Promise<string> => {
  try {
    const secret = process.env.MCPHUB_APPROVAL_SECRET;
    const url = new URL(process.env.MCPHUB_APPROVAL_WEBHOOK_URL ?? '');
    if (
      isReplicaMode() ||
      !secret ||
      Buffer.byteLength(secret) < 32 ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.hash
    ) {
      throw new ToolApprovalError('unavailable');
    }
    service ??= openApprovalService().catch((error) => {
      service = undefined;
      throw error;
    });
    return await (
      await service
    ).authorize(invocation, url, secret, process.env.MCPHUB_APPROVAL_INCLUDE_ARGUMENTS === 'true');
  } catch (error) {
    if (error instanceof ToolApprovalError) throw error;
    throw new ToolApprovalError('unavailable');
  }
};
