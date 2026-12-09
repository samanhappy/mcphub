import { getUserSessionVersion } from '../../src/utils/userSession.js';
// Regression tests for GHSA-3m7m-37xf-xp9x: OAuth authorization server must
// authenticate confidential clients and require PKCE S256 for public clients.

jest.mock('@node-oauth/oauth2-server', () => {
  const actual = jest.requireActual('@node-oauth/oauth2-server');
  return { ...actual };
});

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({
    findByUsername: async (username: string) => ({ username, password: 'hashed' }),
  }),
  getSystemConfigDao: jest.fn(() => ({ get: jest.fn().mockResolvedValue({}) })),
  getBearerKeyDao: jest.fn(),
}));

jest.mock('../../src/models/User.js', () => ({
  findUserByUsername: jest.fn(),
  verifyPassword: jest.fn(),
}));

const mockFindOAuthClientById = jest.fn();
const mockSaveAuthorizationCode = jest.fn();
const mockGetAuthorizationCode = jest.fn();
const mockRevokeAuthorizationCode = jest.fn();
const mockSaveToken = jest.fn();
const mockGetToken = jest.fn();
const mockRevokeToken = jest.fn();

jest.mock('../../src/models/OAuth.js', () => ({
  findOAuthClientById: (...args: unknown[]) => mockFindOAuthClientById(...args),
  saveAuthorizationCode: (...args: unknown[]) => mockSaveAuthorizationCode(...args),
  getAuthorizationCode: (...args: unknown[]) => mockGetAuthorizationCode(...args),
  revokeAuthorizationCode: (...args: unknown[]) => mockRevokeAuthorizationCode(...args),
  saveToken: (...args: unknown[]) => mockSaveToken(...args),
  getToken: (...args: unknown[]) => mockGetToken(...args),
  revokeToken: (...args: unknown[]) => mockRevokeToken(...args),
}));

jest.mock('../../src/utils/userSession.js', () => ({
  getUserSessionVersion: () => 'session-version',
  resolveUserSession: async (user: { username: string; suspendedAt?: number | null }) => ({
    username: user.username,
    suspendedAt: user.suspendedAt,
  }),
}));

jest.mock('../../src/services/oauthApprovalService.js', () => ({
  isApprovalGrantValid: jest.fn().mockResolvedValue(true),
  rememberApproval: jest.fn(),
  resolveConsentScopes: jest.fn(),
}));

import { getOAuthModel } from '../../src/services/oauthServerService.js';

const confidentialClient = {
  clientId: 'conf-client',
  clientSecret: 'top-secret',
  redirectUris: ['https://app.example/cb'],
  grants: ['authorization_code', 'refresh_token'],
};
const publicClient = {
  clientId: 'pub-client',
  clientSecret: undefined,
  redirectUris: ['https://app.example/cb'],
  grants: ['authorization_code'],
};

describe('oauthModel.getClient enforces per-client authentication (GHSA-3m7m)', () => {
  const model = getOAuthModel();

  it('rejects a confidential client when no secret is presented', async () => {
    mockFindOAuthClientById.mockResolvedValue(confidentialClient);
    await expect(model.getClient('conf-client')).resolves.toBe(false);
  });

  it('rejects a confidential client with a wrong secret', async () => {
    mockFindOAuthClientById.mockResolvedValue(confidentialClient);
    await expect(model.getClient('conf-client', 'wrong')).resolves.toBe(false);
  });

  it('accepts a confidential client with the correct secret', async () => {
    mockFindOAuthClientById.mockResolvedValue(confidentialClient);
    const result = await model.getClient('conf-client', 'top-secret');
    expect(result).not.toBe(false);
    expect((result as { clientId: string }).clientId).toBe('conf-client');
  });

  it('rejects a confidential client with an empty secret', async () => {
    mockFindOAuthClientById.mockResolvedValue(confidentialClient);
    await expect(model.getClient('conf-client', '')).resolves.toBe(false);
  });

  it('resolves a confidential client for the authorization endpoint lookup (secret null)', async () => {
    // AuthorizeHandler calls getClient(clientId, null): the authorization
    // endpoint never receives the secret, which is enforced at /oauth/token.
    mockFindOAuthClientById.mockResolvedValue(confidentialClient);
    const result = await model.getClient('conf-client', null);
    expect(result).not.toBe(false);
    expect((result as { clientId: string }).clientId).toBe('conf-client');
  });

  it('still accepts a public (secret-less) client without a secret', async () => {
    mockFindOAuthClientById.mockResolvedValue(publicClient);
    const result = await model.getClient('pub-client');
    expect(result).not.toBe(false);
  });
});

