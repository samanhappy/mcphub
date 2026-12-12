jest.mock('../../src/services/oauthServerService.js', () => ({
  isOAuthServerEnabled: jest.fn(),
}));

jest.mock('../../src/models/OAuth.js', () => ({
  getToken: jest.fn(),
}));

jest.mock('../../src/utils/userSession.js', () => ({
  resolveUserSession: jest.fn(),
}));

import { resolveOAuthUserFromToken } from '../../src/utils/oauthBearer.js';
import { isOAuthServerEnabled } from '../../src/services/oauthServerService.js';
import { getToken as getOAuthStoredToken } from '../../src/models/OAuth.js';
import { resolveUserSession } from '../../src/utils/userSession.js';

const mockIsOAuthServerEnabled = isOAuthServerEnabled as jest.MockedFunction<
  typeof isOAuthServerEnabled
>;
const mockGetOAuthStoredToken = getOAuthStoredToken as jest.MockedFunction<
  typeof getOAuthStoredToken
>;
const mockResolveUserSession = resolveUserSession as jest.MockedFunction<typeof resolveUserSession>;

describe('resolveOAuthUserFromToken', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsOAuthServerEnabled.mockReturnValue(true);
  });

  it('preserves dbUser.id and allowStdioInstall on resolved OAuth user', async () => {
    mockGetOAuthStoredToken.mockResolvedValue({
      accessToken: 'oauth-token-1',
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
      clientId: 'client-1',
      username: 'alice',
    });
    mockResolveUserSession.mockResolvedValue({
      id: 'user-uuid-alice',
      username: 'alice',
      password: 'hashed-password',
      isAdmin: false,
      allowStdioInstall: true,
      userGroups: ['eng'],
    });

    const user = await resolveOAuthUserFromToken('oauth-token-1');

    expect(user).toEqual({
      id: 'user-uuid-alice',
      username: 'alice',
      password: '',
      isAdmin: false,
      allowStdioInstall: true,
      userGroups: ['eng'],
    });
  });

  it('omits id and allowStdioInstall when absent on dbUser', async () => {
    mockGetOAuthStoredToken.mockResolvedValue({
      accessToken: 'oauth-token-2',
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
      clientId: 'client-1',
      username: 'bob',
    });
    mockResolveUserSession.mockResolvedValue({
      username: 'bob',
      password: 'hashed-password',
      isAdmin: true,
    });

    const user = await resolveOAuthUserFromToken('oauth-token-2');

    expect(user).toEqual({
      username: 'bob',
      password: '',
      isAdmin: true,
      userGroups: undefined,
    });
    expect(user).not.toHaveProperty('id');
    expect(user).not.toHaveProperty('allowStdioInstall');
  });

  it('returns null when OAuth server is disabled or user session is missing', async () => {
    mockIsOAuthServerEnabled.mockReturnValue(false);
    expect(await resolveOAuthUserFromToken('oauth-token-1')).toBeNull();

    mockIsOAuthServerEnabled.mockReturnValue(true);
    mockGetOAuthStoredToken.mockResolvedValue({
      accessToken: 'oauth-token-3',
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
      clientId: 'client-1',
      username: 'disabled-user',
    });
    mockResolveUserSession.mockResolvedValue(null);
    expect(await resolveOAuthUserFromToken('oauth-token-3')).toBeNull();
  });
});

describe('resolveOAuthUserFromToken resource binding', () => {
  const resource = 'https://hub.example/mcp';

  beforeEach(() => {
    mockIsOAuthServerEnabled.mockReturnValue(true);
    mockGetOAuthStoredToken.mockResolvedValue({
      accessToken: 'resource-token',
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
      clientId: 'client-1',
      username: 'alice',
      resource,
    });
    mockResolveUserSession.mockResolvedValue({
      username: 'alice',
      password: 'hashed-password',
      isAdmin: false,
      userGroups: [],
    });
  });

  it('accepts a token for its exact protected resource', async () => {
    await expect(resolveOAuthUserFromToken('resource-token', resource)).resolves.toMatchObject({
      username: 'alice',
    });
  });

  it('rejects a token presented to a different protected resource', async () => {
    await expect(
      resolveOAuthUserFromToken('resource-token', 'https://hub.example/other-mcp'),
    ).resolves.toBeNull();
    expect(mockResolveUserSession).not.toHaveBeenCalled();
  });

  it('rejects a token without resource binding on a protected resource', async () => {
    mockGetOAuthStoredToken.mockResolvedValue({
      accessToken: 'legacy-token',
      accessTokenExpiresAt: new Date(Date.now() + 60_000),
      clientId: 'client-1',
      username: 'alice',
    });

    await expect(resolveOAuthUserFromToken('legacy-token', resource)).resolves.toBeNull();
  });
});
