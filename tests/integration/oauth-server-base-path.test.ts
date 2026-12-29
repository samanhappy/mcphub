jest.mock('openid-client', () => ({}));

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import {
  IOAuthClient,
  IOAuthToken,
  IUser,
  OAuthClientApproval,
  SystemConfig,
} from '../../src/types/index.js';

let users: IUser[];
let approvals: OAuthClientApproval[];
let tokens: IOAuthToken[];
let clients: IOAuthClient[];
let systemConfig: SystemConfig;

jest.mock('../../src/dao/index.js', () => ({
  getOAuthApprovalDao: () => ({
    findById: async (id: string) => approvals.find((row) => row.id === id) ?? null,
    findByUsername: async (username: string) =>
      approvals.filter((row) => row.username === username),
    save: async (row: OAuthClientApproval) => {
      approvals.push(row);
    },
    deleteByUserAndClient: async () => undefined,
    deleteByUsername: async () => undefined,
  }),
  getUserDao: () => ({
    findByUsername: async (username: string) => users.find((user) => user.username === username),
  }),
  getBearerKeyDao: () => ({ findEnabled: async () => [], deleteByOwner: async () => 0 }),
  getOAuthClientDao: () => ({
    findByClientId: async (id: string) => clients.find((c) => c.clientId === id) ?? null,
    findAll: async () => clients,
    create: async (client: IOAuthClient) => {
      clients.push(client);
      return client;
    },
    update: async (clientId: string, updates: Partial<IOAuthClient>) => {
      const idx = clients.findIndex((c) => c.clientId === clientId);
      if (idx === -1) return null;
      clients[idx] = { ...clients[idx], ...updates };
      return clients[idx];
    },
    delete: async (clientId: string) => {
      const before = clients.length;
      clients = clients.filter((c) => c.clientId !== clientId);
      return clients.length < before;
    },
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
    get: async () => systemConfig,
  }),
  getGroupDao: () => ({
    findByName: async () => null,
  }),
  getServerDao: () => ({
    findById: async () => null,
  }),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getSystemConfigDao: () => ({
    get: async () => systemConfig,
  }),
  getOAuthClientDao: () => ({
    findByClientId: async (id: string) => clients.find((c) => c.clientId === id) ?? null,
    findAll: async () => clients,
    create: async (client: IOAuthClient) => {
      clients.push(client);
      return client;
    },
    update: async (clientId: string, updates: Partial<IOAuthClient>) => {
      const idx = clients.findIndex((c) => c.clientId === clientId);
      if (idx === -1) return null;
      clients[idx] = { ...clients[idx], ...updates };
      return clients[idx];
    },
    delete: async (clientId: string) => {
      const before = clients.length;
      clients = clients.filter((c) => c.clientId !== clientId);
      return clients.length < before;
    },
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
  getUserDao: () => ({
    findByUsername: async (username: string) => users.find((user) => user.username === username),
  }),
  getBearerKeyDao: () => ({ findEnabled: async () => [], deleteByOwner: async () => 0 }),
  getGroupDao: () => ({ findByName: async () => null }),
  getServerDao: () => ({ findById: async () => null }),
}));

jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: async () => ({ enabled: false }),
}));
jest.mock('../../src/services/betterAuthSession.js', () => ({
  resolveBetterAuthUser: async () => null,
}));
jest.mock('../../src/services/forwardAuthService.js', () => ({
  authenticateForwardAuthToken: async () => ({ status: 'unhandled' }),
}));
jest.mock('../../src/services/services.js', () => ({
  getDataService: () => ({ getPermissions: () => [] }),
}));
jest.mock('../../src/utils/frontendShell.js', () => ({
  injectOAuthConsentShell: () => null,
}));

import config from '../../src/config/index.js';
import { JWT_SECRET } from '../../src/config/jwt.js';
import { initRoutes } from '../../src/routes/index.js';
import { initOAuthServer, generateCodeChallenge } from '../../src/services/oauthServerService.js';
import { getUserSessionVersion } from '../../src/utils/userSession.js';

