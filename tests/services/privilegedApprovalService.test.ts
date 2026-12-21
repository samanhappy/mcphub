import { describe, expect, it, jest } from '@jest/globals';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  PrivilegedApprovalService,
  requiresToolApproval,
} from '../../src/services/privilegedApprovalService.js';
import { logger } from '../../src/utils/logger.js';

const secret = 'test-key-for-privileged-approval-checks';
const webhook = new URL('https://approvals.example.test/webhook');
const digest = (kind: 'request' | 'response', body: string) =>
  createHmac('sha256', secret).update(`mcphub-approval-${kind}-v1\n${body}`).digest('hex');

function setup() {
  const db = new DatabaseSync(':memory:');
  let time = Date.now();
  let decision: 'pending' | 'allow' | 'deny' = 'pending';
  let signResponse = true;
  let wrongId = false;
  const requests: Array<{ requestId: string; caller: { keyId: string }; arguments?: unknown }> = [];
  const send = jest.fn<typeof fetch>(async (_url, init) => {
    const raw = String(init?.body);
    expect(new Headers(init?.headers).get('x-mcphub-approval-signature')).toBe(
      digest('request', raw),
    );
    expect(init?.redirect).toBe('error');
    const incoming = JSON.parse(raw);
    requests.push(incoming);
    const body = JSON.stringify({ requestId: wrongId ? 'another' : incoming.requestId, decision });
    return new Response(body, {
      headers: {
        'x-mcphub-approval-signature': signResponse ? digest('response', body) : '0'.repeat(64),
      },
    });
  });
  const service = new PrivilegedApprovalService(db, send, () => time);
  const invocation = {
    subject: { authMethod: 'bearer_key_system' as const, credential: { keyId: 'agent-a' } },
    server: 'scratch',
    serverId: 'scratch-id',
    serverConfig: { url: 'https://scratch.example.test/mcp' },
    tool: 'rename',
    groupId: 'group-id',
    sessionId: 'client-session',
    arguments: { id: 7, name: 'approved', accessToken: 'synthetic' },
  };
  return {
    db,
    requests,
    send,
    invocation,
    setDecision: (next: typeof decision) => {
      decision = next;
    },
    advance: (ms: number) => {
      time += ms;
    },
    invalidSignature: () => {
      signResponse = false;
    },
    invalidId: () => {
      wrongId = true;
    },
    authorize: (call = invocation, includeArguments = false) =>
      service.authorize(call, webhook, secret, includeArguments),
  };
}

describe('privileged tool approvals', () => {
  it('matches the configured tool tag case-insensitively', () => {
    expect(requiresToolApproval([' billing ', ' Privileged '])).toBe(true);
    expect(requiresToolApproval(['unprivileged'])).toBe(false);
  });

  it('reuses pending IDs and atomically consumes a matching approval once', async () => {
    const test = setup();
    try {
      await expect(test.authorize()).rejects.toMatchObject({ status: 'pending' });
      const id = test.requests[0].requestId;
      test.setDecision('allow');
      const calls = await Promise.allSettled([test.authorize(), test.authorize()]);
      expect(calls.filter((call) => call.status === 'fulfilled')).toEqual([
        { status: 'fulfilled', value: id },
      ]);
      expect(test.requests.map((r) => r.requestId)).toEqual([id, id, id]);
      await expect(test.authorize()).rejects.toMatchObject({ status: 'consumed' });
      expect(test.send).toHaveBeenCalledTimes(3);
    } finally {
      test.db.close();
    }
  });

  it('isolates callers, sessions, changed arguments, and expired requests', async () => {
    const test = setup();
    try {
      const otherCaller = {
        ...test.invocation,
        subject: { authMethod: 'bearer_key_system' as const, credential: { keyId: 'agent-b' } },
      };
      await expect(test.authorize()).rejects.toMatchObject({ status: 'pending' });
      await expect(test.authorize(otherCaller)).rejects.toMatchObject({ status: 'pending' });
      await expect(
        test.authorize({ ...test.invocation, sessionId: 'different' }),
      ).rejects.toMatchObject({ status: 'pending' });
      await expect(
        test.authorize({
          ...test.invocation,
          arguments: { ...test.invocation.arguments, name: 'different' },
        }),
      ).rejects.toMatchObject({ status: 'pending' });
      test.advance(10 * 60_000);
      await expect(test.authorize()).rejects.toMatchObject({ status: 'pending' });
      expect(new Set(test.requests.map((r) => r.requestId)).size).toBe(5);
    } finally {
      test.db.close();
    }
  });

  it('keeps denial terminal and redacts opt-in review arguments', async () => {
    const test = setup();
    try {
      test.setDecision('deny');
      await expect(test.authorize(test.invocation, true)).rejects.toMatchObject({
        status: 'denied',
      });
      expect(test.requests[0].arguments).toEqual({
        id: 7,
        name: 'approved',
        accessToken: '[REDACTED]',
      });
      test.setDecision('allow');
      await expect(test.authorize()).rejects.toMatchObject({ status: 'denied' });
      expect(test.send).toHaveBeenCalledTimes(1);
    } finally {
      test.db.close();
    }
  });

  it('logs opt-in comparison fingerprints without exposing scope values or changing approval IDs', async () => {
    const test = setup();
    const info = jest.spyOn(logger, 'info').mockImplementation(() => undefined);
    const before = process.env.MCPHUB_APPROVAL_DIAGNOSTICS;
    const first = {
      ...test.invocation,
      dispatchContext: { traceparent: 'test-trace-a', 'private field name': 'private value' },
    };
    const second = {
      ...first,
      dispatchContext: { ...first.dispatchContext, traceparent: 'test-trace-b' },
    };
    try {
      delete process.env.MCPHUB_APPROVAL_DIAGNOSTICS;
      await expect(test.authorize(first)).rejects.toMatchObject({ status: 'pending' });
      expect(info).not.toHaveBeenCalled();

      process.env.MCPHUB_APPROVAL_DIAGNOSTICS = 'true';
      await expect(test.authorize(first)).rejects.toMatchObject({
        status: 'pending',
        approvalId: test.requests[0].requestId,
      });
      await expect(test.authorize(second)).rejects.toMatchObject({ status: 'pending' });
      const [a, b] = info.mock.calls.map(
        ([, entry]) => entry as { fingerprints: Record<string, string> },
      );
      expect(a.fingerprints.serverConfig).toBe(b.fingerprints.serverConfig);
      expect(a.fingerprints.arguments).toBe(b.fingerprints.arguments);
      expect(a.fingerprints.dispatchContext).not.toBe(b.fingerprints.dispatchContext);
      expect(test.requests[2].requestId).not.toBe(test.requests[0].requestId);
      expect(JSON.stringify(info.mock.calls)).toContain('traceparent');
      expect(JSON.stringify(info.mock.calls)).not.toMatch(
        /test-trace|private field name|private value|agent-a|scratch\.example|client-session/,
      );
    } finally {
      if (before === undefined) delete process.env.MCPHUB_APPROVAL_DIAGNOSTICS;
      else process.env.MCPHUB_APPROVAL_DIAGNOSTICS = before;
      info.mockRestore();
      test.db.close();
    }
  });

  it.each(['invalidSignature', 'invalidId'] as const)(
    'rejects %s and withholds values by default',
    async (failure) => {
      const test = setup();
      try {
        test.setDecision('allow');
        test[failure]();
        await expect(test.authorize()).rejects.toThrow('Invalid approval');
        expect(test.requests[0].arguments).toBeUndefined();
      } finally {
        test.db.close();
      }
    },
  );
});
