import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import type {
  IGroup,
  IOAuthClient,
  IOAuthToken,
  IUser,
  OAuthClientApproval,
} from '../../src/types/index.js';
import type { ServerConfigWithName } from '../../src/dao/ServerDao.js';

let users: IUser[] = [];
let servers: ServerConfigWithName[] = [];
let groups: IGroup[] = [];
let clients: IOAuthClient[] = [];
let approvals: OAuthClientApproval[] = [];
let tokens: IOAuthToken[] = [];
let allowedScopes = ['read', 'write'];
let requireState = false;
let alwaysShowApprovalScreen = false;
let routingConfig:
  | { enableGroupNameRoute?: boolean; groupServerNameConflict?: 'deny' | 'prefer-group' }
  | undefined;
const publicInstallBaseUrl = 'https://hub.example';

jest.mock('../../src/dao/index.js', () => ({
  getOAuthApprovalDao: () => ({
    findById: async (id: string) => approvals.find((row) => row.id === id) ?? null,
    findByUsername: async (username: string) =>
      approvals.filter((row) => row.username === username),
    save: async (row: OAuthClientApproval) => {
      approvals.push(row);
    },
    deleteByUserAndClient: async (username: string, clientId: string) => {
      approvals = approvals.filter((row) => row.username !== username || row.clientId !== clientId);
    },
    deleteByUsername: async (username: string) => {
      approvals = approvals.filter((row) => row.username !== username);
    },
  }),
  getUserDao: () => ({
    findByUsername: async (username: string) => users.find((user) => user.username === username),
  }),
  getServerDao: () => ({
    findById: async (name: string) => servers.find((server) => server.name === name),
    findAll: async () => servers,
  }),
  getGroupDao: () => ({
    findById: async (id: string) => groups.find((group) => group.id === id) ?? null,
    findByName: async (name: string) => groups.find((group) => group.name === name) ?? null,
  }),
  getOAuthClientDao: () => ({
    findByClientId: async (clientId: string) =>
      clients.find((client) => client.clientId === clientId),
  }),
  getOAuthTokenDao: () => ({
    findByAccessToken: async (value: string) => tokens.find((token) => token.accessToken === value),
    findByRefreshToken: async (value: string) =>
      tokens.find((token) => token.refreshToken === value),
    create: async (token: IOAuthToken) => {
      tokens.push(token);
      return token;
    },
    findByUsername: async (username: string) =>
      tokens.filter((token) => token.username === username),
    revokeToken: async (value: string) => {
      tokens = tokens.filter(
        (token) => token.accessToken !== value && token.refreshToken !== value,
      );
      return true;
    },
  }),
  getSystemConfigDao: () => ({
    get: async () => ({
      install: { baseUrl: publicInstallBaseUrl },
      oauthServer: { enabled: true, alwaysShowApprovalScreen, allowedScopes, requireState },
      routing: routingConfig,
    }),
  }),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getCredentialBindingDao: () =>
    new (jest.requireActual('../../src/dao/CredentialBindingDao.js').CredentialBindingDaoImpl)(),
  getServerDao: () => ({
    findById: async (name: string) => servers.find((server) => server.name === name),
    findAll: async () => servers,
  }),
  getUserDao: () => ({
    findByUsername: async (username: string) => users.find((user) => user.username === username),
  }),
  getSystemConfigDao: () => ({
    get: async () => ({
      install: { baseUrl: publicInstallBaseUrl },
      oauthServer: { enabled: true, alwaysShowApprovalScreen, allowedScopes, requireState },
      routing: routingConfig,
    }),
  }),
}));

jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: async () => ({ enabled: false }),
}));
jest.mock('../../src/services/betterAuthSession.js', () => ({
  resolveBetterAuthUser: async () => null,
}));
jest.mock('../../src/services/mcpService.js', () => ({
  getServerByName: jest.fn(),
  getServerByOAuthState: jest.fn(),
  getServerByPendingOAuthState: jest.fn(),
  connectClientWithDiagnostics: jest.fn(),
  createTransportFromConfig: jest.fn(),
  updateServerToolsCache: jest.fn(),
}));
jest.mock('openid-client', () => ({}));