describe('OAuth Server routes and path-aware discovery under BASE_PATH', () => {
  const originalBasePath = config.basePath;
  const originalInstallBaseUrl = process.env.INSTALL_BASE_URL;
  let userJwt: string;

  const createApp = async (basePath: string) => {
    config.basePath = basePath;
    const app = express();
    app.use(express.json());
    await initRoutes(app);
    return app;
  };

  beforeEach(async () => {
    users = [{ username: 'alice', password: await bcrypt.hash('password', 4) }];
    approvals = [];
    tokens = [];
    clients = [];
    systemConfig = {
      oauthServer: {
        enabled: true,
        allowedScopes: ['read', 'write'],
        dynamicRegistration: {
          enabled: true,
          requiresAuthentication: false,
          allowedGrantTypes: ['authorization_code', 'refresh_token'],
        },
      },
    };
    userJwt = jwt.sign(
      { user: { username: 'alice', sessionVersion: getUserSessionVersion(users[0]) } },
      JWT_SECRET,
    );
    await initOAuthServer();
  });

  afterEach(() => {
    config.basePath = originalBasePath;
    if (originalInstallBaseUrl === undefined) delete process.env.INSTALL_BASE_URL;
    else process.env.INSTALL_BASE_URL = originalInstallBaseUrl;
  });

  it('serves subpath routes, RFC 8414/9728 discovery, and completes the full OAuth flow under BASE_PATH=/mcphub', async () => {
    process.env.INSTALL_BASE_URL = 'https://example.com/mcphub';
    const app = await createApp('/mcphub');

    // 1. RFC 8414 Authorization Server Metadata (path-inserted, base-path, and root alias)
    for (const url of [
      '/.well-known/oauth-authorization-server/mcphub',
      '/mcphub/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server',
    ]) {
      const res = await request(app).get(url).expect(200);
      expect(res.body).toMatchObject({
        issuer: 'https://example.com/mcphub',
        authorization_endpoint: 'https://example.com/mcphub/oauth/authorize',
        token_endpoint: 'https://example.com/mcphub/oauth/token',
        userinfo_endpoint: 'https://example.com/mcphub/oauth/userinfo',
        registration_endpoint: 'https://example.com/mcphub/oauth/register',
      });
    }
    await request(app).get('/.well-known/oauth-authorization-server/other').expect(404);

    // 2. RFC 9728 Protected Resource Metadata (path-inserted and base-path)
    for (const url of [
      '/.well-known/oauth-protected-resource/mcphub/mcp',
      '/mcphub/.well-known/oauth-protected-resource/mcp',
      '/mcphub/.well-known/oauth-protected-resource/mcphub/mcp',
    ]) {
      const res = await request(app).get(url).expect(200);
      expect(res.body).toMatchObject({
        resource: 'https://example.com/mcphub/mcp',
        authorization_servers: ['https://example.com/mcphub'],
      });
    }
    await request(app).get('/.well-known/oauth-protected-resource/mcp').expect(404);

    // 3. Dynamic Client Registration under /mcphub/oauth/register
    const registerRes = await request(app)
      .post('/mcphub/oauth/register')
      .send({
        client_name: 'Subpath Test Client',
        redirect_uris: ['https://client.example/callback'],
        token_endpoint_auth_method: 'none',
      })
      .expect(201);

    const { client_id: clientId, registration_access_token: regToken } = registerRes.body;
    expect(registerRes.body.registration_client_uri).toBe(
      `https://example.com/mcphub/oauth/register/${clientId}`,
    );

    await request(app)
      .get(`/mcphub/oauth/register/${clientId}`)
      .set('Authorization', `Bearer ${regToken}`)
      .expect(200);

    // 4. Unauthenticated GET /mcphub/oauth/authorize redirects to /mcphub/login
    const verifier = 'v'.repeat(64);
    const challenge = generateCodeChallenge(verifier);
    const authorizeQuery = {
      client_id: clientId,
      redirect_uri: 'https://client.example/callback',
      response_type: 'code',
      scope: 'read write',
      state: 'subpath-state',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: 'https://example.com/mcphub/mcp',
    };

    const unauthRes = await request(app)
      .get('/mcphub/oauth/authorize')
      .query(authorizeQuery)
      .expect(302);
    expect(unauthRes.headers.location).toMatch(
      /^\/mcphub\/login\?returnUrl=%2Fmcphub%2Foauth%2Fauthorize/,
    );

    // 5. Authenticated GET /mcphub/oauth/authorize renders form posting to /mcphub/oauth/authorize
    const consentRes = await request(app)
      .get('/mcphub/oauth/authorize')
      .query({ ...authorizeQuery, token: userJwt })
      .expect(200);
    expect(consentRes.text).toContain('action="/mcphub/oauth/authorize"');

    // 6. POST /mcphub/oauth/authorize issues authorization code + RFC 9207 iss
    const approveRes = await request(app)
      .post('/mcphub/oauth/authorize')
      .type('form')
      .send({ ...authorizeQuery, token: userJwt, allow: 'true' })
      .expect(302);

    const callbackUrl = new URL(approveRes.headers.location);
    expect(callbackUrl.searchParams.get('state')).toBe('subpath-state');
    expect(callbackUrl.searchParams.get('iss')).toBe('https://example.com/mcphub');
    const code = callbackUrl.searchParams.get('code');
    expect(code).toBeTruthy();

    // 7. POST /mcphub/oauth/token exchanges code for access & refresh tokens
    const tokenRes = await request(app)
      .post('/mcphub/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: code!,
        redirect_uri: 'https://client.example/callback',
        client_id: clientId,
        code_verifier: verifier,
        resource: 'https://example.com/mcphub/mcp',
      })
      .expect(200);

    expect(tokenRes.body.access_token).toBeTruthy();
    expect(tokenRes.body.refresh_token).toBeTruthy();

    // 8. GET /mcphub/oauth/userinfo validates the issued access token
    const userInfoRes = await request(app)
      .get('/mcphub/oauth/userinfo')
      .set('Authorization', `Bearer ${tokenRes.body.access_token}`)
      .expect(200);
    expect(userInfoRes.body).toMatchObject({ sub: 'alice', username: 'alice' });

    // 9. POST /mcphub/oauth/token refreshes the token under /mcphub
    const refreshRes = await request(app)
      .post('/mcphub/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        refresh_token: tokenRes.body.refresh_token,
        client_id: clientId,
        resource: 'https://example.com/mcphub/mcp',
      })
      .expect(200);
    expect(refreshRes.body.access_token).toBeTruthy();

    // 10. Peripheral OAuth routes are also mounted under /mcphub (and remain accessible at root)
    const cimdRes = await request(app).get('/mcphub/oauth/client-metadata.json').expect(200);
    expect(cimdRes.body.client_id).toBe('https://example.com/mcphub/oauth/client-metadata.json');
    expect(cimdRes.body.redirect_uris).toContain('https://example.com/mcphub/oauth/callback');
    await request(app).get('/oauth/client-metadata.json').expect(200);

    const relayRes = await request(app).get('/mcphub/oauth/relay/demo').expect(400);
    expect(relayRes.text).toContain('Invalid authorization flow');

    const callbackRes = await request(app).get('/mcphub/oauth/callback').expect(400);
    expect(callbackRes.text).toBeTruthy();
  });

  it('preserves existing root discovery and OAuth behavior when BASE_PATH is empty', async () => {
    delete process.env.INSTALL_BASE_URL;
    const app = await createApp('');

    const metadataRes = await request(app)
      .get('/.well-known/oauth-authorization-server')
      .set('Host', 'example.com')
      .expect(200);
    expect(metadataRes.body).toMatchObject({
      issuer: 'http://example.com',
      authorization_endpoint: 'http://example.com/oauth/authorize',
      token_endpoint: 'http://example.com/oauth/token',
      registration_endpoint: 'http://example.com/oauth/register',
    });

    await request(app)
      .get('/.well-known/oauth-authorization-server/mcphub')
      .set('Host', 'example.com')
      .expect(404);

    const prmRes = await request(app)
      .get('/.well-known/oauth-protected-resource/mcp')
      .set('Host', 'example.com')
      .expect(200);
    expect(prmRes.body).toMatchObject({
      resource: 'http://example.com/mcp',
      authorization_servers: ['http://example.com'],
    });
  });
});
