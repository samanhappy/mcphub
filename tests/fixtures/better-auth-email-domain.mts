import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { betterAuth } from 'better-auth';

// Run in Node's ESM runtime so the installed Better Auth decides how a refused
// sign-in reaches the login page, without Jest mocks.
const origin = 'http://localhost:3000';
const issuer = 'https://issuer.example.com';
const authPath = '/api/auth/better';
const nativeFetch = globalThis.fetch;
Object.assign(process.env, {
  USE_DB: 'true',
  DB_URL: 'postgresql://unused:unused@localhost:5432/unused',
  BETTER_AUTH_ENABLED: 'true',
  BETTER_AUTH_GOOGLE_ENABLED: 'true',
  BETTER_AUTH_GITHUB_ENABLED: 'true',
  GOOGLE_CLIENT_ID: 'google-client',
  GOOGLE_CLIENT_SECRET: 'google-secret',
  GITHUB_CLIENT_ID: 'github-client',
  GITHUB_CLIENT_SECRET: 'github-secret',
  BETTER_AUTH_OIDC_ENABLED: 'true',
  BETTER_AUTH_OIDC_PROVIDER_ID: 'local-oidc',
  BETTER_AUTH_OIDC_DISCOVERY_URL: `${issuer}/.well-known/openid-configuration`,
  BETTER_AUTH_OIDC_SCOPES: 'openid,profile,email',
  BETTER_AUTH_OIDC_PKCE: 'true',
  OIDC_CLIENT_ID: 'test-client',
  OIDC_CLIENT_SECRET: 'test-secret',
});
const { setCachedSystemConfig } = await import('../../src/utils/systemConfigCache.ts');
setCachedSystemConfig({ install: { baseUrl: 'https://hub.example.com' } });

const { auth: hubAuth, createEmailDomainRefusal } = await import('../../src/betterAuth.ts');
const { createEmailDomainDatabaseHooks, createEmailDomainUserInfoValidator } = await import(
  '../../src/services/betterAuthEmailDomainHooks.ts'
);
const { startOidcLogin } = await import('../../frontend/src/services/betterAuthClient.ts');

let allowedDomains = ['example.com'];
let profile = { sub: 'oidc-user', email: 'oidc@example.com', email_verified: true };
let authorizationURL = '';
let cookies = '';
let auth: ReturnType<typeof betterAuth>;

globalThis.window = {
  __MCPHUB_CONFIG__: { basePath: '' },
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
    });
  }
  if (url === `${issuer}/token`) {
    return Response.json({ access_token: 'test-access-token', token_type: 'Bearer' });
  }
  if (url === `${issuer}/userinfo`) {
    return Response.json({ name: 'OIDC Test', ...profile });
  }
  const response = await auth.handler(new Request(url, init));
  cookies = response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
  return response;
};

const signIn = async (): Promise<string | null> => {
  await startOidcLogin({
    providerId: 'local-oidc',
    callbackURL: '/success',
    errorCallbackURL: '/login',
    basePathOverride: authPath,
  });
  const authorization = new URL(authorizationURL);
  const callback = new URL(authorization.searchParams.get('redirect_uri')!);
  callback.searchParams.set('code', 'test-code');
  callback.searchParams.set('state', authorization.searchParams.get('state')!);
  const response = await auth.handler(new Request(callback, { headers: { cookie: cookies } }));
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location')!, origin);
  const error = location.searchParams.get('error');
  return error ? `${location.pathname}?error=${error}` : location.pathname;
};

// The login page shows `auth.error.<code>` for `?error=<code>`; read the same
// English strings so the test pins what a refused user is told.
const enAuthStrings = JSON.parse(readFileSync('locales/en.json', 'utf8')).auth as Record<
  string,
  string
>;
const loginMessage = (path: string | null): string | undefined => {
  const code = new URL(path ?? '', origin).searchParams.get('error');
  return code ? enAuthStrings[`error.${code}`] : undefined;
};
const DOMAIN_MESSAGE = 'Your email domain is not allowed to sign in. Use your company account.';
const VERIFY_MESSAGE =
  'Please verify your email address with your identity provider and try again.';

try {
  auth = betterAuth({
    baseURL: `${origin}${authPath}`,
    basePath: authPath,
    secret: 'email-domain-integration-test-secret-32-chars',
    plugins: hubAuth.options.plugins,
    user: {
      validateUserInfo: createEmailDomainUserInfoValidator(async () => allowedDomains),
    },
    databaseHooks: createEmailDomainDatabaseHooks({
      getAllowedDomains: async () => allowedDomains,
      createRefusal: createEmailDomainRefusal,
    }),
    session: { cookieCache: { enabled: false } },
  });

  // A verified email in an allowed domain signs in and is created.
  assert.equal(await signIn(), '/success');

  // A new identity outside the allowed domains is refused before it is created,
  // and the login page asks for the company account.
  profile = { sub: 'outsider', email: 'outsider@gmail.com', email_verified: true };
  let refused = await signIn();
  assert.equal(refused, '/login?error=email_domain_not_allowed');
  assert.equal(loginMessage(refused), DOMAIN_MESSAGE);

  // An unverified email outside the allowed domains gets the domain message.
  profile = { sub: 'outsider', email: 'outsider@gmail.com', email_verified: false };
  assert.equal(await signIn(), '/login?error=email_domain_not_allowed');

  // An unverified email in an allowed domain is refused with its own code, and
  // the login page asks the user to verify the address instead.
  profile = { sub: 'unverified', email: 'unverified@example.com', email_verified: false };
  refused = await signIn();
  assert.equal(refused, '/login?error=email_not_verified');
  assert.equal(loginMessage(refused), VERIFY_MESSAGE);

  // An existing user whose provider email moved to another domain is refused,
  // even though the stored row still holds the allowed address.
  profile = { sub: 'oidc-user', email: 'oidc@gmail.com', email_verified: true };
  assert.equal(await signIn(), '/login?error=email_domain_not_allowed');

  // An existing user loses sign-in once the list no longer covers their domain.
  profile = { sub: 'oidc-user', email: 'oidc@example.com', email_verified: true };
  allowedDomains = ['other.com'];
  assert.equal(await signIn(), '/login?error=email_domain_not_allowed');

  // An empty list keeps today's behavior.
  allowedDomains = [];
  profile = { sub: 'outsider', email: 'outsider@gmail.com', email_verified: false };
  assert.equal(await signIn(), '/success');

  // A user whose provider email moved to another allowed domain signs in, and
  // the stored row follows the provider, so the old domain can then be dropped
  // without refusing them.
  allowedDomains = ['example.com', 'new.example.org'];
  profile = { sub: 'oidc-user', email: 'oidc@new.example.org', email_verified: true };
  assert.equal(await signIn(), '/success');
  allowedDomains = ['new.example.org'];
  assert.equal(await signIn(), '/success');

  // Google and GitHub keep the stored row in step with the provider too.
  const socialProviders = hubAuth.options.socialProviders as Record<
    string,
    { overrideUserInfoOnSignIn?: boolean }
  >;
  assert.equal(socialProviders.google?.overrideUserInfoOnSignIn, true);
  assert.equal(socialProviders.github?.overrideUserInfoOnSignIn, true);
} finally {
  globalThis.fetch = nativeFetch;
}
console.log('Email-domain allowlist sign-in checks passed');