import { JWT_SECRET } from '../../src/config/jwt.js';
import { getUserSessionVersion } from '../../src/utils/userSession.js';
import {
  getAuthorize,
  postAuthorize,
  postCredentialAuthorize,
  postToken,
} from '../../src/controllers/oauthServerController.js';
import { initOAuthServer, generateCodeChallenge } from '../../src/services/oauthServerService.js';
import {
  decryptCredentialValues,
  getCredentialBindingStatus,
  resolveCredentialBinding,
  saveCredentialBinding,
} from '../../src/services/credentialBindingService.js';
import { deleteCredentialBindings } from '../../src/services/credentialBindingService.js';
import { authorizationService } from '../../src/services/authorizationService.js';
import { getCredentialBindingDao } from '../../src/dao/DaoFactory.js';
import { getCredentialContinuationCookieName } from '../../src/services/oauthCredentialContinuationService.js';
import { setFrontendDistPath } from '../../src/utils/frontendShell.js';
import { logger } from '../../src/utils/logger.js';

const COOKIE_PREFIX = `${getCredentialContinuationCookieName()}_`;

const extractCookiePair = (setCookieHeader: string | string[] | undefined): string => {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const match = list.find((entry) => entry.startsWith(COOKIE_PREFIX));
  if (!match) return '';
  return match.split(';')[0];
};

const extractHidden = (html: string, name: string): string => {
  const match = html.match(new RegExp(`name="${name}" value="([^"]*)"`));
  if (!match) throw new Error(`Missing hidden field ${name}`);
  return match[1];
};

