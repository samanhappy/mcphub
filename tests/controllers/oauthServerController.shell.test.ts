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

const mockGetSystemConfig = jest.fn();
jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: () => ({ get: mockGetSystemConfig }),
  getGroupDao: jest.fn(),
  getServerDao: jest.fn(),
}));

import { getAuthorize } from '../../src/controllers/oauthServerController.js';
import { getOAuthServer } from '../../src/services/oauthServerService.js';
import { findOAuthClientById } from '../../src/models/OAuth.js';
import { resolveBetterAuthUser } from '../../src/services/betterAuthSession.js';
import { injectOAuthConsentShell } from '../../src/utils/frontendShell.js';
import { getGroupDao, getServerDao } from '../../src/dao/index.js';

type MockResponse = {
  status: jest.Mock;
  json: jest.Mock;
  redirect: jest.Mock;
  type: jest.Mock;
  send: jest.Mock;
};

const createResponse = (): MockResponse => {
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    redirect: jest.fn().mockReturnThis(),
    type: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
  };

  return res;
};

const createRequest = (overrides: Record<string, unknown> = {}) => ({
  query: {
    client_id: 'trusted-client',
    redirect_uri: 'https://trusted.example.com/callback',
    response_type: 'code',
    scope: 'read write',
    // RFC 8707 resource is mandatory: authorization is rejected without it.
    resource: 'https://mcphub.example.com/mcp',
  },
  body: {},
  header: jest.fn().mockReturnValue(undefined),
  originalUrl: '/oauth/authorize?client_id=trusted-client',
  t: (key: string) => key,
  ...overrides,
});