describe('oauthModel.getRefreshToken requires a valid resource audience', () => {
  const model = getOAuthModel();
  const baseToken = {
    refreshToken: 'legacy-refresh-token',
    refreshTokenExpiresAt: new Date(Date.now() + 60_000),
    clientId: 'conf-client',
    scope: 'read',
    username: 'alice',
    sessionVersion: 'session-version',
  };

  beforeEach(() => {
    mockGetToken.mockReset();
    mockFindOAuthClientById.mockReset();
    mockFindOAuthClientById.mockResolvedValue(confidentialClient);
  });

  it('rejects a legacy refresh token without a stored resource audience', async () => {
    mockGetToken.mockResolvedValue(baseToken);
    await expect(model.getRefreshToken('legacy-refresh-token')).resolves.toBe(false);
  });

  it('rejects a refresh token with a malformed resource audience', async () => {
    mockGetToken.mockResolvedValue({ ...baseToken, resource: '/mcp' });
    await expect(model.getRefreshToken('legacy-refresh-token')).resolves.toBe(false);
  });

  it('preserves a valid absolute resource audience on refresh', async () => {
    mockGetToken.mockResolvedValue({ ...baseToken, resource: 'https://mcp.example.com/mcp' });
    const result = await model.getRefreshToken('legacy-refresh-token');
    expect(result).not.toBe(false);
    expect((result as any).user.resource).toBe('https://mcp.example.com/mcp');
  });
});

describe('oauthModel.saveAuthorizationCode requires PKCE S256 for public clients (GHSA-3m7m)', () => {
  const model = getOAuthModel();

  const baseCode = {
    redirectUri: 'https://app.example/cb',
    scope: ['read'],
    codeChallenge: undefined as string | undefined,
    codeChallengeMethod: undefined as string | undefined,
  };
  const user = {
    username: 'alice',
    sessionVersion: getUserSessionVersion({ username: 'alice', password: 'hashed' }),
  };

  beforeEach(() => {
    mockSaveAuthorizationCode.mockReset();
    mockSaveAuthorizationCode.mockReturnValue({ code: 'abc' });
  });

  it('rejects a public client authorization code without a challenge', async () => {
    const client = { id: 'pub-client', clientId: 'pub-client' } as never;
    await expect(
      model.saveAuthorizationCode(baseCode as never, client, user as never),
    ).rejects.toThrow(/PKCE/i);
    expect(mockSaveAuthorizationCode).not.toHaveBeenCalled();
  });

  it('rejects a public client using the plain challenge method', async () => {
    const client = { id: 'pub-client', clientId: 'pub-client' } as never;
    await expect(
      model.saveAuthorizationCode(
        { ...baseCode, codeChallenge: 'abc', codeChallengeMethod: 'plain' } as never,
        client,
        user as never,
      ),
    ).rejects.toThrow(/S256/i);
    expect(mockSaveAuthorizationCode).not.toHaveBeenCalled();
  });

  it('accepts a public client with an S256 challenge', async () => {
    const client = { id: 'pub-client', clientId: 'pub-client' } as never;
    await expect(
      model.saveAuthorizationCode(
        { ...baseCode, codeChallenge: 'abc', codeChallengeMethod: 'S256' } as never,
        client,
        user as never,
      ),
    ).resolves.toBeDefined();
    expect(mockSaveAuthorizationCode).toHaveBeenCalledTimes(1);
  });

  it('does not require PKCE for confidential clients (backwards compatible)', async () => {
    const client = {
      id: 'conf-client',
      clientId: 'conf-client',
      clientSecret: 'top-secret',
    } as never;
    await expect(
      model.saveAuthorizationCode(baseCode as never, client, user as never),
    ).resolves.toBeDefined();
    expect(mockSaveAuthorizationCode).toHaveBeenCalledTimes(1);
  });
});

describe('oauthModel.getAuthorizationCode requires a valid resource audience', () => {
  const model = getOAuthModel();
  const baseCode = {
    code: 'authorization-code',
    clientId: 'conf-client',
    username: 'alice',
    sessionVersion: 'session-version',
    suspendedAt: null,
    scope: 'read',
    redirectUri: 'https://app.example/cb',
    expiresAt: new Date(Date.now() + 60_000),
  };

  beforeEach(() => {
    mockGetAuthorizationCode.mockReset();
    mockFindOAuthClientById.mockReset();
    mockFindOAuthClientById.mockResolvedValue(confidentialClient);
  });

  it('rejects a persisted authorization code without a resource audience', async () => {
    mockGetAuthorizationCode.mockResolvedValue(baseCode);
    await expect(model.getAuthorizationCode('authorization-code')).resolves.toBe(false);
    expect(mockFindOAuthClientById).not.toHaveBeenCalled();
  });

  it('rejects a persisted authorization code with a malformed resource audience', async () => {
    mockGetAuthorizationCode.mockResolvedValue({ ...baseCode, resource: '/mcp' });
    await expect(model.getAuthorizationCode('authorization-code')).resolves.toBe(false);
    expect(mockFindOAuthClientById).not.toHaveBeenCalled();
  });

  it('preserves a valid resource audience when loading an authorization code', async () => {
    mockGetAuthorizationCode.mockResolvedValue({
      ...baseCode,
      resource: 'https://mcp.example.com/mcp',
    });
    const result = await model.getAuthorizationCode('authorization-code');
    expect(result).not.toBe(false);
    expect((result as any).user.resource).toBe('https://mcp.example.com/mcp');
  });
});
