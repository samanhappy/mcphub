/**
 * The fixed, system-defined permission catalog a custom role may hold. It must
 * stay identical to `DELEGATABLE_ACTIONS` in `src/ee/rbac/types.ts`;
 * `tests/ee/rbacFrontendExtension.test.ts` asserts the parity. Every other
 * management action stays a protected Administrator operation and never reaches
 * this UI, so widening the union would describe permissions no role can hold.
 */
export const AUTHORIZATION_ACTIONS = [
  // servers
  'server.list',
  'server.create',
  'server.manage',
  'server.config.read',
  // MCP groups
  'group.read',
  'group.create',
  'group.manage',
  'group.manage.all',
  // builtin prompts
  'prompt.list',
  'prompt.manage',
  // builtin resources
  'resource.list',
  'resource.manage',
  // skills
  'skill.list',
  'skill.create',
  'skill.manage',
  'skill.manage.all',
  // market / directory browsing
  'market.read',
  'registry.read',
  // safe governance reads
  'audit.read',
  'audit.export',
  'cost.read',
  // explicitly safe settings
  'settings.read',
  'settings.safe.manage',
  // templates
  'template.import',
  'template.export',
] as const;

export type AuthorizationAction = (typeof AUTHORIZATION_ACTIONS)[number];

export const ADMINISTRATOR_ROLE_SLUG = 'administrator';
export const USER_ROLE_SLUG = 'user';

export interface EeApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  code?: string;
  message?: string;
  /** HTTP status preserved by the request wrapper; 0 on network failure. */
  status?: number;
}

export interface EeRoleRecord {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  isBuiltin: boolean;
  permissions: AuthorizationAction[];
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EeAssignmentRecord {
  userId: string;
  username: string;
  disabled: boolean;
  roleId: string | null;
  roleSlug: string | null;
  roleName: string | null;
  roleIsBuiltin: boolean;
  assignedBy: string | null;
  assignedAt: string | null;
  updatedAt: string | null;
}

export interface EeRbacState {
  schemaVersion: number;
  activated: boolean;
  policyRevision: string;
  activatedAt: string | null;
  activatedBy: string | null;
  updatedAt: string;
}

export interface RbacStatus {
  available: boolean;
  state: EeRbacState | null;
  administratorCount: number;
  unassignedUserCount: number;
}

export interface PermissionModule {
  id: string;
  actions: AuthorizationAction[];
}

export interface RbacCatalog {
  actions: AuthorizationAction[];
  modules: PermissionModule[];
  dependencies: Record<string, AuthorizationAction[]>;
}

export const moduleLabelKey = (moduleId: string): string => `eeRbac.modules.${moduleId}`;

/**
 * The two protected built-in roles are seeded with English names and
 * descriptions, so the table resolves them through the locale bundle instead of
 * rendering the stored text. A custom role always shows what its author typed.
 */
export const isLocalizedBuiltinRole = (
  role: Pick<EeRoleRecord, 'slug' | 'isBuiltin'>,
): boolean =>
  role.isBuiltin && (role.slug === ADMINISTRATOR_ROLE_SLUG || role.slug === USER_ROLE_SLUG);

export const builtinRoleNameKey = (slug: string): string => `eeRbac.builtinRoles.${slug}.name`;

export const builtinRoleDescriptionKey = (slug: string): string =>
  `eeRbac.builtinRoles.${slug}.description`;

export const resolveRoleName = (
  role: Pick<EeRoleRecord, 'slug' | 'isBuiltin' | 'name'>,
  t: (key: string) => string,
): string => (isLocalizedBuiltinRole(role) ? t(builtinRoleNameKey(role.slug)) : role.name);

export const resolveRoleDescription = (
  role: Pick<EeRoleRecord, 'slug' | 'isBuiltin' | 'description'>,
  t: (key: string) => string,
): string | null =>
  isLocalizedBuiltinRole(role) ? t(builtinRoleDescriptionKey(role.slug)) : role.description;

export interface PermissionModuleGroup {
  id: string;
  actions: AuthorizationAction[];
}

/**
 * Groups a role's permissions along the catalog modules, keeping the catalog
 * order and dropping modules the role does not touch. `tests/ee` asserts every
 * catalog action belongs to exactly one module, so no permission is lost here.
 */
export const groupPermissionsByModule = (
  permissions: readonly AuthorizationAction[],
  modules: readonly PermissionModule[],
): PermissionModuleGroup[] => {
  const granted = new Set<string>(permissions);
  return modules
    .map((module) => ({
      id: module.id,
      actions: module.actions.filter((action) => granted.has(action)),
    }))
    .filter((group) => group.actions.length > 0);
};

/**
 * Slug for a role copied from `slug`. The backend caps a slug at 63 characters,
 * so a long source slug is trimmed before the `-copy` suffix is appended.
 */
export const buildDuplicateSlug = (slug: string): string =>
  `${slug.slice(0, 58).replace(/-+$/, '')}-copy`;

/**
 * i18next treats `.` as a key separator, so an action such as `server.manage`
 * cannot be used as a translation key directly.
 */
export const permissionLabelKey = (action: string): string =>
  `eeRbac.actions.${action.replace(/\./g, '_')}`;

/**
 * Permissions a role holds must include every fixed prerequisite. The backend
 * rejects a payload that violates this, so the form adds prerequisites as soon
 * as a dependent permission is checked instead of failing on submit.
 */
export const withDependencies = (
  selected: ReadonlySet<AuthorizationAction>,
  dependencies: Record<string, AuthorizationAction[]>,
): Set<AuthorizationAction> => {
  const next = new Set(selected);
  const pending = [...selected];
  while (pending.length > 0) {
    const action = pending.pop() as AuthorizationAction;
    for (const dependency of dependencies[action] ?? []) {
      if (!next.has(dependency)) {
        next.add(dependency);
        pending.push(dependency);
      }
    }
  }
  return next;
};

/**
 * Permissions that would be stranded once `action` is unchecked: anything whose
 * only remaining prerequisite set includes it.
 */
export const withoutDependents = (
  selected: ReadonlySet<AuthorizationAction>,
  action: AuthorizationAction,
  dependencies: Record<string, AuthorizationAction[]>,
): Set<AuthorizationAction> => {
  const next = new Set(selected);
  next.delete(action);
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of [...next]) {
      const required = dependencies[candidate];
      if (required && required.some((dependency) => !next.has(dependency))) {
        next.delete(candidate);
        changed = true;
      }
    }
  }
  return next;
};
