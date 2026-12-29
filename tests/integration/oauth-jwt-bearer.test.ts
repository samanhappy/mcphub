// End-to-end JWT bearer grant (RFC 7523) with identity assertion grants
// (ID-JAG, MCP enterprise-managed authorization, #1477): a trusted issuer's
// signed assertion is exchanged at /oauth/token for a short-lived access token
// bound to one MCP resource, which then authenticates MCP requests.
import type { Server as HttpServer } from 'node:http';
import { createHash } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { CryptoKey } from 'jose';
import type { ExternalIdentityBinding, IOAuthToken, IUser } from '../../src/types/index.js';

let users: IUser[];
let tokens: IOAuthToken[];
let bindings: ExternalIdentityBinding[];
let recordedUses: string[];
let jwtBearerSettings: Record<string, unknown> | undefined;
let cimdEnabled = false;

const clients = [
  {
    clientId: 'enterprise-client',
    redirectUris: ['https://client.example/callback'],
    grants: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
  },
  {
    clientId: 'interactive-client',
    redirectUris: ['https://client.example/callback'],
    grants: ['authorization_code', 'refresh_token'],
  },
];

const systemConfig = () => ({
  oauthServer: {
    enabled: true,
    allowedScopes: ['read', 'write'],
    ...(jwtBearerSettings ? { jwtBearer: jwtBearerSettings } : {}),
    ...(cimdEnabled ? { clientIdMetadata: { enabled: true } } : {}),
  },
});

