import {
  EMAIL_DOMAIN_NOT_ALLOWED_CODE,
  EMAIL_NOT_VERIFIED_CODE,
  getSsoEmailRefusal,
  type SsoEmailIdentity,
  type SsoEmailRefusalCode,
} from './ssoEmailDomain.js';

const REFUSAL_DESCRIPTIONS: Record<SsoEmailRefusalCode, string> = {
  [EMAIL_DOMAIN_NOT_ALLOWED_CODE]: 'Email domain is not allowed',
  [EMAIL_NOT_VERIFIED_CODE]: 'Email is not verified',
};

export const describeSsoEmailRefusal = (code: SsoEmailRefusalCode): string =>
  REFUSAL_DESCRIPTIONS[code];

type HookFn = (data: any, ctx?: any) => unknown;
type HookPhase = { before?: HookFn; after?: HookFn };
type ModelHooks = Partial<Record<'create' | 'update' | 'delete', HookPhase>>;
export type DatabaseHookSet = Partial<Record<string, ModelHooks>>;

export interface EmailDomainHookOptions {
  /** Read on every sign-in so a Settings change applies without a restart. */
  getAllowedDomains: () => Promise<readonly string[]>;
  /**
   * Builds the error thrown to refuse a sign-in for the given reason. Better
   * Auth's OAuth callback redirects an `APIError` carrying `body.code` to the
   * error URL as `?error=<code>`; injected so this module stays free of Better
   * Auth imports.
   */
  createRefusal: (code: SsoEmailRefusalCode) => Error;
}

interface SessionInput {
  userId?: string;
}

interface HookContext {
  context?: {
    internalAdapter?: {
      findUserById?: (userId: string) => Promise<SsoEmailIdentity | null>;
    };
  };
}

/**
 * Better Auth `user.validateUserInfo` gate. Better Auth runs it with the
 * identity the provider asserted on this callback (not the stored row) when it
 * creates a user, links an account, and signs an existing OAuth user in again,
 * so an account whose provider email left the allowed domains is refused. The
 * returned error code reaches the login page as `?error=<code>`: an unverified
 * email in an allowed domain gets its own code so the page can ask the user to
 * verify it instead of switching accounts.
 */
export const createEmailDomainUserInfoValidator =
  (getAllowedDomains: () => Promise<readonly string[]>) =>
  async ({
    user,
  }: {
    user: { email?: unknown; emailVerified?: unknown };
  }): Promise<{ error: string; errorDescription: string } | undefined> => {
    const identity: SsoEmailIdentity = {
      email: typeof user.email === 'string' ? user.email : null,
      // Some OIDC issuers send email_verified as the string "true"
      emailVerified: user.emailVerified === true || user.emailVerified === 'true',
    };
    const refusal = getSsoEmailRefusal(identity, await getAllowedDomains());
    if (refusal === null) return undefined;
    return { error: refusal, errorDescription: describeSsoEmailRefusal(refusal) };
  };

/**
 * Better Auth database hook that refuses a session for a stored user outside
 * the allowed email domains: a backstop for session creation that does not go
 * through `validateUserInfo`.
 */
export const createEmailDomainDatabaseHooks = ({
  getAllowedDomains,
  createRefusal,
}: EmailDomainHookOptions) => ({
  session: {
    create: {
      before: async (session: SessionInput, ctx?: HookContext | null): Promise<void> => {
        const allowedDomains = await getAllowedDomains();
        if (allowedDomains.length === 0) return;
        const findUserById = ctx?.context?.internalAdapter?.findUserById;
        const user =
          session.userId && findUserById ? await findUserById(session.userId) : null;
        const refusal = getSsoEmailRefusal(user, allowedDomains);
        if (refusal !== null) throw createRefusal(refusal);
      },
    },
  },
});

const chainBefore =
  (hooks: HookFn[]): HookFn =>
  async (data, ctx) => {
    let current = data;
    let changed: Record<string, unknown> | undefined;
    for (const hook of hooks) {
      const result = await hook(current, ctx);
      if (result === false) return false;
      if (result && typeof result === 'object' && 'data' in result) {
        changed = { ...changed, ...(result as { data: Record<string, unknown> }).data };
        current = { ...current, ...changed };
      }
    }
    return changed ? { data: changed } : undefined;
  };

const chainAfter =
  (hooks: HookFn[]): HookFn =>
  async (data, ctx) => {
    for (const hook of hooks) await hook(data, ctx);
  };

/**
 * Combines Better Auth `databaseHooks` sets: `before` hooks run in order and
 * the first `false` aborts; thrown errors propagate unchanged.
 */
export const mergeDatabaseHooks = (
  ...sets: Array<DatabaseHookSet | undefined>
): DatabaseHookSet | undefined => {
  const present = sets.filter((set): set is DatabaseHookSet => Boolean(set));
  if (present.length === 0) return undefined;

  const collected: Record<string, Record<string, { before: HookFn[]; after: HookFn[] }>> = {};
  for (const set of present) {
    for (const [model, modelHooks] of Object.entries(set)) {
      for (const [operation, phase] of Object.entries(modelHooks ?? {})) {
        const slot = ((collected[model] ??= {})[operation] ??= { before: [], after: [] });
        if (phase?.before) slot.before.push(phase.before);
        if (phase?.after) slot.after.push(phase.after);
      }
    }
  }

  const merged: DatabaseHookSet = {};
  for (const [model, operations] of Object.entries(collected)) {
    const modelHooks: ModelHooks = {};
    for (const [operation, { before, after }] of Object.entries(operations)) {
      modelHooks[operation as keyof ModelHooks] = {
        ...(before.length ? { before: chainBefore(before) } : {}),
        ...(after.length ? { after: chainAfter(after) } : {}),
      };
    }
    merged[model] = modelHooks;
  }
  return merged;
};
