import { APIError, betterAuth, BetterAuthOptions } from 'better-auth';
import { genericOAuth } from 'better-auth/plugins';
import { decodeJwt } from 'jose';
import { PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import defaultConfig, { loadSettings } from './config/index.js';
import {
  getBetterAuthRuntimeConfig,
  resolveBetterAuthBaseUrl,
  resolveBetterAuthRuntimeConfig,
  SsoProviderName,
} from './services/betterAuthConfig.js';
import {
  createEmailDomainDatabaseHooks,
  createEmailDomainUserInfoValidator,
  describeSsoEmailRefusal,
  mergeDatabaseHooks,
} from './services/betterAuthEmailDomainHooks.js';
import {
  EMAIL_DOMAIN_NOT_ALLOWED_CODE,
  type SsoEmailRefusalCode,
} from './services/ssoEmailDomain.js';
import { getCachedSystemConfig, isDatabaseModeEnabled } from './utils/systemConfigCache.js';
import { logger } from './utils/logger.js';
import { normalizeOidcLogoutRedirectUrl } from './utils/oidcLogoutRedirect.js';
import { createOidcSignInDatabaseHooks } from './services/oidcSignInReconciler.js';
import { readPositiveIntEnv, readTimeoutEnv } from './db/connection.js';
import { ensureBetterAuthMappedUser } from './services/betterAuthSession.js';
import { isReadOnlyPreview } from './services/requestContextService.js';

const resolveSystemConfig = () => {
  const cachedSystemConfig = getCachedSystemConfig();
  if (cachedSystemConfig) {
    return cachedSystemConfig;
  }

  if (!isDatabaseModeEnabled()) {
    return loadSettings().systemConfig ?? null;
  }

  return null;
};

const systemConfig = resolveSystemConfig();
const runtimeConfig = resolveBetterAuthRuntimeConfig(systemConfig);
const emailClaim = runtimeConfig.providers.oidc.emailClaim || 'email';
// Every provider rewrites the stored Better Auth user (email, name, image) from
// the provider on each sign-in, so the email-domain allowlist, which checks the
// stored row on later requests, follows the provider's current email.
const socialProviders: Record<
  string,
  { clientId: string; clientSecret: string; overrideUserInfoOnSignIn: boolean }
> = {};
const plugins: any[] = [];
// The providers this auth instance can sign in with; fixed for the process lifetime
export const registeredSsoProviders: SsoProviderName[] = [];
if (
  runtimeConfig.providers.google.enabled &&
  process.env.GOOGLE_CLIENT_ID &&
  process.env.GOOGLE_CLIENT_SECRET
) {
  socialProviders.google = {
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    overrideUserInfoOnSignIn: true,
  };
  registeredSsoProviders.push('google');
}
if (
  runtimeConfig.providers.github.enabled &&
  process.env.GITHUB_CLIENT_ID &&
  process.env.GITHUB_CLIENT_SECRET
) {
  socialProviders.github = {
    clientId: process.env.GITHUB_CLIENT_ID,
    clientSecret: process.env.GITHUB_CLIENT_SECRET,
    overrideUserInfoOnSignIn: true,
  };
  registeredSsoProviders.push('github');
}
if (
  runtimeConfig.providers.oidc.enabled &&
  runtimeConfig.providers.oidc.discoveryUrl &&
  process.env.OIDC_CLIENT_ID &&
  process.env.OIDC_CLIENT_SECRET
) {
  const postLogoutRedirectURI = normalizeOidcLogoutRedirectUrl(
    systemConfig?.auth?.betterAuth?.providers?.oidc?.logoutRedirectUrl,
  );
  plugins.push(
    genericOAuth({
      config: [
        {
          providerId: runtimeConfig.providers.oidc.providerId,
          discoveryUrl: runtimeConfig.providers.oidc.discoveryUrl,
          postLogoutRedirectURI,
          clientId: process.env.OIDC_CLIENT_ID,
          clientSecret: process.env.OIDC_CLIENT_SECRET,
          scopes: runtimeConfig.providers.oidc.scopes,
          pkce: runtimeConfig.providers.oidc.pkce,
          prompt: runtimeConfig.providers.oidc.prompt,
          overrideUserInfo: true,
          ...(emailClaim !== 'email' && {
            // Better Auth verifies the ID token before calling getUserInfo. Its
            // default resolver discards token claims when email is absent.
            requireIdTokenVerification: true,
            getUserInfo: async ({ idToken }) => {
              if (!idToken) {
                logger.error('OIDC email claim requires an ID token', { emailClaim });
                return null;
              }
              const claims = decodeJwt(idToken);
              const value = claims[emailClaim];
              if (
                typeof claims.sub !== 'string' ||
                !claims.sub.trim() ||
                typeof value !== 'string' ||
                !value.trim()
              ) {
                logger.error('Missing or invalid OIDC subject or email claim', { emailClaim });
                return null;
              }
              const email = value.trim();
              return {
                ...claims,
                id: claims.sub,
                email,
                emailVerified: claims.email === email && claims.email_verified === true,
                name: typeof claims.name === 'string' ? claims.name : '',
                image: typeof claims.picture === 'string' ? claims.picture : undefined,
              };
            },
          }),
          // Some OIDC issuers (e.g. self-hosted GitLab < 16.0) do not include
          // a `name` claim in the ID token; better-auth only exposes it via
          // the userinfo endpoint, which it skips whenever an id_token is
          // present. Synthesize a display name from the remaining claims so
          // that sign-in succeeds for such issuers.
          mapProfileToUser: (profile) => ({
            name:
              (typeof profile.name === 'string' && profile.name) ||
              (typeof profile.nickname === 'string' && profile.nickname) ||
              (typeof profile.preferred_username === 'string' && profile.preferred_username) ||
              (typeof profile.email === 'string' && profile.email.split('@')[0]) ||
              `oidc-${String(profile.id ?? profile.sub ?? '')}`,
          }),
        },
      ],
    }),
  );
  registeredSsoProviders.push('oidc');
}

const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
};

