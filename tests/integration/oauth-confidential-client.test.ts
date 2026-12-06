// End-to-end authorization_code flow for a CONFIDENTIAL client (one registered
// with a client_secret, e.g. via dynamic registration with
// token_endpoint_auth_method=client_secret_basic).
//
// The authorization endpoint identifies the client by client_id + redirect_uri;
// it never receives the secret, so @node-oauth/oauth2-server calls
// model.getClient(clientId, null) there. The secret is presented and enforced
// at the token endpoint (GHSA-3m7m). A regression made the consent POST
// redirect with error=invalid_client for every confidential client.
import { rateLimit } from 'express-rate-limit';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { IUser, IOAuthToken, OAuthClientApproval } from '../../src/types/index.js';

let users: IUser[];
let approvals: OAuthClientApproval[];
let tokens: IOAuthToken[];
const client = {
  clientId: 'confidential-client',
  clientSecret: 'confidential-secret',
  redirectUris: ['https://client.example/callback'],
  grants: ['authorization_code', 'refresh_token'],
  metadata: { token_endpoint_auth_method: 'client_secret_basic' },
};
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
    findByClientId: async (id: string) => (id === client.clientId ? client : null),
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
    get: async () => ({ oauthServer: { enabled: true, allowedScopes: ['read', 'write'] } }),
  }),
}));
jest.mock('../../src/dao/DaoFactory.js', () => ({
  getSystemConfigDao: () => ({
    get: async () => ({ oauthServer: { enabled: true, allowedScopes: ['read', 'write'] } }),
  }),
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

import { JWT_SECRET } from '../../src/config/jwt.js';
import {
  getAuthorize,
  postAuthorize,
  postToken,
} from '../../src/controllers/oauthServerController.js';
import { initOAuthServer, generateCodeChallenge } from '../../src/services/oauthServerService.js';
import { getUserSessionVersion } from '../../src/utils/userSession.js';

describe('OAuth authorization_code flow for a confidential client', () => {
  let app: express.Application;
  let userJwt: string;
  const verifier = 'c'.repeat(64);
  const authorization = () => ({
    client_id: client.clientId,
    redirect_uri: client.redirectUris[0],
    response_type: 'code',
    scope: 'read write',
    state: 'client-state',
    code_challenge: generateCodeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: 'https://hub.example/mcp',
    token: userJwt,
  });
  const basic = (id: string, secret: string) =>
    `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;

  beforeEach(async () => {
    users = [{ username: 'alice', password: await bcrypt.hash('password', 4) }];
    approvals = [];
    tokens = [];
    userJwt = jwt.sign(
      { user: { username: 'alice', sessionVersion: getUserSessionVersion(users[0]) } },
      JWT_SECRET,
    );
    await initOAuthServer();
    app = express();
    app.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
    app.use(express.urlencoded({ extended: false }));
    app.use(express.json());
    app.get('/oauth/authorize', getAuthorize);
    app.post('/oauth/authorize', postAuthorize);
    app.post('/oauth/token', postToken);
  });

  // Consent is given without the client secret, as in a real browser flow.
  const approve = async () => {
    expect((await request(app).get('/oauth/authorize').query(authorization())).status).toBe(200);
    const consent = await request(app)
      .post('/oauth/authorize')
      .send({ ...authorization(), allow: 'true' });
    expect(consent.status).toBe(302);
    return new URL(consent.headers.location);
  };
  const exchange = (code: string | null, authHeader?: string) => {
    const req = request(app).post('/oauth/token').type('form');
    if (authHeader) req.set('Authorization', authHeader);
    return req.send({
      grant_type: 'authorization_code',
      client_id: client.clientId,
      redirect_uri: client.redirectUris[0],
      code,
      code_verifier: verifier,
    });
  };

  it('issues an authorization code on consent without requiring the client secret', async () => {
    const callback = await approve();
    expect(callback.searchParams.get('error')).toBeNull();
    expect(callback.searchParams.get('code')).toBeTruthy();
    expect(callback.searchParams.get('state')).toBe('client-state');
  });

  it('redeems the code when the client authenticates with client_secret_basic', async () => {
    const callback = await approve();
    const token = await exchange(
      callback.searchParams.get('code'),
      basic(client.clientId, client.clientSecret),
    );
    expect(token.status).toBe(200);
    expect(token.body.access_token).toBeTruthy();
    expect(token.body.refresh_token).toBeTruthy();
  });

  it('still rejects a token request that omits the secret (GHSA-3m7m)', async () => {
    const callback = await approve();
    const token = await exchange(callback.searchParams.get('code'));
    expect(token.status).toBeGreaterThanOrEqual(400);
    expect(token.body.error).toBe('invalid_client');
    expect(tokens).toHaveLength(0);
  });

  it('still rejects a token request with the wrong secret (GHSA-3m7m)', async () => {
    const callback = await approve();
    const token = await exchange(
      callback.searchParams.get('code'),
      basic(client.clientId, 'not-the-secret'),
    );
    expect(token.status).toBe(401);
    expect(token.body.error).toBe('invalid_client');
    expect(tokens).toHaveLength(0);
  });
});
