// Authorization server side of Client ID Metadata Documents (CIMD): a client
// identified only by its https metadata URL completes the interactive
// authorization_code flow with PKCE, and its refresh token works. CIMD clients
// are never persisted, so every lookup after consent must resolve them through
// their metadata document as well.
import { rateLimit } from 'express-rate-limit';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { IUser, IOAuthToken, OAuthClientApproval } from '../../src/types/index.js';

let users: IUser[];
let approvals: OAuthClientApproval[];
let tokens: IOAuthToken[];
let cimdSetting: boolean | undefined;

const CLIENT_ID = 'https://client.example.com/oauth/metadata';
const REDIRECT = 'https://client.example.com/callback';
const systemConfig = () => ({
  oauthServer: {
    enabled: true,
    allowedScopes: ['read', 'write'],
    ...(cimdSetting === undefined ? {} : { clientIdMetadata: { enabled: cimdSetting } }),
  },
});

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
  // CIMD clients are never stored: the registered-client lookup always misses.
  getOAuthClientDao: () => ({ findByClientId: async () => null }),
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
  getSystemConfigDao: () => ({ get: async () => systemConfig() }),
}));
jest.mock('../../src/dao/DaoFactory.js', () => ({
  getSystemConfigDao: () => ({ get: async () => systemConfig() }),
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: async () => ({ enabled: false }),
}));
jest.mock('../../src/services/betterAuthSession.js', () => ({
  resolveBetterAuthUser: async () => null,
}));
jest.mock('../../src/services/services.js', () => ({
  getDataService: () => ({ getPermissions: () => [] }),
}));

import { JWT_SECRET } from '../../src/config/jwt.js';
import {
  getAuthorize,
  getMetadata,
  postAuthorize,
  postToken,
} from '../../src/controllers/oauthServerController.js';
import { initOAuthServer, generateCodeChallenge } from '../../src/services/oauthServerService.js';
import {
  clearCimdCacheForTesting,
  setCimdDnsLookupForTesting,
  setCimdFetchImplForTesting,
} from '../../src/services/cimdClientService.js';
import { getUserSessionVersion } from '../../src/utils/userSession.js';

describe('authorization_code flow for a CIMD client', () => {
  let app: express.Application;
  let userJwt: string;
  const verifier = 'v'.repeat(64);
  const authorization = () => ({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    response_type: 'code',
    scope: 'read',
    state: 'client-state',
    code_challenge: generateCodeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: 'https://hub.example/mcp',
    token: userJwt,
  });

  beforeEach(async () => {
    delete process.env.OAUTH_CLIENT_ID_METADATA_ENABLED;
    cimdSetting = true;
    users = [{ username: 'alice', password: await bcrypt.hash('password', 4) }];
    approvals = [];
    tokens = [];
    userJwt = jwt.sign(
      { user: { username: 'alice', sessionVersion: getUserSessionVersion(users[0]) } },
      JWT_SECRET,
    );
    clearCimdCacheForTesting();
    setCimdDnsLookupForTesting(async () => ['93.184.216.34']);
    setCimdFetchImplForTesting(
      (async () =>
        new Response(
          JSON.stringify({
            client_id: CLIENT_ID,
            client_name: 'Metadata Client',
            redirect_uris: [REDIRECT],
            grant_types: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_method: 'none',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch,
    );
    await initOAuthServer();
    app = express();
    app.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
    app.use(express.urlencoded({ extended: false }));
    app.use(express.json());
    app.get('/.well-known/oauth-authorization-server', getMetadata);
    app.get('/oauth/authorize', getAuthorize);
    app.post('/oauth/authorize', postAuthorize);
    app.post('/oauth/token', postToken);
  });

  afterAll(() => {
    delete process.env.OAUTH_CLIENT_ID_METADATA_ENABLED;
    setCimdDnsLookupForTesting(undefined);
  });

  const authorizeAndExchange = async () => {
    expect((await request(app).get('/oauth/authorize').query(authorization())).status).toBe(200);
    const consent = await request(app)
      .post('/oauth/authorize')
      .send({ ...authorization(), allow: 'true' });
    expect(consent.status).toBe(302);
    const code = new URL(consent.headers.location).searchParams.get('code');
    expect(code).toBeTruthy();
    return request(app).post('/oauth/token').type('form').send({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      code,
      code_verifier: verifier,
    });
  };

  it('redeems the code and refreshes the token', async () => {
    const token = await authorizeAndExchange();
    expect(token.status).toBe(200);
    expect(token.body.access_token).toBeTruthy();
    expect(token.body.refresh_token).toBeTruthy();

    const refreshed = await request(app).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: token.body.refresh_token,
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.access_token).toBeTruthy();
    expect(refreshed.body.access_token).not.toBe(token.body.access_token);
  });

  it('advertises CIMD support only while it is enabled', async () => {
    const enabled = await request(app).get('/.well-known/oauth-authorization-server');
    expect(enabled.body.client_id_metadata_document_supported).toBe(true);
    cimdSetting = false;
    const disabled = await request(app).get('/.well-known/oauth-authorization-server');
    expect(disabled.body.client_id_metadata_document_supported).toBeUndefined();
  });

  it('can be enabled through OAUTH_CLIENT_ID_METADATA_ENABLED', async () => {
    cimdSetting = undefined;
    process.env.OAUTH_CLIENT_ID_METADATA_ENABLED = 'true';
    const metadata = await request(app).get('/.well-known/oauth-authorization-server');
    expect(metadata.body.client_id_metadata_document_supported).toBe(true);
    expect((await authorizeAndExchange()).status).toBe(200);
  });

  it('lets the environment switch CIMD off even when the settings enable it', async () => {
    process.env.OAUTH_CLIENT_ID_METADATA_ENABLED = 'false';
    const metadata = await request(app).get('/.well-known/oauth-authorization-server');
    expect(metadata.body.client_id_metadata_document_supported).toBeUndefined();
    const authorize = await request(app).get('/oauth/authorize').query(authorization());
    expect(authorize.status).toBeGreaterThanOrEqual(400);
  });
});
