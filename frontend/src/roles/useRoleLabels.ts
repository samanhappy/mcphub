import { useEffect, useState } from 'react';
import type { User } from '../types';
import { createLegacyRoleProvider } from './legacyProvider';
import { resolveRoleProvider } from './registry';
import type { RoleOption } from './types';

const legacyRoleProvider = createLegacyRoleProvider();

export type RoleLabelsState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'ready'; roles: Record<string, RoleOption> };

/**
 * The role of every listed user, from the active provider, in one call.
 *
 * The state is `unavailable` whenever the provider cannot be resolved or fails,
 * and callers then show no role instead of falling back to a column the
 * provider does not own.
 */
export const useRoleLabels = (users: User[]): RoleLabelsState => {
  const [state, setState] = useState<RoleLabelsState>({ status: 'loading' });

  useEffect(() => {
    const provider = resolveRoleProvider(legacyRoleProvider);
    if (!provider) {
      setState({ status: 'unavailable' });
      return;
    }
    // An empty list has no roles to report, and leaving the state untouched
    // keeps the table from rendering a row whose role is not resolved yet.
    if (users.length === 0) {
      return;
    }

    let active = true;
    (async () => {
      try {
        const roles = await provider.getRolesForUsers(users);
        if (active) {
          setState({ status: 'ready', roles });
        }
      } catch {
        if (active) {
          setState({ status: 'unavailable' });
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [users]);

  return state;
};
