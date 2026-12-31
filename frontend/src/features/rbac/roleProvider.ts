import {
  LEGACY_ADMIN_ROLE_ID,
  LEGACY_USER_ROLE_ID,
  createLegacyRoleProvider,
} from '../../roles/legacyProvider';
import type { RoleOption, RoleProvider, RoleSnapshot } from '../../roles/types';
import type { User } from '../../types';
import { getUserRoles, type EeUserRoles } from './api';
import {
  ADMINISTRATOR_ROLE_SLUG,
  builtinRoleNameKey,
  isLocalizedBuiltinRole,
  type EeApiResponse,
  type EeAssignmentRecord,
  type EeRoleRecord,
} from './types';

export const EE_RBAC_ROLE_PROVIDER_ID = 'ee-rbac';

/** Body field the enterprise principal middleware applies inside the user write. */
export const EE_ROLE_ID_FIELD = 'eeRoleId';

const isAdministrator = (slug: string | null, isBuiltin: boolean): boolean =>
  isBuiltin && slug === ADMINISTRATOR_ROLE_SLUG;

/**
 * The user forms and the user list render `labelKey` when it is present, so the
 * two built-in roles show the dashboard language instead of the English name
 * seeded in the database.
 */
const builtinLabelKey = (slug: string, isBuiltin: boolean): { labelKey?: string } =>
  isLocalizedBuiltinRole({ slug, isBuiltin }) ? { labelKey: builtinRoleNameKey(slug) } : {};

const fromRole = (role: EeRoleRecord): RoleOption => ({
  id: role.id,
  slug: role.slug,
  name: role.name,
  ...builtinLabelKey(role.slug, role.isBuiltin),
  isAdministrator: isAdministrator(role.slug, role.isBuiltin),
});

const fromAssignment = (assignment: EeAssignmentRecord): RoleOption | null => {
  if (assignment.roleId === null || assignment.roleSlug === null) {
    return null;
  }
  return {
    id: assignment.roleId,
    slug: assignment.roleSlug,
    name: assignment.roleName ?? assignment.roleSlug,
    ...builtinLabelKey(assignment.roleSlug, assignment.roleIsBuiltin),
    isAdministrator: isAdministrator(assignment.roleSlug, assignment.roleIsBuiltin),
  };
};

const legacyProvider = createLegacyRoleProvider();

/**
 * A deployment whose enterprise runtime never initialized answers 503
 * `unavailable`, and its principal middleware passes the request through, so
 * the legacy `isAdmin` column still decides roles there. Offering enterprise
 * roles on such a deployment would leave the user forms without a payload and
 * block user creation, so the built-in provider answers instead. Every other
 * failure still fails closed, because a running enterprise runtime must never
 * silently hand a role back to the column it replaced.
 */
const isRuntimeAbsent = (response: EeApiResponse<unknown>): boolean =>
  response.status === 503 && response.code === 'unavailable';

type UserRolesRead = { enterprise: true; data: EeUserRoles } | { enterprise: false };

const readUserRoles = async (): Promise<UserRolesRead> => {
  const response = await getUserRoles();
  if (isRuntimeAbsent(response)) {
    return { enterprise: false };
  }
  if (!response.success || !response.data) {
    // Throwing puts the shared hooks into their unavailable state, so a role can
    // never be submitted that the backend would not apply.
    throw new Error(response.message ?? 'Enterprise role options are unavailable');
  }
  return { enterprise: true, data: response.data };
};

export const createEeRbacRoleProvider = (): RoleProvider => ({
  id: EE_RBAC_ROLE_PROVIDER_ID,

  loadRoles: async (user?: User): Promise<RoleSnapshot> => {
    const read = await readUserRoles();
    if (!read.enterprise) {
      return legacyProvider.loadRoles(user);
    }
    const { roles, assignments } = read.data;
    // A new user and a user without an assignment both need an explicit choice:
    // enterprise has no default role, and an unassigned user is a state the
    // preflight reports rather than one to create silently.
    const selectedRoleId = user
      ? (assignments.find((assignment) => assignment.username === user.username)?.roleId ?? null)
      : null;
    return { roles: roles.map(fromRole), selectedRoleId };
  },

  buildRolePayload: (roleId: string) => {
    // Only a snapshot loaded without the enterprise runtime offers these ids;
    // enterprise role ids are UUIDs, so an enterprise deployment cannot reach
    // this branch and never submits the column it derives.
    if (roleId === LEGACY_ADMIN_ROLE_ID || roleId === LEGACY_USER_ROLE_ID) {
      return legacyProvider.buildRolePayload(roleId);
    }
    return { [EE_ROLE_ID_FIELD]: roleId };
  },

  getRolesForUsers: async (users: User[]) => {
    const read = await readUserRoles();
    if (!read.enterprise) {
      return legacyProvider.getRolesForUsers(users);
    }
    const { assignments } = read.data;
    const wanted = new Set(users.map((user) => user.username));
    const entries = assignments
      .filter((assignment) => wanted.has(assignment.username))
      .map((assignment) => [assignment.username, fromAssignment(assignment)] as const)
      .filter((entry): entry is [string, RoleOption] => entry[1] !== null);
    return Object.fromEntries(entries);
  },
});
