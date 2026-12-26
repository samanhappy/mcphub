import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rateLimit } from 'express-rate-limit';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { clearSettingsCache } from '../../src/config/index.js';
import { OAuthTokenDaoImpl } from '../../src/dao/OAuthTokenDao.js';
import type { IOAuthClient, IUser, OAuthClientApproval } from '../../src/types/index.js';

let users: IUser[];
let approvals: OAuthClientApproval[];
let tokenDao: OAuthTokenDaoImpl;

const client: IOAuthClient = {
  clientId: 'replay-test-client',
  clientSecret: 'replay-test-secret',
  name: 'Replay Test Client',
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
    findByOwner: async () => [],
  }),
  getOAuthTokenDao: () => tokenDao,
  getSystemConfigDao: () => ({
    get: async () => ({
      oauthServer: {
        enabled: true,
        allowedScopes: ['read', 'write'],
        alwaysShowApprovalScreen: false,
      },
    }),
  }),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getSystemConfigDao: () => ({
    get: async () => ({
      oauthServer: {
        enabled: true,
        allowedScopes: ['read', 'write'],
        alwaysShowApprovalScreen: false,
      },
    }),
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
import {
  cleanupExpired,
  clearCompromisedFamiliesForTests,
  DEFAULT_REFRESH_TOKEN_REUSE_GRACE_MS,
  getToken,
  setRefreshTokenReuseGraceMsForTests,
} from '../../src/models/OAuth.js';
import { getUserSessionVersion } from '../../src/utils/userSession.js';

describe('OAuth replay and refresh-token reuse revocation (RFC 6749 §4.1.2, RFC 9700 §4.14)', () => {
  let tmpDir: string;
  let settingsPath: string;
  let app: express.Application;
  let userJwt: string;
  const originalPath = process.env.MCPHUB_SETTING_PATH;
  const verifier = 'v'.repeat(64);
  const basicAuth = `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}`;

  const authParams = () => ({
    client_id: client.clientId,
    redirect_uri: client.redirectUris[0],
    response_type: 'code',
    scope: 'read write',
    state: 'state-1',
    code_challenge: generateCodeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: 'https://hub.example/mcp',
    token: userJwt,
  });

  const issueCode = async (): Promise<string> => {
    const getRes = await request(app).get('/oauth/authorize').query(authParams());
    if (getRes.status === 302) {
      return new URL(getRes.headers.location).searchParams.get('code')!;
    }
    expect(getRes.status).toBe(200);
    const postRes = await request(app)
      .post('/oauth/authorize')
      .send({ ...authParams(), allow: 'true' });
    expect(postRes.status).toBe(302);
    return new URL(postRes.headers.location).searchParams.get('code')!;
  };

  const exchangeCode = (code: string) =>
    request(app).post('/oauth/token').type('form').set('Authorization', basicAuth).send({
      grant_type: 'authorization_code',
      client_id: client.clientId,
      redirect_uri: client.redirectUris[0],
      code,
      code_verifier: verifier,
    });

  const refreshGrant = (refreshToken: string) =>
    request(app).post('/oauth/token').type('form').set('Authorization', basicAuth).send({
      grant_type: 'refresh_token',
      client_id: client.clientId,
      refresh_token: refreshToken,
    });

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-oauth-replay-'));
    settingsPath = path.join(tmpDir, 'mcp_settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ mcpServers: {} }, null, 2));
    process.env.MCPHUB_SETTING_PATH = settingsPath;
    clearSettingsCache();
    clearCompromisedFamiliesForTests();
    setRefreshTokenReuseGraceMsForTests(DEFAULT_REFRESH_TOKEN_REUSE_GRACE_MS);

    tokenDao = new OAuthTokenDaoImpl();
    users = [{ username: 'alice', password: await bcrypt.hash('password', 4) }];
    approvals = [];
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

  afterEach(() => {
    setRefreshTokenReuseGraceMsForTests(DEFAULT_REFRESH_TOKEN_REUSE_GRACE_MS);
    clearCompromisedFamiliesForTests();
    clearSettingsCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (originalPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
    else process.env.MCPHUB_SETTING_PATH = originalPath;
  });

  it('revokes only the affected grant family when an authorization code is replayed (RFC 6749 §4.1.2)', async () => {
    // Grant 1 and Grant 2 share the same user, client, and remembered approval,
    // but must receive independent grant family IDs.
    const code1 = await issueCode();
    const token1Res = await exchangeCode(code1);
    expect(token1Res.status).toBe(200);

    const code2 = await issueCode();
    const token2Res = await exchangeCode(code2);
    expect(token2Res.status).toBe(200);

    expect(await getToken(token1Res.body.access_token)).toBeDefined();
    expect(await getToken(token2Res.body.access_token)).toBeDefined();

    // Replay code1 -> rejected AND revokes Grant 1's tokens persistently
    const replayRes = await exchangeCode(code1);
    expect(replayRes.status).toBe(400);
    expect(replayRes.body.error).toBe('invalid_grant');

    expect(await getToken(token1Res.body.access_token)).toBeUndefined();
    const refresh1AfterReplay = await refreshGrant(token1Res.body.refresh_token);
    expect(refresh1AfterReplay.status).toBe(400);

    // Grant 2 (unrelated family on the same approval/user/client) still works
    expect(await getToken(token2Res.body.access_token)).toBeDefined();
    const refresh2Res = await refreshGrant(token2Res.body.refresh_token);
    expect(refresh2Res.status).toBe(200);
  });

  it('allows concurrent refreshes within the 30s grace window with at most one successor and no family revocation', async () => {
    const code = await issueCode();
    const initial = await exchangeCode(code);
    expect(initial.status).toBe(200);

    const [resA, resB] = await Promise.all([
      refreshGrant(initial.body.refresh_token),
      refreshGrant(initial.body.refresh_token),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([200, 400]);

    const winner = resA.status === 200 ? resA : resB;
    const loser = resA.status === 200 ? resB : resA;
    expect(loser.body.error).toBe('invalid_grant');

    // Winning successor token remains active and can rotate again
    expect(await getToken(winner.body.access_token)).toBeDefined();
    const next = await refreshGrant(winner.body.refresh_token);
    expect(next.status).toBe(200);
    expect(await getToken(next.body.access_token)).toBeDefined();
  });

  it('revokes only the affected grant family when a rotated refresh token is replayed outside the grace window (RFC 9700 §4.14)', async () => {
    const code1 = await issueCode();
    const grant1 = await exchangeCode(code1);
    expect(grant1.status).toBe(200);

    const code2 = await issueCode();
    const grant2 = await exchangeCode(code2);
    expect(grant2.status).toBe(200);

    // Rotate grant1 once -> mints successor access_2 + refresh_2
    const rotated = await refreshGrant(grant1.body.refresh_token);
    expect(rotated.status).toBe(200);
    expect(await getToken(rotated.body.access_token)).toBeDefined();

    // Rotated row clears refreshToken / refreshTokenHash so older readers cannot redeem it
    const rotatedRecord = await tokenDao.findByRefreshToken(grant1.body.refresh_token);
    expect(rotatedRecord?.rotatedAt).toBeInstanceOf(Date);
    expect(rotatedRecord?.refreshToken).toBeUndefined();
    expect(rotatedRecord?.refreshTokenHash).toBeUndefined();
    expect(rotatedRecord?.rotatedRefreshTokenHash).toMatch(/^[0-9a-f]{64}$/);

    // Replay within the 30s grace window fails cleanly without revoking grant1
    const withinGraceReplay = await refreshGrant(grant1.body.refresh_token);
    expect(withinGraceReplay.status).toBe(400);
    expect(withinGraceReplay.body.error).toBe('invalid_grant');
    expect(await getToken(rotated.body.access_token)).toBeDefined();

    // Simulate time passing outside the grace window (strict / past 30s)
    setRefreshTokenReuseGraceMsForTests(0);
    const outsideGraceReplay = await refreshGrant(grant1.body.refresh_token);
    expect(outsideGraceReplay.status).toBe(400);
    expect(outsideGraceReplay.body.error).toBe('invalid_grant');

    // Entire grant1 family (both original and rotated successor tokens) is revoked
    expect(await getToken(grant1.body.access_token)).toBeUndefined();
    expect(await getToken(rotated.body.access_token)).toBeUndefined();
    const rotatedRefreshAfterRevoke = await refreshGrant(rotated.body.refresh_token);
    expect(rotatedRefreshAfterRevoke.status).toBe(400);

    // Unrelated grant2 family continues working normally
    expect(await getToken(grant2.body.access_token)).toBeDefined();
    const grant2Refresh = await refreshGrant(grant2.body.refresh_token);
    expect(grant2Refresh.status).toBe(200);
  });

  it('cleans up expired rotated refresh tokens during bounded cleanup', async () => {
    await tokenDao.create({
      accessToken: 'expired-access',
      accessTokenExpiresAt: new Date(Date.now() - 60_000),
      refreshToken: 'expired-rotated-refresh',
      refreshTokenExpiresAt: new Date(Date.now() - 10_000),
      clientId: client.clientId,
      username: 'alice',
      familyId: 'fam-expired',
      rotatedAt: new Date(Date.now() - 30_000),
    });

    expect(await tokenDao.count()).toBe(1);
    await cleanupExpired();
    expect(await tokenDao.count()).toBe(0);
  });
});
