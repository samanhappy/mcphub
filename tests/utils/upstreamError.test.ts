import {
  createUpstreamRequestError,
  isUpstreamConnectionFailure,
} from '../../src/utils/upstreamError.js';
import { safeStringify } from '../../src/utils/serialization.js';
import { discoveryFailureKind, retryToolDiscovery } from '../../src/services/communityDiscoveryRetry.js';

const config = {
  credentialTemplate: [{ target: 'headers' as const, name: 'Authorization' }],
  headers: { Authorization: 'opaque secret' },
};

test.each([401, 403, 429, 500])(
  'preserves HTTP %i diagnostics without blaming bindings',
  (status) => {
    const original = Object.assign(new Error('Upstream rejected opaque secret (opaque%20secret)'), {
      status,
      response: { data: { token: 'body-secret' }, headers: { 'x-request-id': 'req-42' } },
    });
    const failure = createUpstreamRequestError('github', 'connect', original, config);
    expect(failure.message).toContain('github');
    expect(failure.message).toContain('connect');
    expect(failure.message).toContain(`status=${status}`);
    expect(failure.message).toContain('req-42');
    expect(failure.message).toContain('Upstream rejected');
    expect(safeStringify(failure)).not.toMatch(/opaque|body-secret|Check your binding/);
    expect(failure).not.toHaveProperty('cause');
  },
);

test('bounds diagnostics after removing secrets and preserves network attribution', () => {
  const error = Object.assign(
    new Error('connect ETIMEDOUT example.com:443 ' + 'opaque secret'.repeat(1000)),
    { code: 'ETIMEDOUT' },
  );
  const failure = createUpstreamRequestError('github', 'callTool', error, config);
  expect(failure.message).toContain('example.com:443');
  expect(failure.message).toContain('ETIMEDOUT');
  expect(failure.message.length).toBeLessThan(2300);
  expect(failure.message).not.toContain('opaque');
});

test('only known connection failures invalidate a runtime', () => {
  expect(isUpstreamConnectionFailure({ code: 'ECONNRESET' })).toBe(true);
  expect(isUpstreamConnectionFailure({ code: 'EPIPE' })).toBe(true);
  expect(isUpstreamConnectionFailure({ code: -32602 })).toBe(false);
  expect(isUpstreamConnectionFailure({ status: 400 })).toBe(false);
  expect(isUpstreamConnectionFailure({ code: 'ETIMEDOUT' })).toBe(false);
});

test.each([
  { status: 404, code: 'CLIENT_HTTP_NOT_IMPLEMENTED' },
  { response: { status: 404 } },
  { code: 404 },
  { status: '404' },
])('invalidates an explicitly missing HTTP session: %j', (metadata) => {
  const error = Object.assign(
    new Error(
      'Error POSTing to endpoint: {"error":{"code":-32001,"message":"Session not found. Please re-initialize by calling initialize without mcp-session-id header."}}',
    ),
    metadata,
  );
  expect(isUpstreamConnectionFailure(error)).toBe(true);
});

test.each([
  { status: 404, message: 'Tool not found' },
  { status: 404, message: 'Endpoint not found' },
  { status: 401, message: 'Session not found' },
  { status: 403, message: 'Session not found' },
  { status: 500, message: 'Session not found' },
  { message: 'Session not found' },
  { code: -32001, message: 'Session not found' },
  { code: 'ETIMEDOUT', message: 'Session not found' },
])('does not invalidate unrelated or ambiguous failures: %j', (error) => {
  expect(isUpstreamConnectionFailure(error)).toBe(false);
});

test('redacts opaque authorization values even when the scheme is omitted by the upstream', () => {
  const failure = createUpstreamRequestError(
    'github',
    'callTool',
    new Error('Rejected opaque-auth-value'),
    {
      credentialTemplate: [{ target: 'headers', name: 'Authorization' }],
      headers: { Authorization: 'Bearer opaque-auth-value' },
    },
  );
  expect(failure.message).toContain('Rejected');
  expect(failure.message).not.toContain('opaque-auth-value');
});

test.each([
  [503, 'transient-http', 2],
  [429, 'rate-limit', 1],
  [401, 'authorization', 1],
  [403, 'authorization', 1],
  [404, 'other', 1],
] as const)('retains a safe retry category for personal HTTP %i', async (status, kind, attempts) => {
  const raw = Object.assign(new Error('opaque secret'), {
    status,
    response: { data: { token: 'body-secret' } },
  });
  const safe = createUpstreamRequestError('github', 'listTools', raw, config);
  expect(discoveryFailureKind(safe)).toBe(kind);
  expect(safe).not.toHaveProperty('cause');
  expect(safeStringify(safe)).not.toMatch(/opaque secret|body-secret/);
  const list = jest.fn().mockRejectedValue(safe);
  await expect(retryToolDiscovery(list, {
    current: () => true,
    pause: async () => {},
  })).rejects.toBe(safe);
  expect(list).toHaveBeenCalledTimes(attempts);
});
