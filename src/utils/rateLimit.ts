import rateLimit from 'express-rate-limit';
import type { Request, Response } from 'express';
import dotenv from 'dotenv';
import { logger } from './logger.js';

// Self-contained so the limits below do not depend on this module being
// evaluated after src/config, which also loads the environment.
dotenv.config({ quiet: true });

const isTestEnv =
  process.env.NODE_ENV === 'test' ||
  process.env.JEST_WORKER_ID !== undefined ||
  process.env.VITEST_WORKER_ID !== undefined;

/**
 * Reads a positive integer from the environment, falling back to the built-in
 * default when the variable is unset, empty, or not a positive integer. Every
 * limit below keeps its previous value when the variable is absent, so this is
 * opt-in for operators who need different thresholds.
 */
const envInt = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    logger.warn(
      `Ignoring invalid ${name}="${raw}"; expected a positive integer. Using ${fallback}.`,
    );
    return fallback;
  }

  return parsed;
};

/**
 * Reads a request cap, additionally accepting `0` or `off` to mean "no limit".
 *
 * The value cannot simply be forwarded to express-rate-limit: since v7 a `limit`
 * of 0 rejects every request instead of disabling the limiter, so an operator
 * reaching for "unlimited" would lock themselves out completely. Disabling is
 * expressed through `skip` instead.
 */
const envLimit = (name: string, fallback: number): number | typeof UNLIMITED => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }

  const normalized = raw.trim().toLowerCase();
  if (normalized === '0' || normalized === 'off' || normalized === 'unlimited') {
    logger.warn(
      `Rate limiting disabled by ${name}="${raw}". Requests to these routes are no longer capped; only do this where the deployment is protected by other means.`,
    );
    return UNLIMITED;
  }

  return envInt(name, fallback);
};

const UNLIMITED = Symbol('unlimited');

const MINUTES_15 = 15 * 60 * 1000;
const MINUTE_1 = 60 * 1000;

export const createStandardRateLimiter = (options: {
  windowMs: number;
  max: number | typeof UNLIMITED;
  skipSuccessfulRequests?: boolean;
  skip?: (request: Request, response: Response) => boolean | Promise<boolean>;
}) => {
  const { max, skip, ...rest } = options;

  return rateLimit({
    ...rest,
    // Kept positive so the middleware never blocks; `skip` is what disables it.
    max: max === UNLIMITED ? Number.MAX_SAFE_INTEGER : max,
    standardHeaders: true,
    legacyHeaders: false,
    // A caller-provided `skip` (e.g. path exemptions) is combined with the
    // built-in test/unlimited skips.
    skip: (request, response) =>
      isTestEnv || max === UNLIMITED || (skip !== undefined && skip(request, response)),
    // The rest of the API answers with JSON; without this the 429 body is bare
    // text, so clients that parse the response as JSON lose the error entirely.
    message: { success: false, message: 'Too many requests, please try again later.' },
  });
};

export const templateRateLimiter = createStandardRateLimiter({
  windowMs: envInt('TEMPLATE_RATE_LIMIT_WINDOW_MS', MINUTES_15),
  max: envLimit('TEMPLATE_RATE_LIMIT_MAX', 200),
});

export const authenticatedRouteRateLimiter = createStandardRateLimiter({
  windowMs: envInt('API_RATE_LIMIT_WINDOW_MS', MINUTES_15),
  max: envLimit('API_RATE_LIMIT_MAX', 600),
});

// Rate-limit gate mounted ahead of the shared `/api` authorization middleware
// in src/middlewares/index.ts. Without it, failed-auth requests answer 401
// before any route-level limiter runs, leaving the auth check itself uncapped
// and brute-forceable (CodeQL js/missing-rate-limiting). It shares the
// authenticated-route budget (API_RATE_LIMIT_MAX) and skips the public auth
// routes that carry their own limiters (login, register, better-auth), so those
// keep using their dedicated budgets instead of consuming the shared one.
export const apiAuthGateRateLimiter = createStandardRateLimiter({
  windowMs: envInt('API_RATE_LIMIT_WINDOW_MS', MINUTES_15),
  max: envLimit('API_RATE_LIMIT_MAX', 600),
  skip: async (req) => {
    const { getBetterAuthRuntimeConfig, isApiAuthExemptPath } = await import(
      '../services/betterAuthConfig.js'
    );
    const betterAuthConfig = await getBetterAuthRuntimeConfig();
    return isApiAuthExemptPath(req.path, betterAuthConfig);
  },
});

export const hostedInternalEventRateLimiter = createStandardRateLimiter({
  windowMs: envInt('HOSTED_EVENT_RATE_LIMIT_WINDOW_MS', MINUTE_1),
  max: envLimit('HOSTED_EVENT_RATE_LIMIT_MAX', 600),
});

export const mcpConnectionRateLimiter = createStandardRateLimiter({
  windowMs: envInt('MCP_RATE_LIMIT_WINDOW_MS', MINUTE_1),
  max: envLimit('MCP_RATE_LIMIT_MAX', 480),
});

export const mcpEventDeliveryRateLimiter = createStandardRateLimiter({
  windowMs: MINUTE_1,
  max: 600,
});

// Staged downloads are one-time tokens fetched by MCP clients; they must not
// consume the MCP connection budget (a burst of downloads would then throttle
// tool calls) nor be unlimited.
export const stagingDownloadRateLimiter = createStandardRateLimiter({
  windowMs: envInt('STAGING_DOWNLOAD_RATE_LIMIT_WINDOW_MS', MINUTE_1),
  max: envLimit('STAGING_DOWNLOAD_RATE_LIMIT_MAX', 120),
});

export const authAttemptRateLimiter = createStandardRateLimiter({
  windowMs: envInt('AUTH_RATE_LIMIT_WINDOW_MS', MINUTES_15),
  max: envLimit('AUTH_RATE_LIMIT_MAX', 20),
  // Brute-force protection is about failed credentials. Counting successful
  // logins adds no protection but locks out legitimate clients that hold no
  // session -- API consumers and service accounts re-authenticate on every
  // token expiry, and a burst of concurrent renewals exhausts the window.
  skipSuccessfulRequests: true,
});

// /auth/register creates an account on success, so this
// limiter deliberately counts every request -- successes are the thing being
// capped. It is separate from the login limiter so the two cannot exhaust each
// other's budget.
export const authRegistrationRateLimiter = createStandardRateLimiter({
  windowMs: envInt('REGISTER_RATE_LIMIT_WINDOW_MS', MINUTES_15),
  max: envLimit('REGISTER_RATE_LIMIT_MAX', 20),
});

// Public passkey sign-in challenges are issued before any credential is checked,
// so every request counts. Verification attempts use the login limiter instead.
export const passkeyChallengeRateLimiter = createStandardRateLimiter({
  windowMs: envInt('PASSKEY_RATE_LIMIT_WINDOW_MS', MINUTES_15),
  max: envLimit('PASSKEY_RATE_LIMIT_MAX', 100),
});

export const spaPageRateLimiter = createStandardRateLimiter({
  windowMs: envInt('SPA_RATE_LIMIT_WINDOW_MS', MINUTE_1),
  max: envLimit('SPA_RATE_LIMIT_MAX', 600),
});
