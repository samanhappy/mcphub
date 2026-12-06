import type { User } from '../types';
import { LEGACY_ROLE_PROVIDER_ID } from './registry';
import type { RoleOption, RoleProvider } from './types';

export const LEGACY_ADMIN_ROLE_ID = 'admin';
export const LEGACY_USER_ROLE_ID = 'user';

const LEGACY_ROLES: readonly RoleOption[] = [
  {
    id: LEGACY_ADMIN_ROLE_ID,
    slug: 'admin',
    name: 'Administrator',
    labelKey: 'users.admin',
    isAdministrator: true,
  },
  {
    id: LEGACY_USER_ROLE_ID,
    slug: 'user',
    name: 'User',
    labelKey: 'users.user',
    isAdministrator: false,
  },
];

const [LEGACY_ADMIN_ROLE, LEGACY_USER_ROLE] = LEGACY_ROLES;

/**
 * The built-in provider: two roles mapped onto the `isAdmin` column every
 * deployment already has. The role travels in the user payload as `isAdmin`,
 * so a role change costs no extra request.
 */
export const createLegacyRoleProvider = (): RoleProvider => ({
  id: LEGACY_ROLE_PROVIDER_ID,
  loadRoles: async (user?: User) => ({
    roles: [...LEGACY_ROLES],
    selectedRoleId: user
      ? user.isAdmin
        ? LEGACY_ADMIN_ROLE_ID
        : LEGACY_USER_ROLE_ID
      : LEGACY_USER_ROLE_ID,
  }),
  buildRolePayload: (roleId: string) => {
    if (roleId !== LEGACY_ADMIN_ROLE_ID && roleId !== LEGACY_USER_ROLE_ID) {
      throw new Error(`Unknown role: ${roleId}`);
    }
    return { isAdmin: roleId === LEGACY_ADMIN_ROLE_ID };
  },
  getRolesForUsers: async (users: User[]) =>
    Object.fromEntries(
      users.map((user) => [user.username, user.isAdmin ? LEGACY_ADMIN_ROLE : LEGACY_USER_ROLE]),
    ),
});
