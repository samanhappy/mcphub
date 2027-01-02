import assert from 'node:assert/strict';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { betterAuth } from 'better-auth';

// Run in Node's ESM runtime so the installed Better Auth is exercised without Jest mocks.
const origin = 'http://localhost:3000';
const issuer = 'https://issuer.example.com';
const nativeFetch = globalThis.fetch;
const [, , savedLogoutRedirect, expectedLogoutRedirect] = process.argv;
const custom = process.argv[4] === 'custom';
const { privateKey, publicKey } = await generateKeyPair('RS256');
const jwk = await exportJWK(publicKey);
Object.assign(process.env, {
  BETTER_AUTH_OIDC_EMAIL_CLAIM: custom ? 'preferred_username' : 'email',
  BETTER_AUTH_OIDC_TRUST_EMAIL: 'true',
  USE_DB: 'true',
  DB_URL: 'postgresql://unused:unused@localhost:5432/unused',
  BETTER_AUTH_ENABLED: 'true',
  BETTER_AUTH_GOOGLE_ENABLED: 'false',
  BETTER_AUTH_GITHUB_ENABLED: 'false',
  BETTER_AUTH_OIDC_ENABLED: 'true',
  BETTER_AUTH_OIDC_PROVIDER_ID: 'local-oidc',
  BETTER_AUTH_OIDC_DISCOVERY_URL: `${issuer}/.well-known/openid-configuration`,
  BETTER_AUTH_OIDC_SCOPES: 'openid,profile,email',
  BETTER_AUTH_OIDC_PKCE: 'true',
  BETTER_AUTH_OIDC_LOGOUT_REDIRECT_URL: 'https://hub.example.com/ignored',
  OIDC_CLIENT_ID: 'test-client',
  OIDC_CLIENT_SECRET: 'test-secret',
});
const { setCachedSystemConfig } = await import('../../src/utils/systemConfigCache.ts');
setCachedSystemConfig({
  install: { baseUrl: 'https://hub.example.com/mcphub' },
  auth: { betterAuth: { providers: { oidc: { logoutRedirectUrl: savedLogoutRedirect } } } },
});
for (const [basePath, authPath] of [
  ['', '/api/auth/better'],
  ['/hub', '/custom/auth'],
]) {
  let upn: unknown = 'oidc@example.com';
  let subject = 'oidc-user';
  let signed = true;
  let includeToken = true;
  let verifiedEmail: string | undefined;
  let allowedDomains: string[] = [];
  let authorizationURL = '';
  let cookies = '';
  let auth: ReturnType<typeof betterAuth>;
  globalThis.window = {
    __MCPHUB_CONFIG__: { basePath },
    location: {
      origin,
      assign: (url: string) => {
        authorizationURL = url;
      },
    },
  } as unknown as Window & typeof globalThis;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return Response.json({
        issuer,
        ...(custom ? { jwks_uri: issuer + '/keys' } : {}),
        id_token_signing_alg_values_supported: ['RS256'],
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        end_session_endpoint: `${issuer}/logout`,
      });
    }
    if (url === issuer + '/keys') return Response.json({ keys: [jwk] });
    if (url === `${issuer}/token`) {
      if (custom && includeToken) {
        const nonce = new URL(authorizationURL).searchParams.get('nonce');
        const id_token = await new SignJWT({
          nonce,
          preferred_username: upn,
          email: verifiedEmail,
          email_verified: !!verifiedEmail,
        })
          .setProtectedHeader({ alg: 'RS256' })
          .setIssuer(issuer)
          .setSubject(subject)
          .setAudience('test-client')
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(signed ? privateKey : (await generateKeyPair('RS256')).privateKey);
        return Response.json({ access_token: 'test-access-token', token_type: 'Bearer', id_token });
      }
      return Response.json({ access_token: 'test-access-token', token_type: 'Bearer' });
    }
    if (url === `${issuer}/userinfo`) {
      return Response.json({
        sub: 'oidc-user',
        name: 'OIDC Test',
        email: custom ? undefined : 'oidc@example.com',
        email_verified: true,
      });
    }
    const response = await auth.handler(new Request(url, init));
    cookies = response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';')[0])
      .join('; ');
    return response;
  };
  try {
    const { auth: hubAuth } = await import('../../src/betterAuth.ts');
    const { createEmailDomainUserInfoValidator } = await import(
      '../../src/services/betterAuthEmailDomainHooks.ts'
    );
    auth = betterAuth({
      baseURL: `${origin}${basePath}${authPath}`,
      basePath: `${basePath}${authPath}`,
      secret: 'oidc-integration-test-secret-at-least-32-characters',
      plugins: hubAuth.options.plugins,
      account: hubAuth.options.account,
      user: {
        validateUserInfo: async (input) => {
          if (input.source.action === 'link-account')
            return hubAuth.options.user!.validateUserInfo!(input);
          return createEmailDomainUserInfoValidator(async () => allowedDomains)(input);
        },
      },
      // Match database-backed MCPHub sessions instead of the SDK’s stateless cookie cache.
      session: { cookieCache: { enabled: false } },
    });
    const { startOidcLogin } = await import('../../frontend/src/services/betterAuthClient.ts');
    const login = async () => {
      await startOidcLogin({
        providerId: 'local-oidc',
        callbackURL: '/success',
        errorCallbackURL: custom ? '/login?oidc=1' : '/login',
        basePathOverride: authPath,
      });
      const authorization = new URL(authorizationURL);
      assert.equal(authorization.origin, issuer);
      assert.equal(authorization.searchParams.get('client_id'), 'test-client');
      assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
      const callback = new URL(authorization.searchParams.get('redirect_uri')!);
      assert.equal(callback.href, `${origin}${basePath}${authPath}/callback/local-oidc`);
      callback.searchParams.set('code', 'test-code');
      callback.searchParams.set('state', authorization.searchParams.get('state')!);
      const response = await auth.handler(new Request(callback, { headers: { cookie: cookies } }));
      assert.equal(response.status, 302);
      return response;
    };
    const response = await login();
    assert.equal(response.headers.get('location'), '/success');
    const sessionCookies = response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';')[0])
      .join('; ');
    const session = await auth.handler(
      new Request(`${origin}${basePath}${authPath}/get-session`, {
        headers: { cookie: sessionCookies },
      }),
    );
    const { user } = await session.json();
    assert.equal(user.email, 'oidc@example.com');
    assert.equal(user.emailVerified, !custom);

    const signOut = await auth.handler(
      new Request(`${origin}${basePath}${authPath}/sign-out`, {
        method: 'POST',
        headers: { cookie: sessionCookies, origin },
      }),
    );
    assert.equal(signOut.status, 200);
    const logout = new URL(signOut.headers.get('location')!);
    assert.equal(`${logout.origin}${logout.pathname}`, `${issuer}/logout`);
    assert.equal(
      logout.searchParams.get('post_logout_redirect_uri'),
      expectedLogoutRedirect || null,
    );
    assert.ok(
      signOut.headers.getSetCookie().some((cookie) => cookie.includes('session_token=; Max-Age=0')),
    );
    const afterLogout = await auth.handler(
      new Request(`${origin}${basePath}${authPath}/get-session`, {
        headers: { cookie: sessionCookies },
      }),
    );
    assert.equal(afterLogout.status, 200);
    assert.equal(await afterLogout.json(), null);
    if (custom && !basePath) {
      const expectRefusal = async (code: string) => {
        const result = await login();
        const url = new URL(result.headers.get('location')!, origin);
        assert.equal(url.searchParams.get('oidc'), '1');
        assert.equal(url.searchParams.get('error'), code);
      };
      for (upn of [undefined, '  ', 42]) await expectRefusal('unable_to_get_user_info');
      upn = 'changed@example.com';
      signed = false;
      await expectRefusal('unable_to_get_user_info');
      signed = true;
      includeToken = false;
      await expectRefusal('unable_to_get_user_info');
      includeToken = true;
      allowedDomains = ['example.com'];
      verifiedEmail = 'different@example.com';
      await expectRefusal('email_not_verified');
      verifiedEmail = 'changed@example.com';
      assert.equal((await login()).headers.get('location'), '/success');
      const adapter = (await auth.$context).internalAdapter;
      assert.equal((await adapter.findUserByEmail(verifiedEmail))?.user.id, user.id);
      subject = 'other-user';
      await expectRefusal('account_not_linked');
      assert.deepEqual(
        (await adapter.findAccounts(user.id)).map((a) => a.accountId),
        ['oidc-user'],
      );
    }
  } finally {
    globalThis.fetch = nativeFetch;
  }
}
console.log('OIDC sign-in, PKCE, callback, session and sign-out passed for both base paths');