describe('Per-user credential binding during OAuth client sign-in (#2156)', () => {
  let app: express.Application;
  let tempDir: string;
  let aliceJwt: string;
  let bobJwt: string;
  const clientVerifier = 'v'.repeat(64);
  const originalEnv = {
    path: process.env.MCPHUB_SETTING_PATH,
    key: process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY,
  };

  const makeCredentialServer = (
    name: string,
    overrides: Partial<ServerConfigWithName> = {},
  ): ServerConfigWithName => ({
    name,
    type: 'streamable-http',
    url: `https://${name}.example/mcp`,
    visibility: 'public',
    enabled: true,
    credentialTemplate: [
      { target: 'headers', name: 'Authorization', label: `${name} API token`, prefix: 'Bearer ' },
    ],
    ...overrides,
  });

  const makeClient = (overrides: Partial<IOAuthClient> = {}): IOAuthClient => ({
    clientId: 'hermes-client',
    name: 'Hermes',
    redirectUris: ['https://hermes.example/callback'],
    grants: ['authorization_code', 'refresh_token'],
    ...overrides,
  });

  const clientAuthPayload = (
    token: string,
    overrides: Record<string, string | undefined> = {},
  ) => ({
    client_id: 'hermes-client',
    redirect_uri: 'https://hermes.example/callback',
    response_type: 'code',
    scope: 'read',
    state: 'hermes-state-1',
    code_challenge: generateCodeChallenge(clientVerifier),
    code_challenge_method: 'S256',
    resource: `${publicInstallBaseUrl}/mcp/zammad`,
    token,
    allow: 'true',
    ...overrides,
  });

  const buildApp = () => {
    const instance = express();
    instance.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
    instance.use(express.urlencoded({ extended: false }));
    instance.use(express.json());
    instance.get('/oauth/authorize', getAuthorize);
    instance.post('/oauth/authorize', postAuthorize);
    instance.post('/oauth/credentials', postCredentialAuthorize);
    instance.post('/oauth/token', postToken);
    return instance;
  };

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-signin-'));
    process.env.MCPHUB_SETTING_PATH = path.join(tempDir, 'settings.json');
    process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64');

    users = [
      { username: 'alice', password: 'alice-hash-v1', isAdmin: false },
      { username: 'bob', password: 'bob-hash-v1', isAdmin: false },
    ];
    aliceJwt = jwt.sign(
      { user: { username: 'alice', sessionVersion: getUserSessionVersion(users[0]) } },
      JWT_SECRET,
    );
    bobJwt = jwt.sign(
      { user: { username: 'bob', sessionVersion: getUserSessionVersion(users[1]) } },
      JWT_SECRET,
    );

    servers = [makeCredentialServer('zammad')];
    groups = [];
    clients = [makeClient()];
    approvals = [];
    tokens = [];
    allowedScopes = ['read', 'write'];
    requireState = false;
    alwaysShowApprovalScreen = false;
    routingConfig = undefined;

    jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);

    await initOAuthServer();
    app = buildApp();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalEnv.path === undefined) delete process.env.MCPHUB_SETTING_PATH;
    else process.env.MCPHUB_SETTING_PATH = originalEnv.path;
    if (originalEnv.key === undefined) delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
    else process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = originalEnv.key;
  });

  const startCredentialStep = async (
    token = aliceJwt,
    overrides: Record<string, string | undefined> = {},
  ) => {
    const res = await request(app)
      .post('/oauth/authorize')
      .send(clientAuthPayload(token, overrides));
    const html = typeof res.text === 'string' ? res.text : '';
    return {
      res,
      html,
      cookie: extractCookiePair(res.headers['set-cookie']),
      continuation: res.status === 200 ? extractHidden(html, 'continuation') : '',
      csrf: res.status === 200 ? extractHidden(html, 'csrf') : '',
    };
  };

  const submitCredentials = (
    step: Awaited<ReturnType<typeof startCredentialStep>>,
    action: 'save' | 'skip' | 'cancel',
    fields: Record<string, string> = {},
    overrides: Record<string, string> = {},
  ) =>
    request(app)
      .post('/oauth/credentials')
      .set('Cookie', step.cookie)
      .type('form')
      .send({
        continuation: step.continuation,
        csrf: step.csrf,
        action,
        ...fields,
        ...overrides,
      });

  const exchangeCode = async (location: string) => {
    const code = new URL(location).searchParams.get('code')!;
    return request(app).post('/oauth/token').type('form').send({
      grant_type: 'authorization_code',
      client_id: 'hermes-client',
      redirect_uri: 'https://hermes.example/callback',
      code,
      code_verifier: clientVerifier,
    });
  };

  it('completes a single-server credential onboarding in one browser handoff and issues a token', async () => {
    const step = await startCredentialStep();
    expect(step.res.status).toBe(200);
    expect(step.res.headers['content-type']).toContain('text/html');
    expect(step.cookie).toMatch(new RegExp(`^${COOKIE_PREFIX}[0-9a-f]{16}=.+`));
    const setCookie = step.res.headers['set-cookie'].join(';');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(step.res.headers['cache-control']).toBe('no-store');
    expect(step.res.headers['referrer-policy']).toBe('no-referrer');
    expect(step.res.headers['x-frame-options']).toBe('DENY');
    expect(step.res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(step.html).toContain('zammad');
    expect(step.html).toContain('zammad API token');
    expect(step.html).toContain('Bearer ');
    expect(step.html).not.toContain('machine-secret');
    expect(approvals).toHaveLength(0);

    const saved = await submitCredentials(step, 'save', { cred_0_0: 'machine-secret' });
    expect(saved.status).toBe(303);
    expect(saved.headers.location).toBeTruthy();
    const callback = new URL(saved.headers.location);
    expect(callback.origin + callback.pathname).toBe('https://hermes.example/callback');
    expect(callback.searchParams.get('state')).toBe('hermes-state-1');
    expect(callback.searchParams.get('iss')).toBe(publicInstallBaseUrl);
    expect(callback.searchParams.get('code')).toBeTruthy();
    expect(saved.headers.location).not.toContain('machine-secret');
    expect(saved.headers['set-cookie'].join(';')).toContain('Max-Age=0');

    const tokenRes = await exchangeCode(saved.headers.location);
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.body.access_token).toBeTruthy();
    expect(approvals).toHaveLength(1);

    const status = await getCredentialBindingStatus('zammad', 'alice', servers[0], false);
    expect(status.configured).toBe(true);
    const binding = await getCredentialBindingDao().get('zammad', 'alice');
    expect(binding).toBeTruthy();
    await expect(decryptCredentialValues(binding!)).resolves.toEqual({
      'headers.Authorization': 'machine-secret',
    });
    const resolved = await resolveCredentialBinding('zammad', 'alice', servers[0]);
    expect(resolved.config.headers?.Authorization).toBe('Bearer machine-secret');
    const rawFile = `${process.env.MCPHUB_SETTING_PATH}.credentials.json`;
    if (fs.existsSync(rawFile)) {
      expect(fs.readFileSync(rawFile, 'utf8')).not.toContain('machine-secret');
    }

    // Once bound, a new authorization request is unchanged and skips the step.
    const second = await request(app)
      .post('/oauth/authorize')
      .send(clientAuthPayload(aliceJwt, { state: 'second-state' }));
    expect(second.status).toBe(302);
    expect(new URL(second.headers.location).searchParams.get('code')).toBeTruthy();
  });

  it('injects the credential context into the SPA shell when the frontend build is available', async () => {
    const frontendDir = path.join(tempDir, 'frontend');
    fs.mkdirSync(frontendDir, { recursive: true });
    fs.writeFileSync(
      path.join(frontendDir, 'index.html'),
      '<!DOCTYPE html><html><head><title>MCPHub</title></head><body><div id="root"></div></body></html>',
    );
    setFrontendDistPath(frontendDir);
    try {
      const res = await request(app)
        .post('/oauth/authorize')
        .send(clientAuthPayload(aliceJwt, { state: 'shell-state' }));
      expect(res.status).toBe(200);
      expect(res.text).toContain('window.__OAUTH_CREDENTIAL_CONTEXT__');
      expect(res.text).toContain('zammad API token');
      expect(res.text).toContain('"csrfToken":"');
      const match = res.text.match(/window\.__OAUTH_CREDENTIAL_CONTEXT__ = (\{.*?\});<\/script>/);
      expect(match).toBeTruthy();
      const context = JSON.parse(match![1]);
      expect(context).toMatchObject({
        clientName: 'Hermes',
        username: 'alice',
        resource: { kind: 'server', name: 'zammad' },
      });
      expect(context.servers).toEqual([
        {
          name: 'zammad',
          partiallyConfigured: false,
          slots: [
            {
              id: 'headers.Authorization',
              label: 'zammad API token',
              target: 'headers',
              name: 'Authorization',
              prefix: 'Bearer ',
            },
          ],
        },
      ]);
      expect(res.text).not.toContain('machine-secret');
    } finally {
      setFrontendDistPath(null);
    }
  });

  it('prompts only for missing group servers the user can invoke and isolates user bindings', async () => {
    const crm = makeCredentialServer('crm');
    servers = [makeCredentialServer('zammad'), crm];
    groups = [
      {
        id: 'group-helpdesk',
        name: 'helpdesk',
        visibility: 'public',
        owner: 'admin',
        servers: ['zammad', 'crm'],
      },
    ];
    await saveCredentialBinding('zammad', 'alice', servers[0], {
      'headers.Authorization': 'alice-zammad',
    });

    const step = await startCredentialStep(aliceJwt, {
      resource: `${publicInstallBaseUrl}/mcp/helpdesk`,
    });
    expect(step.res.status).toBe(200);
    expect(step.html).toContain('<legend>crm</legend>');
    expect(step.html).not.toContain('<legend>zammad</legend>');
    expect(step.html).toContain('cred_0_0');

    // Bob sees both servers and may complete only one; the other stays unbound.
    // An explicit $smart/{group} resource resolves to the same group.
    const smartStep = await startCredentialStep(bobJwt, {
      resource: `${publicInstallBaseUrl}/mcp/$smart/helpdesk`,
      state: 'smart-group-state',
    });
    expect(smartStep.res.status).toBe(200);
    expect(smartStep.html).toContain('<legend>zammad</legend>');
    expect(smartStep.html).toContain('<legend>crm</legend>');

    const bobStep = await startCredentialStep(bobJwt, {
      resource: `${publicInstallBaseUrl}/mcp/helpdesk`,
    });
    expect(bobStep.res.status).toBe(200);
    expect(bobStep.html).toContain('<legend>zammad</legend>');
    expect(bobStep.html).toContain('<legend>crm</legend>');
    const bobSaved = await submitCredentials(bobStep, 'save', {
      cred_0_0: 'bob-zammad',
    });
    expect(bobSaved.status).toBe(303);
    expect((await getCredentialBindingStatus('zammad', 'bob', servers[0], false)).configured).toBe(
      true,
    );
    expect((await getCredentialBindingStatus('crm', 'bob', crm, false)).configured).toBe(false);
    const aliceZammad = await getCredentialBindingDao().get('zammad', 'alice');
    await expect(decryptCredentialValues(aliceZammad!)).resolves.toEqual({
      'headers.Authorization': 'alice-zammad',
    });

    // A server the user cannot see is not prompted for even when it is in the group.
    crm.visibility = 'private';
    crm.sharedWithUsers = [];
    const restricted = await request(app)
      .post('/oauth/authorize')
      .send(
        clientAuthPayload(bobJwt, {
          resource: `${publicInstallBaseUrl}/mcp/helpdesk`,
          state: 'restricted-state',
        }),
      );
    // Bob already has zammad; crm is hidden from him, so nothing is missing anymore.
    expect(restricted.status).toBe(302);
    expect(new URL(restricted.headers.location).searchParams.get('code')).toBeTruthy();
  });

  it('handles SSE and user-scoped smart resources and evaluates smart groups as mcp_smart', async () => {
    servers = [makeCredentialServer('zammad'), makeCredentialServer('crm')];
    groups = [
      {
        id: 'group-helpdesk',
        name: 'helpdesk',
        visibility: 'public',
        owner: 'admin',
        servers: ['zammad', 'crm'],
      },
    ];
    const originalCanAsync = authorizationService.canAsync.bind(authorizationService);
    const seenRouteKinds: Array<string | undefined> = [];
    jest
      .spyOn(authorizationService, 'canAsync')
      .mockImplementation(async (action, server, principal, context) => {
        seenRouteKinds.push(context?.routeKind);
        return originalCanAsync(action, server, principal, context);
      });

    for (const resource of [
      `${publicInstallBaseUrl}/sse/helpdesk`,
      `${publicInstallBaseUrl}/sse/$smart/helpdesk`,
      `${publicInstallBaseUrl}/alice/sse/$smart/helpdesk`,
      `${publicInstallBaseUrl}/alice/mcp/$smart/helpdesk`,
    ]) {
      seenRouteKinds.length = 0;
      const step = await startCredentialStep(aliceJwt, { resource });
      expect(step.res.status).toBe(200);
      expect(step.html).toContain('<legend>zammad</legend>');
      expect(step.html).toContain('<legend>crm</legend>');
      const expectedRouteKind = resource.includes('/$smart/') ? 'mcp_smart' : 'mcp_group';
      expect(seenRouteKinds.length).toBeGreaterThan(0);
      expect(seenRouteKinds.every((routeKind) => routeKind === expectedRouteKind)).toBe(true);
    }

    // A resource scoped to another user does not trigger the step for alice.
    const otherUser = await request(app)
      .post('/oauth/authorize')
      .send(
        clientAuthPayload(aliceJwt, {
          resource: `${publicInstallBaseUrl}/bob/mcp/$smart/helpdesk`,
          state: 'other-user-smart',
        }),
      );
    expect(otherUser.status).toBe(302);
    expect(otherUser.text).not.toContain('zammad API token');
  });

  it('resolves group UUID resources and enforces the group name route setting', async () => {
    const groupId = '123e4567-e89b-42d3-a456-426614174000';
    servers = [makeCredentialServer('zammad'), makeCredentialServer('crm')];
    groups = [
      {
        id: groupId,
        name: 'helpdesk',
        visibility: 'public',
        owner: 'admin',
        servers: ['zammad', 'crm'],
      },
    ];

    // Group UUIDs resolve to the group on all explicit transports, including
    // user-scoped and $smart routes.
    for (const resource of [
      `${publicInstallBaseUrl}/mcp/${groupId}`,
      `${publicInstallBaseUrl}/sse/${groupId}`,
      `${publicInstallBaseUrl}/mcp/$smart/${groupId}`,
      `${publicInstallBaseUrl}/alice/sse/$smart/${groupId}`,
    ]) {
      const step = await startCredentialStep(aliceJwt, { resource });
      expect(step.res.status).toBe(200);
      expect(step.html).toContain('<legend>zammad</legend>');
      expect(step.html).toContain('<legend>crm</legend>');
    }

    // With group name routes disabled, name resources skip the credential step
    // while the UUID route still resolves the same group.
    routingConfig = { enableGroupNameRoute: false };
    for (const resource of [
      `${publicInstallBaseUrl}/mcp/helpdesk`,
      `${publicInstallBaseUrl}/sse/helpdesk`,
      `${publicInstallBaseUrl}/mcp/$smart/helpdesk`,
    ]) {
      const skipped = await request(app)
        .post('/oauth/authorize')
        .send(clientAuthPayload(aliceJwt, { resource }));
      expect(skipped.status).toBe(302);
      expect(new URL(skipped.headers.location).searchParams.get('code')).toBeTruthy();
      expect(skipped.text).not.toContain('zammad API token');
    }

    const uuidStep = await startCredentialStep(aliceJwt, {
      resource: `${publicInstallBaseUrl}/mcp/${groupId}`,
    });
    expect(uuidStep.res.status).toBe(200);
    expect(uuidStep.html).toContain('<legend>zammad</legend>');
  });

  it('applies the group/server name conflict policy to group routes', async () => {
    servers = [
      makeCredentialServer('helpdesk'),
      makeCredentialServer('zammad'),
      makeCredentialServer('crm'),
    ];
    groups = [
      {
        id: 'group-helpdesk',
        name: 'helpdesk',
        visibility: 'public',
        owner: 'admin',
        servers: ['zammad', 'crm'],
      },
    ];

    // Default 'deny': the conflicting group name route is not enabled, so the
    // credential step is skipped.
    const denied = await request(app)
      .post('/oauth/authorize')
      .send(
        clientAuthPayload(aliceJwt, {
          resource: `${publicInstallBaseUrl}/mcp/helpdesk`,
        }),
      );
    expect(denied.status).toBe(302);
    expect(new URL(denied.headers.location).searchParams.get('code')).toBeTruthy();
    expect(denied.text).not.toContain('zammad API token');

    // 'prefer-group': the group name route resolves the group, not the server.
    routingConfig = { groupServerNameConflict: 'prefer-group' };
    const step = await startCredentialStep(aliceJwt, {
      resource: `${publicInstallBaseUrl}/mcp/helpdesk`,
    });
    expect(step.res.status).toBe(200);
    expect(step.html).toContain('<legend>zammad</legend>');
    expect(step.html).toContain('<legend>crm</legend>');
    expect(step.html).not.toContain('<legend>helpdesk</legend>');
  });

  it('does not prompt for aggregate /mcp resources and re-prompts under remembered consent', async () => {
    const aggregate = await request(app)
      .post('/oauth/authorize')
      .send(clientAuthPayload(aliceJwt, { resource: `${publicInstallBaseUrl}/mcp` }));
    expect(aggregate.status).toBe(302);
    expect(new URL(aggregate.headers.location).searchParams.get('code')).toBeTruthy();
    expect(approvals).toHaveLength(1);

    // Create a remembered approval for the single-server resource by completing a bound flow.
    await saveCredentialBinding('zammad', 'alice', servers[0], {
      'headers.Authorization': 'alice-token',
    });
    const bound = await request(app)
      .post('/oauth/authorize')
      .send(clientAuthPayload(aliceJwt, { state: 'bound-state' }));
    expect(bound.status).toBe(302);
    expect(new URL(bound.headers.location).searchParams.get('code')).toBeTruthy();
    expect(approvals).toHaveLength(2);

    // Remembered consent skips the consent screen but must still show the credential step.
    await deleteCredentialBindings({ serverName: 'zammad', username: 'alice' });
    const { allow: _allow, ...query } = clientAuthPayload(aliceJwt, {
      state: 'remembered-state',
    });
    const remembered = await request(app).get('/oauth/authorize').query(query);
    expect(remembered.status).toBe(200);
    expect(remembered.text).toContain('zammad API token');
  });

  it('supports skip and cancel without saving, and blocks replay', async () => {
    const step = await startCredentialStep();
    const skipped = await submitCredentials(step, 'skip');
    expect(skipped.status).toBe(303);
    expect(new URL(skipped.headers.location).searchParams.get('code')).toBeTruthy();
    expect(
      (await getCredentialBindingStatus('zammad', 'alice', servers[0], false)).configured,
    ).toBe(false);
    expect(approvals).toHaveLength(1);

    const replay = await submitCredentials(step, 'save', { cred_0_0: 'replayed-secret' });
    expect(replay.status).toBe(400);
    expect(
      (await getCredentialBindingStatus('zammad', 'alice', servers[0], false)).configured,
    ).toBe(false);

    approvals = [];
    await deleteCredentialBindings({ serverName: 'zammad', username: 'alice' });
    const cancelStep = await startCredentialStep(aliceJwt, { state: 'cancel-state' });
    const cancelled = await submitCredentials(cancelStep, 'cancel');
    expect(cancelled.status).toBe(303);
    const cancelledUrl = new URL(cancelled.headers.location);
    expect(cancelledUrl.searchParams.get('error')).toBe('access_denied');
    expect(cancelledUrl.searchParams.get('code')).toBeNull();
    expect(cancelledUrl.searchParams.get('state')).toBe('cancel-state');
    expect(approvals).toHaveLength(0);
    expect(
      (await getCredentialBindingStatus('zammad', 'alice', servers[0], false)).configured,
    ).toBe(false);
  });

  it('rejects invalid input without consuming the continuation and re-renders the form', async () => {
    servers = [
      makeCredentialServer('zammad', {
        credentialTemplate: [
          { target: 'headers', name: 'X-Api-Key', label: 'API key' },
          { target: 'headers', name: 'X-Tenant', label: 'Tenant' },
        ],
      }),
    ];
    const step = await startCredentialStep();
    const partial = await submitCredentials(step, 'save', { cred_0_0: 'only-one' });
    expect(partial.status).toBe(400);
    expect(partial.text).toContain('Enter a value for every field for zammad');
    expect(partial.text).not.toContain('only-one');
    expect(partial.headers['content-type']).toContain('text/html');
    expect(
      (await getCredentialBindingStatus('zammad', 'alice', servers[0], false)).configured,
    ).toBe(false);

    const wrongCsrf = await submitCredentials(
      step,
      'save',
      { cred_0_0: 'bob-secret' },
      { csrf: 'wrong' },
    );
    expect(wrongCsrf.status).toBe(400);

    // A cross-site Origin or Fetch-Metadata signal is rejected before saving.
    const badOrigin = await submitCredentials(
      step,
      'save',
      { cred_0_0: 'key', cred_0_1: 'tenant' },
      { csrf: step.csrf },
    ).set('Origin', 'https://evil.example');
    expect(badOrigin.status).toBe(403);
    const badFetchSite = await submitCredentials(step, 'save', {
      cred_0_0: 'key',
      cred_0_1: 'tenant',
    }).set('Sec-Fetch-Site', 'cross-site');
    expect(badFetchSite.status).toBe(403);

    const saved = await submitCredentials(step, 'save', {
      cred_0_0: 'key',
      cred_0_1: 'tenant',
    }).set('Origin', 'https://hub.example');
    expect(saved.status).toBe(303);
    const binding = await getCredentialBindingDao().get('zammad', 'alice');
    await expect(decryptCredentialValues(binding!)).resolves.toEqual({
      'headers.X-Api-Key': 'key',
      'headers.X-Tenant': 'tenant',
    });
  });

  it('rejects wrong browser cookie, changed session, changed template, changed redirect, and expiry', async () => {
    const wrongCookieStep = await startCredentialStep();
    const wrongCookie = await request(app)
      .post('/oauth/credentials')
      .set('Cookie', `${COOKIE_PREFIX}${'0'.repeat(16)}=wrong`)
      .type('form')
      .send({
        continuation: wrongCookieStep.continuation,
        csrf: wrongCookieStep.csrf,
        action: 'save',
        cred_0_0: 'secret',
      });
    expect(wrongCookie.status).toBe(400);

    const sessionStep = await startCredentialStep(aliceJwt, { state: 'session-change' });
    users[0].password = 'alice-password-reset';
    const sessionChanged = await submitCredentials(sessionStep, 'save', {
      cred_0_0: 'secret',
    });
    expect(sessionChanged.status).toBe(401);
    users[0].password = 'alice-hash-v1';

    const templateStep = await startCredentialStep(aliceJwt, { state: 'template-change' });
    servers[0].credentialTemplate = [
      { target: 'headers', name: 'Authorization', label: 'Renamed token', prefix: 'Bearer ' },
    ];
    const templateChanged = await submitCredentials(templateStep, 'save', {
      cred_0_0: 'secret',
    });
    expect(templateChanged.status).toBe(409);
    servers[0].credentialTemplate = [
      { target: 'headers', name: 'Authorization', label: 'zammad API token', prefix: 'Bearer ' },
    ];

    const redirectStep = await startCredentialStep(aliceJwt, { state: 'redirect-change' });
    clients[0].redirectUris = ['https://other.example/callback'];
    const redirectChanged = await submitCredentials(redirectStep, 'save', {
      cred_0_0: 'secret',
    });
    expect(redirectChanged.status).toBe(400);
    expect(redirectChanged.headers.location).toBeUndefined();
    clients[0].redirectUris = ['https://hermes.example/callback'];

    const expiryStep = await startCredentialStep(aliceJwt, { state: 'expiry' });
    const realNow = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(realNow + 11 * 60 * 1000);
    const expired = await submitCredentials(expiryStep, 'save', { cred_0_0: 'secret' });
    nowSpy.mockRestore();
    expect(expired.status).toBe(400);

    expect(
      (await getCredentialBindingStatus('zammad', 'alice', servers[0], false)).configured,
    ).toBe(false);
    expect(approvals).toHaveLength(0);
  });

  it('consumes a continuation only once under concurrent submissions', async () => {
    const step = await startCredentialStep();
    const [first, second] = await Promise.all([
      submitCredentials(step, 'save', { cred_0_0: 'once' }),
      submitCredentials(step, 'save', { cred_0_0: 'once' }),
    ]);
    expect([first.status, second.status].sort()).toEqual([303, 400]);
    const binding = await getCredentialBindingDao().get('zammad', 'alice');
    await expect(decryptCredentialValues(binding!)).resolves.toEqual({
      'headers.Authorization': 'once',
    });
  });
});
