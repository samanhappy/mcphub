import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getDataDir } from '../utils/dataDir.js';
import { isReplicaMode } from '../utils/replicaMode.js';
import { isSensitiveKey, logger, maskSecretPatterns } from '../utils/logger.js';
import type { AuthorizationSubject } from './authorization/types.js';

const APPROVAL_TTL_MS = 72 * 3600_000;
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
  approvalMode(tags) !== undefined;

export const approvalMode = (tags?: readonly string[]) => {
  const normalized = tags?.map((tag) => tag.trim().toLowerCase());
  if (normalized?.includes('privileged')) return 'exact';
  if (normalized?.includes('privileged_tool')) return 'tool';
  return undefined;
};

type ApprovalDecision = 'pending' | 'allow' | 'deny' | 'expired' | 'unregistered';
type Answer = { decision: ApprovalDecision; until?: number; requestId: string };
type StatusQuery = { subject: AuthorizationSubject; receipt: string };
type StoredApproval = {
  id: string;
  expiresAt: number;
  state: 'pending' | 'denied' | 'consumed';
};

export interface ApprovalInvocation {
  mode?: 'exact' | 'tool';
  reason?: string;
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
    public readonly status:
      | 'pending'
      | 'denied'
      | 'consumed'
      | 'unavailable'
      | 'expired'
      | 'unregistered',
    public readonly approvalId?: string,
  ) {
    super(
      status === 'pending'
        ? `Approval pending (${approvalId}). Retry the same tool call after approval.`
        : status === 'unregistered'
          ? 'A dedicated bearer key must be registered for approvals.'
          : status === 'expired'
            ? 'Approval expired. Request access again.'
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
  nonce: string,
): Promise<Answer> => {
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
  if (
    result?.requestId !== id ||
    result.nonce !== nonce ||
    !['pending', 'allow', 'deny', 'expired', 'unregistered'].includes(result?.decision)
  ) {
    throw new Error('Invalid approval decision');
  }
  return result;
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

  private async query(
    url: URL,
    secret: string,
    subject: AuthorizationSubject,
    requestId: string,
    fields: Record<string, unknown>,
  ): Promise<Answer> {
    const keyId = subject.credential?.keyId;
    if (!keyId || subject.authMethod !== 'bearer_key_system')
      throw new ToolApprovalError('unregistered');
    const nonce = randomUUID();
    const body = JSON.stringify({
      version: 2,
      keyId,
      requestId,
      nonce,
      sentAt: new Date(this.now()).toISOString(),
      ...fields,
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
    const result = await readDecision(response, secret, requestId, nonce);
    const until = result.until;
    if (result.decision === 'unregistered') throw new ToolApprovalError('unregistered');
    if (
      result.decision === 'allow' &&
      (typeof until !== 'number' ||
        !Number.isSafeInteger(until) ||
        until <= this.now() ||
        until > this.now() + 24 * 3600_000)
    )
      throw new ToolApprovalError('unavailable');
    return { requestId, decision: result.decision, until: result.until };
  }

  async status(input: StatusQuery, url: URL, secret: string) {
    if (!/^[0-9a-f-]{36}$/.test(input.receipt)) throw new ToolApprovalError('unavailable');
    const answer = await this.query(url, secret, input.subject, input.receipt, {
      operation: 'status',
    });
    if (
      answer.decision === 'allow' &&
      this.db
        .prepare("SELECT 1 FROM tool_approvals WHERE id=? AND state='consumed'")
        .get(input.receipt)
    ) {
      return { requestId: input.receipt, decision: 'consumed' };
    }
    return answer;
  }

  async review(
    invocation: ApprovalInvocation,
    url: URL,
    secret: string,
    includeArguments: boolean,
    operation: 'plan' | 'invoke',
    retry = true,
  ): Promise<Answer> {
    const {
      subject,
      server,
      serverId,
      serverConfig,
      tool,
      route,
      groupId,
      mode = 'exact',
    } = invocation;
    const args = invocation.arguments ?? {};
    // Bind the resolved target and principal. Transport metadata and session IDs
    // are ephemeral. Forwarded HTTP credentials must never share an approval.
    const dispatchContext = Object.fromEntries(
      Object.entries(invocation.dispatchContext ?? {}).filter(
        ([name, value]) =>
          value !== undefined &&
          ![
            'traceparent',
            'tracestate',
            'x-codex-turn-metadata',
            'openai/session',
            'stateId',
          ].includes(name),
      ),
    );
    const scope = {
      url: url.href,
      subject,
      server,
      serverId,
      serverConfig,
      tool,
      route,
      groupId,
      mode,
      dispatchContext,
      arguments: mode === 'exact' ? args : undefined,
    };
    const scopeId = sign(secret, 'scope', canonicalJson(scope));
    if (operation === 'plan')
      this.db
        .prepare(
          "UPDATE tool_approvals SET scope='spent:' || id WHERE scope=? AND state='consumed'",
        )
        .run(scopeId);
    const approval = this.getApproval(scopeId);
    if (process.env.MCPHUB_APPROVAL_DIAGNOSTICS === 'true')
      logApprovalScope(approval.id, { ...scope, dispatchContext: invocation.dispatchContext });
    if (approval.state !== 'pending') throw new ToolApprovalError(approval.state, approval.id);
    const preview =
      mode === 'exact' && (includeArguments || !Object.keys(args).length)
        ? redactArguments(args)
        : undefined;
    if (mode === 'exact' && preview !== undefined && canonicalJson(preview) !== canonicalJson(args))
      throw new ToolApprovalError('unavailable');
    const answer = await this.query(url, secret, subject, approval.id, {
      operation,
      scope: scopeId,
      mode,
      server,
      route,
      tool,
      reason: invocation.reason ? maskSecretPatterns(invocation.reason).slice(0, 240) : undefined,
      arguments:
        preview !== undefined && Buffer.byteLength(JSON.stringify(preview)) <= MAX_REVIEW_BYTES
          ? preview
          : undefined,
    });
    if (answer.decision === 'expired') {
      this.db
        .prepare("DELETE FROM tool_approvals WHERE scope=? AND id=? AND state='pending'")
        .run(scopeId, approval.id);
      if (operation === 'plan' && retry)
        return this.review(invocation, url, secret, includeArguments, 'plan', false);
    }
    if (operation === 'invoke' && answer.decision === 'allow') {
      const statement =
        mode === 'exact'
          ? "UPDATE tool_approvals SET state='consumed'"
          : "UPDATE tool_approvals SET state='pending'";
      const result = this.db
        .prepare(statement + " WHERE scope=? AND id=? AND state='pending' AND expiresAt>?")
        .run(scopeId, approval.id, this.now());
      if (!result.changes) throw new ToolApprovalError('unavailable');
    }
    return answer;
  }

  async authorize(
    invocation: ApprovalInvocation,
    url: URL,
    secret: string,
    includeArguments: boolean,
  ): Promise<string> {
    const answer = await this.review(invocation, url, secret, includeArguments, 'invoke');
    if (answer.decision !== 'allow')
      throw new ToolApprovalError(
        answer.decision === 'deny' ? 'denied' : answer.decision,
        answer.requestId,
      );
    return answer.requestId;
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

const withApprovalService = async <T>(
  run: (
    service: PrivilegedApprovalService,
    url: URL,
    secret: string,
    include: boolean,
  ) => Promise<T>,
): Promise<T> => {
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
    return await run(
      await service,
      url,
      secret,
      process.env.MCPHUB_APPROVAL_INCLUDE_ARGUMENTS === 'true',
    );
  } catch (error) {
    if (error instanceof ToolApprovalError) throw error;
    throw new ToolApprovalError('unavailable');
  }
};

export const authorizePrivilegedTool = (input: ApprovalInvocation) =>
  withApprovalService((svc, url, secret, include) => svc.authorize(input, url, secret, include));
export const planApproval = (input: ApprovalInvocation) =>
  withApprovalService((svc, url, secret, include) =>
    svc.review(input, url, secret, include, 'plan'),
  );
export const approvalStatus = (input: StatusQuery) =>
  withApprovalService((svc, url, secret) => svc.status(input, url, secret));
