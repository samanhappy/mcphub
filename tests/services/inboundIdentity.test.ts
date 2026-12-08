import {
  authenticateInboundIdentity,
  buildInboundIdentitySsoUserId,
  hasRegisteredInboundIdentityStrategies,
  INBOUND_IDENTITY_SSO_PREFIX,
  isInboundIdentityRequest,
  registerInboundIdentityStrategy,
  type InboundIdentityRequest,
  type InboundIdentityStrategy,
} from '../../src/services/inboundIdentity.js';
import {
  buildForwardAuthSsoUserId,
  isForwardAuthUser,
} from '../../src/services/forwardAuthService.js';
import type { IUser } from '../../src/types/index.js';

const mockUsers = new Map<string, IUser>();
let mockCreateOverride: ((data: Partial<IUser>) => Promise<IUser | null>) | null = null;

jest.mock('../../src/models/User.js', () => ({
  findUserBySsoUserId: jest.fn(async (ssoUserId: string) => {
    for (const user of mockUsers.values()) {
      if (user.ssoUserId === ssoUserId) return user;
    }
    return undefined;
  }),
  findUserByUsername: jest.fn(async (username: string) => mockUsers.get(username)),
  findUserByEmail: jest.fn(async (email: string) => {
    for (const user of mockUsers.values()) {
      if (user.email === email) return user;
    }
    return undefined;
  }),
  createUser: jest.fn(async (data: Partial<IUser>) => {
    if (mockCreateOverride) {
      return mockCreateOverride(data);
    }
    if (!data.username || mockUsers.has(data.username)) return null;
    const created: IUser = {
      id: `uid-${mockUsers.size + 1}`,
      username: data.username,
      password: data.password ?? 'hashed',
      isAdmin: Boolean(data.isAdmin),
      email: data.email,
      ssoUserId: data.ssoUserId,
    };
    mockUsers.set(created.username, created);
    return created;
  }),
}));

const makeStrategy = (
  overrides: Partial<InboundIdentityStrategy> & { id: string },
): InboundIdentityStrategy => ({
  matches: (req) => req.headers[`x-test-strategy-${overrides.id}`] !== undefined,
  verify: async (req) => ({
    status: 'authenticated',
    identity: {
      issuer: `https://${overrides.id}.example.test`,
      subject: String(req.headers[`x-test-strategy-${overrides.id}`] ?? ''),
      username: `${overrides.id}_user`,
      email: `${overrides.id}@example.test`,
      credentialFingerprint: `fp-${overrides.id}`,
      actor: { type: 'oidc_client', id: `client-${overrides.id}` },
    },
  }),
  ...overrides,
});