jest.mock('../../src/dao/index.js', () => ({
  getOAuthApprovalDao: () => ({
    findById: async () => null,
    deleteByUsername: async () => undefined,
  }),
  getUserDao: () => ({
    findByUsername: async (username: string) => users.find((user) => user.username === username),
    findAllByEmailInsensitive: async (email: string) =>
      users.filter((user) => user.email?.toLowerCase() === email.toLowerCase()),
  }),
  getBearerKeyDao: () => ({ findEnabled: async () => [], deleteByOwner: async () => 0 }),
  getOAuthClientDao: () => ({
    findByClientId: async (id: string) => clients.find((client) => client.clientId === id) ?? null,
  }),
  getOAuthTokenDao: () => ({
    findByAccessToken: async (value: string) => tokens.find((token) => token.accessToken === value),
    findByRefreshToken: async (value: string) =>
      tokens.find((token) => token.refreshToken === value),
    create: async (token: IOAuthToken) => {
      tokens.push(token);
      return token;
    },
  }),
  getExternalIdentityDao: () => ({
    findByIssuerSubject: async (issuer: string, subjectHash: string) =>
      bindings.find((row) => row.issuer === issuer && row.subjectHash === subjectHash) ?? null,
    findByIssuerUsername: async (issuer: string, username: string) =>
      bindings.find((row) => row.issuer === issuer && row.username === username) ?? null,
    create: async (binding: ExternalIdentityBinding) => {
      if (
        bindings.some(
          (row) =>
            row.issuer === binding.issuer &&
            (row.subjectHash === binding.subjectHash || row.username === binding.username),
        )
      ) {
        return false;
      }
      bindings.push(binding);
      return true;
    },
    recordUse: async (id: string) => {
      recordedUses.push(id);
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

import { getMetadata, postToken } from '../../src/controllers/oauthServerController.js';
import { initOAuthServer } from '../../src/services/oauthServerService.js';
import { resetJwtBearerStateForTests } from '../../src/services/jwtBearerGrantService.js';
import { resetJwtBearerConfigStateForTests } from '../../src/services/jwtBearerConfig.js';
import { resolveOAuthAuthFromToken } from '../../src/utils/oauthBearer.js';
import {
  clearCimdCacheForTesting,
  setCimdDnsLookupForTesting,
  setCimdFetchImplForTesting,
} from '../../src/services/cimdClientService.js';

const HUB = 'https://hub.example';
const RESOURCE = `${HUB}/mcp`;
const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const MFA = 'http://schemas.microsoft.com/claims/multipleauthn';

let issuerServer: HttpServer;
let issuer: string;
let otherIssuer: string;
let signingKey: CryptoKey;
let attackerKey: CryptoKey;
let app: express.Express;
let jtiCounter = 0;

const listen = (server: express.Express) =>
  new Promise<HttpServer>((resolve) => {
    const listener = server.listen(0, '127.0.0.1', () => resolve(listener));
  });

const issuerEntry = (overrides: Record<string, unknown> = {}) => ({
  issuer,
  allowedClientIds: ['enterprise-client'],
  userMapping: { by: 'email', emailDomains: ['example.com'] },
  requiredAmr: ['mfa', MFA],
  ...overrides,
});

interface AssertionOptions {
  header?: Record<string, unknown>;
  claims?: Record<string, unknown>;
  key?: CryptoKey;
  expiresIn?: number;
}

const assertion = async ({
  header = {},
  claims = {},
  key,
  expiresIn = 45,
}: AssertionOptions = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer,
    sub: 'subject-alice',
    aud: [HUB],
    client_id: 'enterprise-client',
    email: 'Alice@Example.com',
    resource: RESOURCE,
    scope: 'read',
    amr: [MFA],
    iat: now,
    exp: now + expiresIn,
    jti: `jti-${++jtiCounter}`,
    ...claims,
  })
    .setProtectedHeader({ alg: 'ES256', typ: 'oauth-id-jag+jwt', kid: 'issuer-key', ...header })
    .sign(key || signingKey);
};

const exchange = (value: string, body: Record<string, string> = {}) =>
  request(app)
    .post('/oauth/token')
    .type('form')
    .send({
      grant_type: JWT_BEARER,
      client_id: 'enterprise-client',
      assertion: value,
      scope: 'read',
      resource: RESOURCE,
      ...body,
    });

const ssoUser = (username: string, email: string, extra: Partial<IUser> = {}): IUser => ({
  username,
  password: `hash-${username}`,
  email,
  ssoUserId: `better-auth-${username}`,
  ...extra,
});

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  signingKey = pair.privateKey;
  attackerKey = (await generateKeyPair('ES256')).privateKey;
  const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'issuer-key', alg: 'ES256' };

  const issuerApp = express();
  issuerApp.get('/issuers/:id/.well-known/openid-configuration', (req, res) => {
    const self = `${issuer.slice(0, issuer.indexOf('/issuers/'))}/issuers/${req.params.id}`;
    res.json({ issuer: self, jwks_uri: `${self}/jwks.json` });
  });
  issuerApp.get('/issuers/:id/jwks.json', (_req, res) => {
    res.json({ keys: [publicJwk] });
  });
  issuerServer = await listen(issuerApp);
  const port = (issuerServer.address() as { port: number }).port;
  issuer = `http://127.0.0.1:${port}/issuers/trusted`;
  otherIssuer = `http://127.0.0.1:${port}/issuers/other`;
  process.env.INSTALL_BASE_URL = HUB;
});

afterAll(async () => {
  delete process.env.INSTALL_BASE_URL;
  await new Promise((resolve) => issuerServer.close(resolve));
});

beforeEach(async () => {
  users = [
    ssoUser('alice', 'alice@example.com'),
    ssoUser('admin', 'admin@example.com', { isAdmin: true }),
    { username: 'local', password: 'hash-local', email: 'local@example.com' },
  ];
  tokens = [];
  bindings = [];
  recordedUses = [];
  jwtBearerSettings = { enabled: true, issuers: [issuerEntry()] };
  resetJwtBearerStateForTests();
  resetJwtBearerConfigStateForTests();
  await initOAuthServer();
  app = express();
  app.use(express.urlencoded({ extended: false }));
  app.get('/.well-known/oauth-authorization-server', getMetadata);
  app.post('/oauth/token', postToken);
});

describe('JWT bearer grant (ID-JAG)', () => {
  it('advertises the grant and the ID-JAG profile only while enabled', async () => {
    const enabled = await request(app).get('/.well-known/oauth-authorization-server');
    expect(enabled.body.grant_types_supported).toContain(JWT_BEARER);
    expect(enabled.body.authorization_grant_profiles_supported).toEqual([
      'urn:ietf:params:oauth:grant-profile:id-jag',
    ]);

    jwtBearerSettings = undefined;
    const disabled = await request(app).get('/.well-known/oauth-authorization-server');
    expect(disabled.body.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(disabled.body.authorization_grant_profiles_supported).toBeUndefined();
  });

  it('exchanges a valid assertion for a resource-bound token without a refresh token', async () => {
    const response = await exchange(await assertion());

    expect(response.status).toBe(200);
    expect(response.body.token_type).toBe('Bearer');
    expect(response.body.refresh_token).toBeUndefined();
    expect(response.body.scope).toBe('read');
    expect(response.body.expires_in).toBeGreaterThan(3500);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ username: 'alice', resource: RESOURCE, scope: 'read' });
    expect(tokens[0].refreshToken).toBeUndefined();

    // Enforced on MCP routes: the token works only for the resource it is bound to.
    const resolved = await resolveOAuthAuthFromToken(response.body.access_token, RESOURCE);
    expect(resolved?.user).toMatchObject({ username: 'alice', isAdmin: false });
    expect(
      await resolveOAuthAuthFromToken(response.body.access_token, `${HUB}/mcp/other`),
    ).toBeNull();
  });

  it('links the subject on first use and pins it afterwards', async () => {
    expect((await exchange(await assertion())).status).toBe(200);
    expect(bindings).toEqual([
      expect.objectContaining({
        issuer,
        username: 'alice',
        subjectHash: createHash('sha256').update('subject-alice').digest('hex'),
      }),
    ]);

    // The same subject keeps working.
    expect((await exchange(await assertion())).status).toBe(200);

    // The same email with another subject is refused.
    const otherSubject = await exchange(await assertion({ claims: { sub: 'subject-mallory' } }));
    expect(otherSubject.status).toBe(400);
    expect(otherSubject.body.error).toBe('access_denied');

    // The same subject with another email is refused, even for an existing user.
    users.push(ssoUser('bob', 'bob@example.com'));
    const otherEmail = await exchange(await assertion({ claims: { email: 'bob@example.com' } }));
    expect(otherEmail.body.error).toBe('access_denied');
  });

  it('accepts each assertion once', async () => {
    const value = await assertion();
    expect((await exchange(value)).status).toBe(200);
    const replay = await exchange(value);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');
    expect(tokens).toHaveLength(1);
  });

  // Options are built lazily: the issuer URL exists only after beforeAll.
  it.each<[string, () => AssertionOptions & { attacker?: boolean }, RegExp]>([
    [
      'an untrusted issuer',
      () => ({ claims: { iss: 'https://evil.example/issuers/x' } }),
      /untrusted issuer/,
    ],
    [
      'a trusted issuer with another path',
      () => ({ claims: { iss: `${issuer}/x` } }),
      /untrusted issuer/,
    ],
    ['a signature from another key', () => ({ attacker: true }), /signature verification failed/],
    ['another token type', () => ({ header: { typ: 'JWT' } }), /claim "typ"/],
    ['another audience', () => ({ claims: { aud: ['https://other.example'] } }), /claim "aud"/],
    [
      'another client_id',
      () => ({ claims: { client_id: 'interactive-client' } }),
      /client_id does not match/,
    ],
    [
      'an expired assertion',
      () => ({ claims: { exp: Math.floor(Date.now() / 1000) - 300 } }),
      /expired/,
    ],
    ['a missing jti', () => ({ claims: { jti: undefined } }), /claim "jti"/],
  ])('rejects %s with invalid_grant', async (_label, build, reason) => {
    const { attacker, ...options } = build();
    const response = await exchange(
      await assertion({ ...options, key: attacker ? attackerKey : undefined }),
    );
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_grant');
    expect(response.body.error_description).toMatch(reason);
    expect(tokens).toHaveLength(0);
  });

  it('rejects an issuer whose discovery document names another issuer', async () => {
    jwtBearerSettings = { enabled: true, issuers: [issuerEntry({ issuer: otherIssuer })] };
    const response = await exchange(await assertion({ claims: { iss: otherIssuer } }));
    // The test issuer answers for "other" with its own URL, which matches; a
    // trailing slash makes the configured issuer differ from the document.
    expect(response.status).toBe(200);
    jwtBearerSettings = { enabled: true, issuers: [issuerEntry({ issuer: `${otherIssuer}/` })] };
    resetJwtBearerStateForTests();
    const mismatch = await exchange(await assertion({ claims: { iss: `${otherIssuer}/` } }));
    expect(mismatch.body.error).toBe('invalid_grant');
  });

  const tokenRequest = (value: string, resource?: string) =>
    request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: JWT_BEARER,
        client_id: 'enterprise-client',
        assertion: value,
        ...(resource === undefined ? {} : { resource }),
      });

  it.each([
    ['a resource claim for another route', { resource: `${HUB}/mcp/other` }, RESOURCE],
    ['a resource parameter that differs from the claim', {}, `${HUB}/mcp/other`],
    ['a route that is not allowed', { resource: `${HUB}/mcp/other` }, `${HUB}/mcp/other`],
    ['no resource at all', { resource: undefined }, undefined],
  ])('rejects %s with invalid_target', async (_label, claims, resource) => {
    const response = await tokenRequest(await assertion({ claims }), resource);
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_target');
    expect(tokens).toHaveLength(0);
  });

  it('allows every route below a "/*" prefix and binds the token to that route only', async () => {
    jwtBearerSettings = {
      enabled: true,
      issuers: [issuerEntry()],
      allowedResources: [RESOURCE, `${HUB}/mcp/*`],
    };
    const route = `${HUB}/mcp/productive`;
    const response = await tokenRequest(await assertion({ claims: { resource: route } }), route);
    expect(response.status).toBe(200);
    expect(tokens[0].resource).toBe(route);
    expect((await resolveOAuthAuthFromToken(response.body.access_token, route))?.user).toBeTruthy();
    expect(await resolveOAuthAuthFromToken(response.body.access_token, RESOURCE)).toBeNull();
    expect(
      await resolveOAuthAuthFromToken(response.body.access_token, `${HUB}/mcp/azure-devops`),
    ).toBeNull();

    for (const outside of [
      `${HUB}/mcp/../api`,
      `${HUB}/mcp/./x`,
      `${HUB}/mcpx`,
      `${HUB}/api/users`,
    ]) {
      const refused = await tokenRequest(
        await assertion({ claims: { resource: outside } }),
        outside,
      );
      expect(refused.body.error).toBe('invalid_target');
    }
  });

  it('accepts the resource from the parameter when the assertion omits it', async () => {
    const response = await tokenRequest(
      await assertion({ claims: { resource: undefined } }),
      RESOURCE,
    );
    expect(response.status).toBe(200);
    expect(tokens[0].resource).toBe(RESOURCE);
  });

  it('accepts a resource array that contains the requested resource', async () => {
    const value = await assertion({ claims: { resource: [RESOURCE, `${HUB}/mcp/other`] } });
    const response = await tokenRequest(value, RESOURCE);
    expect(response.status).toBe(200);
    expect(tokens[0].resource).toBe(RESOURCE);
  });

  it('refuses a resource array without a resource parameter when it names several', async () => {
    const value = await assertion({ claims: { resource: [RESOURCE, `${HUB}/mcp/other`] } });
    const response = await tokenRequest(value);
    expect(response.body.error).toBe('invalid_target');
    expect(response.body.error_description).toMatch(/several resources/);
  });

  it('caps the token scopes at the scope claim of the assertion', async () => {
    const widened = await exchange(await assertion({ claims: { scope: 'read' } }), {
      scope: 'read write',
    });
    expect(widened.status).toBe(200);
    expect(widened.body.scope).toBe('read');

    const outside = await exchange(await assertion({ claims: { scope: 'read' } }), {
      scope: 'write',
    });
    expect(outside.body.error).toBe('invalid_scope');
  });

  it('does not link or touch an identity when the exchange is rejected for its scope', async () => {
    const rejected = await exchange(await assertion({ claims: { scope: 'read' } }), {
      scope: 'write',
    });
    expect(rejected.body.error).toBe('invalid_scope');
    expect(bindings).toEqual([]);

    const accepted = await exchange(await assertion({ claims: { scope: 'read' } }), {
      scope: 'read',
    });
    expect(accepted.status).toBe(200);
    expect(bindings).toHaveLength(1);
    expect(recordedUses).toEqual([]);

    const rejectedAgain = await exchange(await assertion({ claims: { scope: 'read' } }), {
      scope: 'write',
    });
    expect(rejectedAgain.body.error).toBe('invalid_scope');
    expect(recordedUses).toEqual([]);

    const reused = await exchange(await assertion({ claims: { scope: 'read' } }), {
      scope: 'read',
    });
    expect(reused.status).toBe(200);
    expect(recordedUses).toEqual([bindings[0].id]);
  });

  it('issues the scopes of the assertion when the request names none', async () => {
    const response = await tokenRequest(await assertion({ claims: { scope: 'read' } }), RESOURCE);
    expect(response.status).toBe(200);
    expect(response.body.scope).toBe('read');
  });

  it('rejects a non-string subject with invalid_grant instead of a server error', async () => {
    const response = await exchange(await assertion({ claims: { sub: 12345 } }));
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_grant');
  });

  it('needs a configured public URL and never trusts the Host header as audience', async () => {
    delete process.env.INSTALL_BASE_URL;
    try {
      const metadata = await request(app).get('/.well-known/oauth-authorization-server');
      expect(metadata.body.grant_types_supported).not.toContain(JWT_BEARER);

      // An assertion for another authorization server, sent with that server's Host.
      const value = await assertion({ claims: { aud: ['https://other-as.example'] } });
      const response = await request(app)
        .post('/oauth/token')
        .set('Host', 'other-as.example')
        .type('form')
        .send({
          grant_type: JWT_BEARER,
          client_id: 'enterprise-client',
          assertion: value,
          resource: 'https://other-as.example/mcp',
        });
      expect(response.body.error).toBe('server_error');
      expect(tokens).toHaveLength(0);
    } finally {
      process.env.INSTALL_BASE_URL = HUB;
    }
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a missing MFA method', { amr: ['pwd'] }, /authentication method/],
    ['an email outside the allowed domains', { email: 'alice@other.example' }, /email domain/],
    ['an administrator', { email: 'admin@example.com', sub: 'subject-admin' }, /administrators/],
    [
      'a user not created through SSO',
      { email: 'local@example.com', sub: 'subject-local' },
      /single sign-on/,
    ],
    [
      'an unknown email',
      { email: 'nobody@example.com', sub: 'subject-nobody' },
      /no unique local user/,
    ],
  ])('rejects %s with access_denied', async (_label, claims, reason) => {
    const response = await exchange(await assertion({ claims }));
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('access_denied');
    expect(response.body.error_description).toMatch(reason);
    expect(tokens).toHaveLength(0);
  });

  it('refuses an email that matches more than one user', async () => {
    users.push(ssoUser('alice2', 'ALICE@example.com'));
    const response = await exchange(await assertion());
    expect(response.body.error).toBe('access_denied');
  });

  it('enforces a maximum authentication age when configured', async () => {
    jwtBearerSettings = { enabled: true, issuers: [issuerEntry({ maxAuthAgeSeconds: 3600 })] };
    const old = Math.floor(Date.now() / 1000) - 7200;
    expect((await exchange(await assertion({ claims: { auth_time: old } }))).body.error).toBe(
      'access_denied',
    );
    const fresh = Math.floor(Date.now() / 1000) - 60;
    expect((await exchange(await assertion({ claims: { auth_time: fresh } }))).status).toBe(200);
  });

  it('refuses clients that are not registered for the grant', async () => {
    const response = await exchange(
      await assertion({ claims: { client_id: 'interactive-client' } }),
      { client_id: 'interactive-client' },
    );
    expect(response.body.error).toBe('unauthorized_client');
  });

  it('accepts a Client ID Metadata Document client that declares the grant', async () => {
    const cimdClient = 'https://client.example.com/oauth/mcp-metadata';
    const document = (grantTypes: string[]) =>
      (async () =>
        new Response(
          JSON.stringify({
            client_id: cimdClient,
            redirect_uris: ['https://client.example.com/callback'],
            grant_types: grantTypes,
            token_endpoint_auth_method: 'none',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch;
    cimdEnabled = true;
    clearCimdCacheForTesting();
    setCimdDnsLookupForTesting(async () => ['93.184.216.34']);
    setCimdFetchImplForTesting(document(['authorization_code', 'refresh_token', JWT_BEARER]));
    jwtBearerSettings = {
      enabled: true,
      issuers: [issuerEntry({ allowedClientIds: [cimdClient] })],
    };
    try {
      const response = await exchange(await assertion({ claims: { client_id: cimdClient } }), {
        client_id: cimdClient,
      });
      expect(response.status).toBe(200);
      expect(tokens[0]).toMatchObject({ clientId: cimdClient, username: 'alice' });

      // A document that does not declare the grant cannot use it.
      clearCimdCacheForTesting();
      setCimdFetchImplForTesting(document(['authorization_code', 'refresh_token']));
      const undeclared = await exchange(await assertion({ claims: { client_id: cimdClient } }), {
        client_id: cimdClient,
      });
      expect(undeclared.body.error).toBe('unauthorized_client');
    } finally {
      cimdEnabled = false;
      clearCimdCacheForTesting();
      setCimdDnsLookupForTesting(undefined);
    }
  });

  it('refuses the grant while it is disabled', async () => {
    jwtBearerSettings = { enabled: false, issuers: [issuerEntry()] };
    const response = await exchange(await assertion());
    expect(response.body.error).toBe('unsupported_grant_type');
  });

  it('fails closed on an invalid configuration', async () => {
    jwtBearerSettings = {
      enabled: true,
      issuers: [issuerEntry({ userMapping: { by: 'username' } })],
    };
    const response = await exchange(await assertion());
    expect(response.body.error).toBe('unsupported_grant_type');
  });

  it('normalizes trailing slashes on INSTALL_BASE_URL so JWT audience matches the advertised issuer', async () => {
    const prevInstallBaseUrl = process.env.INSTALL_BASE_URL;
    process.env.INSTALL_BASE_URL = `${HUB}/mcphub/`;
    try {
      const metadata = await request(app)
        .get('/.well-known/oauth-authorization-server')
        .expect(200);
      expect(metadata.body.issuer).toBe(`${HUB}/mcphub`);

      const response = await exchange(
        await assertion({
          claims: {
            aud: [metadata.body.issuer],
            resource: `${HUB}/mcphub/mcp`,
          },
        }),
        { resource: `${HUB}/mcphub/mcp` },
      );
      expect(response.status).toBe(200);
      expect(response.body.access_token).toBeTruthy();
    } finally {
      if (prevInstallBaseUrl === undefined) delete process.env.INSTALL_BASE_URL;
      else process.env.INSTALL_BASE_URL = prevInstallBaseUrl;
    }
  });
});
