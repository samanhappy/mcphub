import { isSsoEmailAllowed, type SsoEmailIdentity } from './ssoEmailDomain.js';

type HookFn = (data: any, ctx?: any) => unknown;
type HookPhase = { before?: HookFn; after?: HookFn };
type ModelHooks = Partial<Record<'create' | 'update' | 'delete', HookPhase>>;
export type DatabaseHookSet = Partial<Record<string, ModelHooks>>;

export interface EmailDomainHookOptions {
  /** Read on every sign-in so a Settings change applies without a restart. */
  getAllowedDomains: () => Promise<readonly string[]>;
  /**
   * Builds the error thrown to refuse a sign-in. Better Auth's OAuth callback
   * redirects an `APIError` carrying `body.code` to the error URL as
   * `?error=<code>`; injected so this module stays free of Better Auth imports.
   */
  createRefusal: () => Error;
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
 * Better Auth database hooks that refuse SSO sign-in outside the allowed
 * email domains: before a new user is created, and before a session is created
 * for an existing user whose domain is no longer allowed.
 */
export const createEmailDomainDatabaseHooks = ({
  getAllowedDomains,
  createRefusal,
}: EmailDomainHookOptions) => ({
  user: {
    create: {
      before: async (user: SsoEmailIdentity): Promise<void> => {
        if (!isSsoEmailAllowed(user, await getAllowedDomains())) throw createRefusal();
      },
    },
  },
  session: {
    create: {
      before: async (session: SessionInput, ctx?: HookContext | null): Promise<void> => {
        const allowedDomains = await getAllowedDomains();
        if (allowedDomains.length === 0) return;
        const findUserById = ctx?.context?.internalAdapter?.findUserById;
        const user =
          session.userId && findUserById ? await findUserById(session.userId) : null;
        if (!isSsoEmailAllowed(user, allowedDomains)) throw createRefusal();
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
