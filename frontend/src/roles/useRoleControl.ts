import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from '../types';
import { createLegacyRoleProvider } from './legacyProvider';
import { resolveRoleProvider } from './registry';
import type { RoleOption } from './types';

const legacyRoleProvider = createLegacyRoleProvider();

export type RoleControlState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | {
      status: 'ready';
      roles: RoleOption[];
      selectedRoleId: string | null;
    };

/**
 * Loads the roles the active provider offers and tracks the operator's choice.
 *
 * The state is `unavailable` whenever the provider cannot be resolved or fails,
 * and `rolePayload` is then `null`, so a broken or ambiguous provider can never
 * silently change a role. The payload is merged into the user request, so
 * choosing a role costs no extra call.
 */
export const useRoleControl = (user?: User) => {
  const [state, setState] = useState<RoleControlState>({ status: 'loading' });
  const username = user?.username;
  // Reloading roles on every new `user` object would restart the request loop,
  // so the effect keys on the username and reads the user through a ref.
  const userRef = useRef(user);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    const provider = resolveRoleProvider(legacyRoleProvider);
    if (!provider) {
      setState({ status: 'unavailable' });
      return;
    }

    let active = true;
    (async () => {
      try {
        const snapshot = await provider.loadRoles(userRef.current);
        if (!active) {
          return;
        }
        const { roles, selectedRoleId } = snapshot;
        // A current role the provider cannot offer means the control cannot
        // represent reality, so refuse to render an editable choice.
        if (selectedRoleId !== null && !roles.some((role) => role.id === selectedRoleId)) {
          setState({ status: 'unavailable' });
          return;
        }
        setState({ status: 'ready', roles, selectedRoleId });
      } catch {
        if (active) {
          setState({ status: 'unavailable' });
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [username]);

  const selectRole = useCallback((roleId: string) => {
    setState((previous) =>
      previous.status === 'ready' ? { ...previous, selectedRoleId: roleId } : previous,
    );
  }, []);

  const selectedRole =
    state.status === 'ready'
      ? state.roles.find((role) => role.id === state.selectedRoleId)
      : undefined;

  const provider = resolveRoleProvider(legacyRoleProvider);
  const rolePayload =
    provider && state.status === 'ready' && state.selectedRoleId !== null
      ? provider.buildRolePayload(state.selectedRoleId)
      : null;

  return {
    state,
    selectedRole,
    rolePayload,
    selectRole,
  };
};