const resolveBaseURL = (baseUrl: string, basePath: string): string => {
  const normalizedPath = basePath.startsWith('/') ? basePath : `/${basePath}`;
  try {
    const url = new URL(baseUrl);
    if (url.pathname === '/' || url.pathname === '') {
      url.pathname = normalizedPath;
      return url.toString();
    }
    if (url.pathname.endsWith(normalizedPath)) {
      return url.toString();
    }
    url.pathname = `${trimTrailingSlashes(url.pathname)}${normalizedPath}`;
    return url.toString();
  } catch {
    const trimmedBase = trimTrailingSlashes(baseUrl);
    return `${trimmedBase}${normalizedPath}`;
  }
};

const betterAuthBaseUrl = resolveBetterAuthBaseUrl(systemConfig);
const baseURL = resolveBaseURL(
  betterAuthBaseUrl || `http://localhost:${defaultConfig.port}${defaultConfig.basePath}`,
  runtimeConfig.basePath,
);

const databaseUrl = process.env.DB_URL;
if (!databaseUrl) {
  throw new Error('DB_URL is required for Better Auth PostgreSQL storage.');
}

// Keep the Better Auth pool aligned with the main TypeORM pool so a DB
// incident cannot make Better Auth requests queue forever: pg defaults have no
// connection timeout (wait indefinitely) and a max of 10 on top of TypeORM's
// pool. Postgres-side safety valves (0 = PostgreSQL default / disabled) stop a
// hung query or idle-in-transaction session from holding a connection
// indefinitely (#1205).
const pool = new Pool({
  connectionString: databaseUrl,
  max: readPositiveIntEnv('DB_POOL_SIZE', 10),
  connectionTimeoutMillis: readTimeoutEnv('DB_CONNECTION_TIMEOUT', 60000),
  idleTimeoutMillis: readTimeoutEnv('DB_POOL_IDLE_TIMEOUT', 30000),
  statement_timeout: readTimeoutEnv('DB_STATEMENT_TIMEOUT', 0),
  idle_in_transaction_session_timeout: readTimeoutEnv('DB_IDLE_IN_TRANSACTION_TIMEOUT', 0),
});

const database = new PostgresDialect({
  pool,
});

const oidcDatabaseHooks =
  registeredSsoProviders.includes('oidc') && process.env.OIDC_CLIENT_ID
    ? createOidcSignInDatabaseHooks({
        providerId: runtimeConfig.providers.oidc.providerId,
        discoveryUrl: runtimeConfig.providers.oidc.discoveryUrl,
        clientId: process.env.OIDC_CLIENT_ID,
        loadIdentityAndAccount: async (betterAuthUserId, providerId) => {
          const [userResult, accountResult] = await Promise.all([
            pool.query<{
              id: string;
              email: string | null;
              name: string | null;
              emailVerified: boolean | null;
            }>('select id, email, name, "emailVerified" from "user" where id = $1 limit 1', [
              betterAuthUserId,
            ]),
            pool.query<{ accountId: string }>(
              'select "accountId" from "account" where "userId" = $1 and "providerId" = $2 limit 1',
              [betterAuthUserId, providerId],
            ),
          ]);
          const userRow = userResult.rows[0];
          const accountRow = accountResult.rows[0];
          if (!userRow || !accountRow?.accountId) {
            return null;
          }
          return {
            user: userRow,
            accountId: accountRow.accountId,
          };
        },
        ensureMappedUser: ensureBetterAuthMappedUser,
      })
    : undefined;

