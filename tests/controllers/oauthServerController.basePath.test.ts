jest.mock('../../src/services/oauthServerService.js', () => ({
  getOAuthServer: jest.fn(),
  handleTokenRequest: jest.fn(),
  handleAuthenticateRequest: jest.fn(),
}));

jest.mock('../../src/models/OAuth.js', () => ({
  findOAuthClientById: jest.fn(),
}));

jest.mock('../../src/services/betterAuthSession.js', () => ({
  resolveBetterAuthUser: jest.fn(),
}));

jest.mock('../../src/utils/frontendShell.js', () => ({
  injectOAuthConsentShell: jest.fn(),
}));

jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: () => ({ get: async () => ({}) }),
  getGroupDao: jest.fn(),
  getServerDao: jest.fn(),
}));

import config from '../../src/config/index.js';
import { getAuthorize } from '../../src/controllers/oauthServerController.js';
import { getOAuthServer } from '../../src/services/oauthServerService.js';
import { findOAuthClientById } from '../../src/models/OAuth.js';
import { resolveBetterAuthUser } from '../../src/services/betterAuthSession.js';

const createResponse = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
  redirect: jest.fn().mockReturnThis(),
  type: jest.fn().mockReturnThis(),
  send: jest.fn().mockReturnThis(),
});

const createRequest = () => ({
  query: {
    client_id: 'trusted-client',
    redirect_uri: 'https://trusted.example.com/callback',
    response_type: 'code',
    scope: 'read write',
    resource: 'https://hub.example.com/mcp',
  },
  body: {},
  header: jest.fn().mockReturnValue(undefined),
  originalUrl: '/oauth/authorize?client_id=trusted-client',
  t: (key: string) => key,
});

describe('oauthServerController getAuthorize login redirect with BASE_PATH', () => {
  const originalBasePath = config.basePath;

  beforeEach(() => {
    jest.clearAllMocks();
    (getOAuthServer as jest.Mock).mockReturnValue({});
    (findOAuthClientById as jest.Mock).mockResolvedValue({
      clientId: 'trusted-client',
      name: 'Trusted Client',
      clientSecret: 'confidential-secret',
      redirectUris: ['https://trusted.example.com/callback'],
    });
    // No authenticated user: getAuthorize must send the browser to the login page.
    (resolveBetterAuthUser as jest.Mock).mockResolvedValue(null);
  });

  afterEach(() => {
    config.basePath = originalBasePath;
  });

  it('prefixes the login redirect with the configured base path', async () => {
    config.basePath = '/mcphub';
    const res = createResponse();

    await getAuthorize(createRequest() as any, res as any);

    expect(res.redirect).toHaveBeenCalledTimes(1);
    const target = (res.redirect as jest.Mock).mock.calls[0][0] as string;
    expect(target).toBe(
      `/mcphub/login?returnUrl=${encodeURIComponent('/oauth/authorize?client_id=trusted-client')}`,
    );
  });

  it('keeps the root login redirect when no base path is configured', async () => {
    config.basePath = '';
    const res = createResponse();

    await getAuthorize(createRequest() as any, res as any);

    expect(res.redirect).toHaveBeenCalledTimes(1);
    const target = (res.redirect as jest.Mock).mock.calls[0][0] as string;
    expect(target).toBe(
      `/login?returnUrl=${encodeURIComponent('/oauth/authorize?client_id=trusted-client')}`,
    );
  });

  it('uses the configured base path as form action in the fallback consent HTML', async () => {
    config.basePath = '/mcphub';
    (resolveBetterAuthUser as jest.Mock).mockResolvedValue({ username: 'alice' });
    const res = createResponse();

    await getAuthorize(createRequest() as any, res as any);

    expect(res.send).toHaveBeenCalledTimes(1);
    const html = (res.send as jest.Mock).mock.calls[0][0] as string;
    expect(html).toContain('action="/mcphub/oauth/authorize"');
    expect(html).not.toContain('action="/oauth/authorize"');
  });
});