describe('oauthServerController getAuthorize consent shell', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSystemConfig.mockResolvedValue({});

    (getOAuthServer as jest.Mock).mockReturnValue({});

    (findOAuthClientById as jest.Mock).mockResolvedValue({
      clientId: 'trusted-client',
      name: 'Trusted Client',
      // Confidential client: skips the public-client PKCE requirement so the
      // consent-shell assertions stay focused on rendering.
      clientSecret: 'confidential-secret',
      redirectUris: ['https://trusted.example.com/callback'],
    });

    (resolveBetterAuthUser as jest.Mock).mockResolvedValue({
      username: 'alice',
      isAdmin: false,
    });

    // Default: no group/server matches the target name.
    (getGroupDao as jest.Mock).mockReturnValue({
      findByName: jest.fn().mockResolvedValue(null),
    });
    (getServerDao as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue(null),
    });
  });

  it('serves the SPA consent shell with the injected consent context when the frontend build is available', async () => {
    (injectOAuthConsentShell as jest.Mock).mockReturnValue(
      '<html><body data-test="shell">SPA consent shell</body></html>',
    );

    const req = createRequest();
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    expect(injectOAuthConsentShell).toHaveBeenCalledTimes(1);

    const context = (injectOAuthConsentShell as jest.Mock).mock.calls[0][0];
    expect(context).toMatchObject({
      clientName: 'Trusted Client',
      clientId: 'trusted-client',
      redirectUri: 'https://trusted.example.com/callback',
      responseType: 'code',
      scope: 'read write',
    });
    expect(context.scopes).toEqual([
      { name: 'read', description: 'Read access to your MCP servers and tools' },
      { name: 'write', description: 'Execute tools and modify MCP server configurations' },
    ]);

    expect(res.type).toHaveBeenCalledWith('html');
    expect(res.send).toHaveBeenCalledWith(
      '<html><body data-test="shell">SPA consent shell</body></html>',
    );
  });

  it.each(['/proxy/mcp-admin', '/proxy/MCP-ADMIN'])(
    'labels %s as the admin endpoint behind a public URL path prefix',
    async (path) => {
      mockGetSystemConfig.mockResolvedValue({
        install: { baseUrl: 'https://mcphub.example.com/proxy' },
      });
      (injectOAuthConsentShell as jest.Mock).mockReturnValue('<html>shell</html>');
      const base = createRequest();
      const req = createRequest({
        query: { ...base.query, resource: `https://mcphub.example.com${path}` },
      });

      await getAuthorize(req as any, createResponse() as any);

      const context = (injectOAuthConsentShell as jest.Mock).mock.calls[0][0];
      expect(context.resource).toMatchObject({ kind: 'admin', path });
    },
  );

  it('includes state, PKCE and token fields in the injected consent context when present', async () => {
    (injectOAuthConsentShell as jest.Mock).mockReturnValue('<html>shell</html>');

    const req = createRequest({
      query: {
        client_id: 'trusted-client',
        redirect_uri: 'https://trusted.example.com/callback',
        response_type: 'code',
        scope: 'read',
        state: 'state-123',
        code_challenge: 'abc123',
        code_challenge_method: 'S256',
        token: 'jwt-token',
        resource: 'https://mcphub.example.com/mcp',
      },
    });
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    const context = (injectOAuthConsentShell as jest.Mock).mock.calls[0][0];
    expect(context).toMatchObject({
      state: 'state-123',
      codeChallenge: 'abc123',
      codeChallengeMethod: 'S256',
      token: 'jwt-token',
    });
  });

  it('falls back to the legacy inline consent HTML when the frontend shell is unavailable', async () => {
    (injectOAuthConsentShell as jest.Mock).mockReturnValue(null);

    const req = createRequest();
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    expect(injectOAuthConsentShell).toHaveBeenCalledTimes(1);
    expect(res.send).toHaveBeenCalledWith(expect.any(String));

    const html = (res.send as jest.Mock).mock.calls[0][0] as string;
    // Legacy page is still a fully functional consent form POSTing to /oauth/authorize.
    expect(html).toContain('<form method="POST" action="/oauth/authorize"');
    expect(html).toContain('Trusted Client');
  });

  it('redirects unauthenticated users to the login page before rendering consent', async () => {
    (resolveBetterAuthUser as jest.Mock).mockResolvedValue(null);

    const req = createRequest();
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('/login?returnUrl='));
    expect(injectOAuthConsentShell).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
  });

  it('passes the RFC 8707 resource target into the consent context', async () => {
    (injectOAuthConsentShell as jest.Mock).mockReturnValue('<html>shell</html>');

    const req = createRequest({
      query: {
        client_id: 'trusted-client',
        redirect_uri: 'https://trusted.example.com/callback',
        response_type: 'code',
        scope: 'read',
        resource: 'https://mcphub.example.com/mcp',
      },
    });
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    const context = (injectOAuthConsentShell as jest.Mock).mock.calls[0][0];
    expect(context.resource).toEqual({
      raw: 'https://mcphub.example.com/mcp',
      path: '/mcp',
      kind: 'all',
    });
  });

  it('resolves /mcp/{name} to a server via the DAOs', async () => {
    (getServerDao as jest.Mock).mockReturnValue({
      findById: jest.fn().mockResolvedValue({ name: 'toggl' }),
    });

    const req = createRequest({
      query: {
        client_id: 'trusted-client',
        redirect_uri: 'https://trusted.example.com/callback',
        response_type: 'code',
        scope: 'read',
        resource: 'https://mcphub.example.com/mcp/toggl',
      },
    });
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    const context = (injectOAuthConsentShell as jest.Mock).mock.calls[0][0];
    expect(context.resource).toMatchObject({ kind: 'server', name: 'toggl' });
  });

  it('resolves /mcp/{name} to a group via the DAOs (group wins over server)', async () => {
    (getGroupDao as jest.Mock).mockReturnValue({
      findByName: jest.fn().mockResolvedValue({ name: 'toggl' }),
    });

    const req = createRequest({
      query: {
        client_id: 'trusted-client',
        redirect_uri: 'https://trusted.example.com/callback',
        response_type: 'code',
        scope: 'read',
        resource: 'https://mcphub.example.com/mcp/toggl',
      },
    });
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    const context = (injectOAuthConsentShell as jest.Mock).mock.calls[0][0];
    expect(context.resource).toMatchObject({ kind: 'group', name: 'toggl' });
  });

  it('marks /mcp/{name} as unknown when it matches no server or group', async () => {
    const req = createRequest({
      query: {
        client_id: 'trusted-client',
        redirect_uri: 'https://trusted.example.com/callback',
        response_type: 'code',
        scope: 'read',
        resource: 'https://mcphub.example.com/mcp/does-not-exist',
      },
    });
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    const context = (injectOAuthConsentShell as jest.Mock).mock.calls[0][0];
    expect(context.resource).toMatchObject({
      kind: 'unknown',
      name: 'does-not-exist',
    });
  });

  it('passes RFC 7591 client metadata into the consent context', async () => {
    (findOAuthClientById as jest.Mock).mockResolvedValue({
      clientId: 'e9d6adf9e48449e6bee3f8b6fb024297',
      name: 'Claude',
      // Confidential client (skips public-client PKCE requirement)
      clientSecret: 'confidential-secret',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      metadata: {
        application_type: 'web',
        contacts: ['security@example.com'],
        logo_uri: 'https://example.com/logo.png',
        client_uri: 'https://example.com',
        policy_uri: 'https://example.com/privacy',
        tos_uri: 'https://example.com/terms',
      },
    });

    const req = createRequest({
      query: {
        client_id: 'e9d6adf9e48449e6bee3f8b6fb024297',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        response_type: 'code',
        scope: 'read',
        resource: 'https://mcphub.example.com/mcp',
      },
    });
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    const context = (injectOAuthConsentShell as jest.Mock).mock.calls[0][0];
    expect(context.client).toEqual({
      applicationType: 'web',
      contacts: ['security@example.com'],
      logoUri: 'https://example.com/logo.png',
      clientUri: 'https://example.com',
      policyUri: 'https://example.com/privacy',
      tosUri: 'https://example.com/terms',
    });
  });

  it('rejects a resource-less authorization request before login or consent', async () => {
    // P2 regression: without a resource the issued token could never be used on
    // a protected MCP route, so fail closed before login/consent/code issuance.
    const { resource: _omitted, ...queryWithoutResource } = createRequest().query as Record<
      string,
      unknown
    >;
    const req = createRequest({ query: queryWithoutResource });
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error=invalid_request'));
    expect(res.redirect).toHaveBeenCalledWith(
      expect.stringContaining('error_description=Missing+resource'),
    );
    expect(injectOAuthConsentShell).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
  });

  it.each([
    ['whitespace-only', '   '],
    ['empty', ''],
  ])('rejects a %s resource before consent instead of rendering it', async (_label, value) => {
    // A blank value is as unusable as an omitted one: no protected route would
    // ever match it, so it must not reach the consent screen.
    const req = createRequest({ query: { ...createRequest().query, resource: value } });
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error=invalid_request'));
    expect(res.redirect).toHaveBeenCalledWith(
      expect.stringContaining('error_description=Missing+resource'),
    );
    expect(injectOAuthConsentShell).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
  });

  it.each([
    ['relative path', '/mcp'],
    ['fragment-bearing URI', 'https://mcphub.example.com/mcp#fragment'],
  ])('rejects a %s resource before consent', async (_label, value) => {
    const req = createRequest({ query: { ...createRequest().query, resource: value } });
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('error=invalid_target'));
    expect(injectOAuthConsentShell).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
  });

  it('rejects a repeated resource parameter as invalid_request, not a server error', async () => {
    // Express/qs parses `?resource=a&resource=b` into an array. Previously the
    // string validator threw, surfacing a 500 from the outer catch.
    const req = createRequest({
      query: {
        ...createRequest().query,
        resource: ['https://a.example/mcp', 'https://b.example/mcp'],
      },
    });
    const res = createResponse();

    await getAuthorize(req as any, res as any);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'invalid_request',
      error_description: 'resource must be a single value',
    });
    expect(injectOAuthConsentShell).not.toHaveBeenCalled();
  });
});
