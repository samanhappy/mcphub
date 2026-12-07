const mockGetServerByName = jest.fn();
const mockReconnectServer = jest.fn();

jest.mock('../../src/services/mcpService.js', () => ({
  getServerByName: mockGetServerByName,
  reconnectServer: mockReconnectServer,
}));

jest.mock('../../src/services/oauthSettingsStore.js', () => ({
  loadServerConfig: jest.fn(),
}));

jest.mock('../../src/services/serverConfigEnvironment.js', () => ({
  expandServerConfig: jest.fn(),
}));

import {
  getOrStartSharedOAuthAuthorization,
  SHARED_OAUTH_MIN_REMAINING_MS,
} from '../../src/services/sharedOAuthFlowService.js';
import { OAUTH_STATE_TTL_MS } from '../../src/utils/oauthStateTtl.js';

const NOW = 1_800_000_000_000;

const oauthRequiredServer = (
  state: string,
  createdAt: number | undefined,
  url = `https://idp/authorize?state=${state}`,
) => ({
  name: 'remote',
  status: 'oauth_required',
  oauth: { authorizationUrl: url, state },
  config: { oauth: { pendingAuthorization: { state, createdAt, authorizationUrl: url } } },
});

describe('getOrStartSharedOAuthAuthorization (#1682)', () => {
  let nowSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    nowSpy = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  afterEach(() => {
    nowSpy.mockRestore();
  });

  it('reuses the stored URL while enough of its TTL remains', async () => {
    const createdAt = NOW - 60_000;
    mockGetServerByName.mockReturnValue(oauthRequiredServer('fresh', createdAt));

    const result = await getOrStartSharedOAuthAuthorization('remote');

    expect(mockReconnectServer).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: 'authorization_required',
      authorizationUrl: 'https://idp/authorize?state=fresh',
      expiresAt: createdAt + OAUTH_STATE_TTL_MS,
      clientIdConfigured: undefined,
    });
  });

  it('reconnects and returns the new URL when the stored one is expired', async () => {
    const stale = oauthRequiredServer('old', NOW - 5.5 * 60 * 60 * 1000);
    const fresh = oauthRequiredServer('new', NOW);
    mockGetServerByName.mockReturnValueOnce(stale).mockReturnValue(fresh);

    const result = await getOrStartSharedOAuthAuthorization('remote');

    expect(mockReconnectServer).toHaveBeenCalledWith('remote');
    expect(result).toMatchObject({
      status: 'authorization_required',
      authorizationUrl: 'https://idp/authorize?state=new',
      expiresAt: NOW + OAUTH_STATE_TTL_MS,
    });
  });

  it('reconnects when too little of the TTL remains to finish signing in', async () => {
    const almostExpired = NOW - (OAUTH_STATE_TTL_MS - SHARED_OAUTH_MIN_REMAINING_MS + 1);
    mockGetServerByName
      .mockReturnValueOnce(oauthRequiredServer('old', almostExpired))
      .mockReturnValue(oauthRequiredServer('new', NOW));

    const result = await getOrStartSharedOAuthAuthorization('remote');

    expect(mockReconnectServer).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ authorizationUrl: 'https://idp/authorize?state=new' });
  });

  it('reconnects when the runtime state no longer matches the persisted flow', async () => {
    const mismatched = oauthRequiredServer('runtime', NOW);
    mismatched.config.oauth.pendingAuthorization.state = 'persisted';
    mockGetServerByName
      .mockReturnValueOnce(mismatched)
      .mockReturnValue(oauthRequiredServer('new', NOW));

    const result = await getOrStartSharedOAuthAuthorization('remote');

    expect(mockReconnectServer).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ authorizationUrl: 'https://idp/authorize?state=new' });
  });

  it('reconnects when no URL was published (expired link dropped at startup)', async () => {
    const withoutUrl = oauthRequiredServer('old', NOW - OAUTH_STATE_TTL_MS - 1);
    withoutUrl.oauth.authorizationUrl = undefined as unknown as string;
    mockGetServerByName
      .mockReturnValueOnce(withoutUrl)
      .mockReturnValue(oauthRequiredServer('new', NOW));

    const result = await getOrStartSharedOAuthAuthorization('remote');

    expect(mockReconnectServer).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ authorizationUrl: 'https://idp/authorize?state=new' });
  });

  it('reports connected when the reconnect no longer needs authorization', async () => {
    mockGetServerByName
      .mockReturnValueOnce(oauthRequiredServer('old', NOW - OAUTH_STATE_TTL_MS - 1))
      .mockReturnValue({ name: 'remote', status: 'connected', config: {} });

    await expect(getOrStartSharedOAuthAuthorization('remote')).resolves.toEqual({
      status: 'connected',
    });
  });

  it('reports unavailable when the reconnect fails instead of publishing a URL', async () => {
    mockGetServerByName
      .mockReturnValueOnce(oauthRequiredServer('old', NOW - OAUTH_STATE_TTL_MS - 1))
      .mockReturnValue({ name: 'remote', status: 'disconnected', config: {} });

    await expect(getOrStartSharedOAuthAuthorization('remote')).resolves.toEqual({
      status: 'unavailable',
      serverStatus: 'disconnected',
    });
  });
});