/**
 * Refusal thrown by the email-domain hooks; Better Auth's OAuth callback turns
 * its code into `?error=<code>` on the login page.
 */
export const createEmailDomainRefusal = (
  code: SsoEmailRefusalCode = EMAIL_DOMAIN_NOT_ALLOWED_CODE,
): Error =>
  new APIError('FORBIDDEN', {
    code,
    message: describeSsoEmailRefusal(code),
  });

const getAllowedEmailDomains = async () =>
  (await getBetterAuthRuntimeConfig()).allowedEmailDomains;

const emailDomainDatabaseHooks = createEmailDomainDatabaseHooks({
  getAllowedDomains: getAllowedEmailDomains,
  createRefusal: createEmailDomainRefusal,
});

const databaseHooks = mergeDatabaseHooks(emailDomainDatabaseHooks, oidcDatabaseHooks);

const validateEmailDomain = createEmailDomainUserInfoValidator(getAllowedEmailDomains);
const authOptions: BetterAuthOptions = {
  baseURL,
  database,
  session: {
    // Better Auth reads this on each getSession. disableRefresh alone still deletes expired rows.
    get deferSessionRefresh() {
      return isReadOnlyPreview();
    },
  },
  ...(databaseHooks ? { databaseHooks: databaseHooks as BetterAuthOptions['databaseHooks'] } : {}),
  user: {
    validateUserInfo: async (input) => {
      // Even verified emails must not bind a second subject via a mutable claim.
      if (
        emailClaim !== 'email' &&
        input.source.action === 'link-account' &&
        input.source.oauth?.providerId === runtimeConfig.providers.oidc.providerId
      ) {
        return { error: 'account_not_linked', errorDescription: 'OIDC account not linked' };
      }
      return validateEmailDomain(input);
    },
  },
  emailAndPassword: {
    enabled: false,
  },
  account: {
    accountLinking: {
      enabled: true,
      trustedProviders: [
        ...(runtimeConfig.providers.oidc.enabled && runtimeConfig.providers.oidc.trustEmail
          ? [runtimeConfig.providers.oidc.providerId]
          : []),
      ],
    },
  },
  plugins,
  socialProviders,
  trustedOrigins: runtimeConfig.trustedOrigins,
  logger: {
    disabled: false,
    disableColors: false,
    level: 'info',
    log: (level, message, ...args) => {
      logger.log('[better-auth]', { level, message }, ...args);
    },
  },
};

export const auth = betterAuth(authOptions);

const extractMigrationTableName = (entry: unknown): string | null => {
  if (typeof entry === 'string') {
    return entry;
  }
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  const record = entry as Record<string, unknown>;
  const candidate = record.tableName ?? record.table ?? record.name;
  return typeof candidate === 'string' ? candidate : null;
};

const resolveCurrentSchema = async (): Promise<string> => {
  try {
    const result = await pool.query<{ schema: string }>('select current_schema() as schema');
    return result.rows[0]?.schema || 'public';
  } catch {
    return 'public';
  }
};

const listExistingTables = async (schema: string, tableNames: string[]): Promise<Set<string>> => {
  if (!tableNames.length) {
    return new Set();
  }
  const result = await pool.query<{ table_name: string }>(
    'select table_name from information_schema.tables where table_schema = $1 and table_name = any($2)',
    [schema, tableNames],
  );
  return new Set(result.rows.map((row) => row.table_name));
};

const isRelationAlreadyExistsError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const message = String((error as { message?: string }).message ?? '');
  return /relation\s+".*"\s+already\s+exists/i.test(message);
};

export const ensureBetterAuthSchema = async (): Promise<void> => {
  if (!runtimeConfig.enabled) {
    return;
  }

  const { getMigrations } = await import('better-auth/db/migration');
  const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(authOptions);

  if (!toBeCreated.length && !toBeAdded.length) {
    return;
  }

  if (toBeCreated.length) {
    const tableNames = toBeCreated
      .map((entry) => extractMigrationTableName(entry))
      .filter((tableName): tableName is string => Boolean(tableName));
    if (tableNames.length === toBeCreated.length) {
      const schema = await resolveCurrentSchema();
      const existingTables = await listExistingTables(schema, tableNames);
      const allTablesExist = tableNames.every((tableName) => existingTables.has(tableName));
      if (allTablesExist && !toBeAdded.length) {
        logger.warn(
          `[better-auth] Detected existing tables in schema "${schema}"; skipping migrations.`,
        );
        return;
      }
    }
  }

  try {
    await runMigrations();
  } catch (error) {
    if (isRelationAlreadyExistsError(error)) {
      logger.warn('[better-auth] Migration skipped due to existing relations.', error);
      return;
    }
    throw error;
  }
};
export { runtimeConfig as betterAuthRuntimeConfig };