describe('inboundIdentity SPI', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    mockUsers.clear();
    mockCreateOverride = null;
    jest.clearAllMocks();
  });

  afterEach(() => {
    while (cleanups.length) {
      cleanups.pop()?.();
    }
    jest.restoreAllMocks();
  });

  it('rejects invalid or duplicate strategy ids and supports idempotent unregistration', () => {
    expect(() => registerInboundIdentityStrategy(makeStrategy({ id: '' }))).toThrow(/valid id/i);
    expect(() => registerInboundIdentityStrategy(makeStrategy({ id: 'bad id' }))).toThrow(
      /valid id/i,
    );

    const strategy = makeStrategy({ id: 'gateway-alpha' });
    const unregister = registerInboundIdentityStrategy(strategy);
    cleanups.push(unregister);
    expect(hasRegisteredInboundIdentityStrategies()).toBe(true);

    expect(() => registerInboundIdentityStrategy(makeStrategy({ id: 'gateway-alpha' }))).toThrow(
      /already registered/i,
    );

    unregister();
    expect(hasRegisteredInboundIdentityStrategies()).toBe(false);

    // Re-registering after unregister succeeds; calling the old unregister is a no-op.
    const second = registerInboundIdentityStrategy(makeStrategy({ id: 'gateway-alpha' }));
    cleanups.push(second);
    unregister();
    expect(hasRegisteredInboundIdentityStrategies()).toBe(true);
  });

  it('skips when no strategy matches and gates dashboard_api by default', async () => {
    cleanups.push(registerInboundIdentityStrategy(makeStrategy({ id: 'mcp-only' })));

    const mcpReq: InboundIdentityRequest = {
      headers: { 'x-test-strategy-mcp-only': 'sub-1' },
      surface: 'mcp',
    };
    const dashboardReq: InboundIdentityRequest = {
      headers: { 'x-test-strategy-mcp-only': 'sub-1' },
      surface: 'dashboard_api',
    };

    expect(isInboundIdentityRequest(mcpReq)).toBe(true);
    expect(isInboundIdentityRequest(dashboardReq)).toBe(false);

    const dashboardResult = await authenticateInboundIdentity(dashboardReq);
    expect(dashboardResult).toEqual({ status: 'skipped' });

    const mcpResult = await authenticateInboundIdentity(mcpReq);
    expect(mcpResult.status).toBe('authenticated');
    if (mcpResult.status === 'authenticated') {
      expect(mcpResult.strategyId).toBe('mcp-only');
      expect(mcpResult.user.isAdmin).toBe(false);
      expect(mcpResult.user.username).toBe('mcp-only_user');
      expect(mcpResult.actor).toEqual({ type: 'oidc_client', id: 'client-mcp-only' });
      expect(mcpResult.credentialFingerprint).toBe('fp-mcp-only');
    }
  });

  it('isolates ssoUserId namespace from Better Auth and JWKS forward auth', () => {
    const idA = buildInboundIdentitySsoUserId('strat-a', 'https://idp.example.test', 'sub-1');
    const idB = buildInboundIdentitySsoUserId('strat-b', 'https://idp.example.test', 'sub-1');
    const jwksId = buildForwardAuthSsoUserId('https://idp.example.test', 'sub-1');

    expect(idA.startsWith(INBOUND_IDENTITY_SSO_PREFIX)).toBe(true);
    expect(isForwardAuthUser({ ssoUserId: idA })).toBe(true);
    expect(idA).not.toBe(idB);
    expect(idA).not.toBe(jwksId);

    // Unambiguous tuple encoding prevents delimiter collisions across issuer/subject boundaries.
    const splitA = buildInboundIdentitySsoUserId('strat-a', 'provider\nrealm', 'alice');
    const splitB = buildInboundIdentitySsoUserId('strat-a', 'provider', 'realm\nalice');
    expect(splitA).not.toBe(splitB);
  });

  it('fails closed when multiple strategies match the same request', async () => {
    const verifyA = jest.fn();
    const verifyB = jest.fn();
    cleanups.push(
      registerInboundIdentityStrategy(
        makeStrategy({
          id: 'overlap-a',
          matches: () => true,
          verify: verifyA,
        }),
      ),
    );
    cleanups.push(
      registerInboundIdentityStrategy(
        makeStrategy({
          id: 'overlap-b',
          matches: () => true,
          verify: verifyB,
        }),
      ),
    );

    const req: InboundIdentityRequest = { headers: {}, surface: 'mcp' };
    expect(isInboundIdentityRequest(req)).toBe(true);
    const result = await authenticateInboundIdentity(req);
    expect(result).toEqual({
      status: 'rejected',
      reason: 'ambiguous inbound identity strategy match',
    });
    expect(verifyA).not.toHaveBeenCalled();
    expect(verifyB).not.toHaveBeenCalled();
  });

  it('fails closed without leaking errors when matches() or verify() throws', async () => {
    cleanups.push(
      registerInboundIdentityStrategy(
        makeStrategy({
          id: 'throwing-match',
          matches: () => {
            throw new Error('raw-secret-token-123');
          },
        }),
      ),
    );

    const req: InboundIdentityRequest = { headers: {}, surface: 'mcp' };
    expect(isInboundIdentityRequest(req)).toBe(true);
    const matchErr = await authenticateInboundIdentity(req);
    expect(matchErr).toEqual({ status: 'rejected', reason: 'inbound identity matching failed' });

    cleanups.pop()?.();

    cleanups.push(
      registerInboundIdentityStrategy(
        makeStrategy({
          id: 'throwing-verify',
          matches: () => true,
          verify: async () => {
            throw new Error('secret-bearer-xyz');
          },
        }),
      ),
    );

    const verifyErr = await authenticateInboundIdentity(req);
    expect(verifyErr).toEqual({
      status: 'rejected',
      reason: 'inbound identity verification failed',
    });
  });

  it('never links existing accounts by username or email and enforces autoCreate=false', async () => {
    mockUsers.set('alice', {
      id: 'local-admin',
      username: 'alice',
      password: 'pw',
      isAdmin: true,
      email: 'alice@example.test',
    });

    cleanups.push(
      registerInboundIdentityStrategy(
        makeStrategy({
          id: 'collision-test',
          matches: () => true,
          verify: async (req) => ({
            status: 'authenticated',
            identity: {
              issuer: 'https://gateway.example.test',
              subject: String(req.headers['x-sub']),
              username: String(req.headers['x-uname'] ?? ''),
              email: req.headers['x-email'] ? String(req.headers['x-email']) : undefined,
              autoCreate: req.headers['x-autocreate'] !== 'false',
            },
          }),
        }),
      ),
    );

    // Existing username collision rejected
    const usernameCollision = await authenticateInboundIdentity({
      headers: { 'x-sub': 'ext-1', 'x-uname': 'alice' },
      surface: 'mcp',
    });
    expect(usernameCollision.status).toBe('rejected');

    // Existing email collision rejected
    const emailCollision = await authenticateInboundIdentity({
      headers: { 'x-sub': 'ext-2', 'x-uname': 'alice_ext', 'x-email': 'alice@example.test' },
      surface: 'mcp',
    });
    expect(emailCollision.status).toBe('rejected');

    // Leading/trailing whitespace username rejected
    const padded = await authenticateInboundIdentity({
      headers: { 'x-sub': 'ext-3', 'x-uname': ' bob ' },
      surface: 'mcp',
    });
    expect(padded.status).toBe('rejected');

    // autoCreate=false rejects unseen identity
    const noAutoCreate = await authenticateInboundIdentity({
      headers: { 'x-sub': 'ext-4', 'x-uname': 'carol', 'x-autocreate': 'false' },
      surface: 'mcp',
    });
    expect(noAutoCreate.status).toBe('rejected');
  });

  it('rejects disabled and suspended users unless re-issued after suspension', async () => {
    const ssoUserId = buildInboundIdentitySsoUserId(
      'status-check',
      'https://gateway.example.test',
      'sub-suspended',
    );
    const suspendedAt = new Date('2026-06-01T00:00:00Z').toISOString();
    mockUsers.set('bob', {
      id: 'uid-bob',
      username: 'bob',
      password: 'pw',
      isAdmin: false,
      ssoUserId,
      suspendedAt,
    });

    cleanups.push(
      registerInboundIdentityStrategy(
        makeStrategy({
          id: 'status-check',
          matches: () => true,
          verify: async (req) => ({
            status: 'authenticated',
            identity: {
              issuer: 'https://gateway.example.test',
              subject: 'sub-suspended',
              issuedAt: req.headers['x-iat'] ? Number(req.headers['x-iat']) : undefined,
            },
          }),
        }),
      ),
    );

    // Credential issued before suspension is rejected
    const beforeSuspension = await authenticateInboundIdentity({
      headers: { 'x-iat': String(Math.floor(Date.parse('2026-05-31T23:59:00Z') / 1000)) },
      surface: 'mcp',
    });
    expect(beforeSuspension.status).toBe('rejected');

    // Credential issued after suspension is accepted
    const afterSuspension = await authenticateInboundIdentity({
      headers: { 'x-iat': String(Math.floor(Date.parse('2026-06-01T00:01:00Z') / 1000)) },
      surface: 'mcp',
    });
    expect(afterSuspension.status).toBe('authenticated');

    // Disabled user is always rejected
    mockUsers.get('bob')!.disabled = true;
    const disabledResult = await authenticateInboundIdentity({
      headers: { 'x-iat': String(Math.floor(Date.parse('2026-06-01T00:02:00Z') / 1000)) },
      surface: 'mcp',
    });
    expect(disabledResult.status).toBe('rejected');
  });

  it('handles concurrent first-time provisioning race by re-reading bound user', async () => {
    const ssoUserId = buildInboundIdentitySsoUserId(
      'race-check',
      'https://gateway.example.test',
      'sub-race',
    );
    mockCreateOverride = async () => {
      mockUsers.set('raced_user', {
        id: 'uid-raced',
        username: 'raced_user',
        password: 'pw',
        isAdmin: false,
        ssoUserId,
      });
      return null;
    };

    cleanups.push(
      registerInboundIdentityStrategy(
        makeStrategy({
          id: 'race-check',
          matches: () => true,
          verify: async () => ({
            status: 'authenticated',
            identity: {
              issuer: 'https://gateway.example.test',
              subject: 'sub-race',
              username: 'raced_user',
            },
          }),
        }),
      ),
    );

    const result = await authenticateInboundIdentity({ headers: {}, surface: 'mcp' });
    expect(result.status).toBe('authenticated');
    if (result.status === 'authenticated') {
      expect(result.user.username).toBe('raced_user');
    }
  });
});
