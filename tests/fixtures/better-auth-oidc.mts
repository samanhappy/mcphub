import assert from 'node:assert/strict';
import { betterAuth } from 'better-auth';

// Run in Node's ESM runtime so the installed Better Auth is exercised without Jest mocks.
const origin = 'http://localhost:3000';
const issuer = 'https://issuer.example.com';
const nativeFetch = globalThis.fetch;
const [, , savedLogoutRedirect, expectedLogoutRedirect] = process.argv;
Object.assign(process.env, {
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
        id_token_signing_alg_values_supported: ['RS256'],
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        end_session_endpoint: `${issuer}/logout`,
      });
    }
    if (url === `${issuer}/token`) {
      return Response.json({ access_token: 'test-access-token', token_type: 'Bearer' });
    }
    if (url === `${issuer}/userinfo`) {
      return Response.json({
        sub: 'oidc-user',
        name: 'OIDC Test',
        email: 'oidc@example.com',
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
    auth = betterAuth({
      baseURL: `${origin}${basePath}${authPath}`,
      basePath: `${basePath}${authPath}`,
      secret: 'oidc-integration-test-secret-at-least-32-characters',
      plugins: hubAuth.options.plugins,
      // Match database-backed MCPHub sessions instead of the SDK’s stateless cookie cache.
      session: { cookieCache: { enabled: false } },
    });
    const { startOidcLogin } = await import('../../frontend/src/services/betterAuthClient.ts');
    await startOidcLogin({
      providerId: 'local-oidc',
      callbackURL: '/success',
      errorCallbackURL: '/login',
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
    assert.equal((await session.json()).user.email, 'oidc@example.com');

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
  } finally {
    globalThis.fetch = nativeFetch;
  }
}
console.log('OIDC sign-in, PKCE, callback, session and sign-out passed for both base paths');
