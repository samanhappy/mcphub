import type { RoleProvider } from './types';

/** ID of the built-in provider that maps roles onto the legacy `isAdmin` flag. */
export const LEGACY_ROLE_PROVIDER_ID = 'legacy';

const providers = new Map<string, RoleProvider>();

/**
 * Registers the provider that owns roles. Throws on invalid or conflicting IDs
 * so a misconfigured deployment fails at module evaluation instead of silently
 * falling back to the built-in roles. Returns an idempotent unregister callback.
 */
export const registerRoleProvider = (provider: RoleProvider): (() => void) => {
  const id = provider?.id;
  if (typeof id !== 'string' || !id.trim() || id !== id.trim()) {
    throw new Error(
      'Role provider requires a non-empty id without leading or trailing whitespace',
    );
  }
  if (id === LEGACY_ROLE_PROVIDER_ID) {
    throw new Error(`Role provider id '${LEGACY_ROLE_PROVIDER_ID}' is reserved`);
  }
  if (providers.has(id)) {
    throw new Error(`Role provider '${id}' is already registered`);
  }
  providers.set(id, provider);

  return () => {
    if (providers.get(id) === provider) {
      providers.delete(id);
    }
  };
};

export const listRoleProviderIds = (): string[] => [...providers.keys()];

/**
 * The provider that owns roles: the single registered one, or `fallback` when
 * none is registered. Returns `null` when more than one is registered, so
 * callers fail closed instead of picking one.
 */
export const resolveRoleProvider = (fallback: RoleProvider): RoleProvider | null => {
  if (providers.size > 1) {
    return null;
  }
  const [registered] = [...providers.values()];
  return registered ?? fallback;
};

/** Test helper: removes every registered provider. */
export const resetRoleProvidersForTests = (): void => {
  providers.clear();
};
