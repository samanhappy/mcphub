import type { AuthorizationAction } from '../../services/authorization/index.js';

export const EE_RBAC_EVALUATOR_ID = 'ee-rbac';

/** Per-request memo slot holding the resolved principal role for the engine. */
export const EE_RBAC_MEMO_KEY = 'ee-rbac:principal';

export const EE_RBAC_TABLES = {
  state: 'ee_rbac_state',
  roles: 'ee_rbac_roles',
  rolePermissions: 'ee_rbac_role_permissions',
  userRoles: 'ee_rbac_user_roles',
} as const;

export const EE_RBAC_TABLE_LIST = [
  EE_RBAC_TABLES.state,
  EE_RBAC_TABLES.roles,
  EE_RBAC_TABLES.rolePermissions,
  EE_RBAC_TABLES.userRoles,
] as const;

export const EE_RBAC_SCHEMA_VERSION = 1;

export const BUILTIN_ROLE_IDS = {
  administrator: '00000000-0000-4000-9000-000000000001',
  user: '00000000-0000-4000-9000-000000000002',
} as const;

export const ADMINISTRATOR_ROLE_SLUG = 'administrator';
export const USER_ROLE_SLUG = 'user';

export const RESERVED_ROLE_SLUGS: ReadonlySet<string> = new Set([
  ADMINISTRATOR_ROLE_SLUG,
  USER_ROLE_SLUG,
]);

/**
 * Data-plane actions. A role never governs the MCP surface, so the RBAC
 * evaluator never claims these requests and the built-in legacy evaluator keeps
 * deciding them exactly as it does in Community.
 */
export const DATA_PLANE_ACTIONS: ReadonlySet<AuthorizationAction> = new Set<AuthorizationAction>([
  'server.discover',
  'server.invoke',
  'tool.discover',
  'tool.invoke',
  'prompt.discover',
  'prompt.get',
  'resource.discover',
  'resource.read',
  'skill.discover',
  'skill.read',
  'group.connect',
]);

/**
 * Self-service actions. They only ever act on the caller's own identity, the
 * handlers already enforce ownership, and the accepted design keeps them in the
 * built-in User preset rather than in the delegatable role catalog.
 */
export const SELF_SERVICE_ACTIONS: ReadonlySet<AuthorizationAction> = new Set<AuthorizationAction>([
  'credential.self.read',
  'credential.self.manage',
  'key.self.read',
  'key.self.create',
  'key.self.manage',
  'oauth.client.read',
  'oauth.client.create',
  'oauth.client.self.manage',
  'activity.read',
]);

/** Actions the RBAC evaluator never claims; the engine falls back to legacy. */
export const DELEGATED_ACTIONS: ReadonlySet<AuthorizationAction> = new Set<AuthorizationAction>([
  ...DATA_PLANE_ACTIONS,
  ...SELF_SERVICE_ACTIONS,
]);

/**
 * The fixed, system-defined permission catalog a custom role may hold. Every
 * other management action stays a protected Administrator operation and never
 * appears in the assignment UI.
 */
export const DELEGATABLE_ACTIONS: readonly AuthorizationAction[] = [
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
  // `user.read` is deliberately absent: the shared user handlers still call
  // `requireAdmin`, which reads `req.user.isAdmin` — the flag this model
  // overwrites with the value derived from the assigned role, `false` for every
  // custom role — so a delegated grant could never be exercised.
  'audit.read',
  'audit.export',
  'cost.read',
  // explicitly safe settings
  'settings.read',
  'settings.safe.manage',
  // templates (always ANDed with the target resource permission at runtime)
  'template.import',
  'template.export',
] as const;

export const DELEGATABLE_ACTION_SET: ReadonlySet<AuthorizationAction> = new Set(
  DELEGATABLE_ACTIONS,
);

/**
 * Owner-scoped management mutations. The role grants the module; the resolved
 * target still has to belong to the caller.
 */
export const OWNER_SCOPED_ACTIONS: ReadonlySet<AuthorizationAction> = new Set<AuthorizationAction>([
  'server.manage',
  'server.config.read',
  'group.manage',
  'skill.manage',
]);

/** Cross-owner tiers. They still never carry a per-resource ownership check. */
export const ALL_TIER_ACTIONS: ReadonlySet<AuthorizationAction> = new Set<AuthorizationAction>([
  'group.manage.all',
  'skill.manage.all',
]);

/**
 * Actions whose Community ownership rule treats a missing owner as the built-in
 * `admin` account (canAccessServer / canMutateSkill). Mirrored so activating the
 * RBAC model never changes who may manage an unowned resource.
 */
export const EFFECTIVE_OWNER_ACTIONS: ReadonlySet<AuthorizationAction> = new Set<AuthorizationAction>(
  ['server.manage', 'server.config.read', 'skill.manage'],
);

/**
 * Fixed permission dependencies. A role may never be granted a capability whose
 * prerequisite is missing, so `manage` can never be checked without `view` and
 * configuration writes can never be granted without configuration reads.
 */
export const PERMISSION_DEPENDENCIES: ReadonlyMap<
  AuthorizationAction,
  readonly AuthorizationAction[]
> = new Map<AuthorizationAction, readonly AuthorizationAction[]>([
  ['server.create', ['server.list']],
  ['server.config.read', ['server.list']],
  ['server.manage', ['server.list', 'server.config.read']],
  ['group.create', ['group.read']],
  ['group.manage', ['group.read']],
  ['group.manage.all', ['group.read', 'group.manage']],
  ['prompt.manage', ['prompt.list']],
  ['resource.manage', ['resource.list']],
  ['skill.create', ['skill.list']],
  ['skill.manage', ['skill.list']],
  ['skill.manage.all', ['skill.list', 'skill.manage']],
  ['audit.export', ['audit.read']],
  ['settings.safe.manage', ['settings.read']],
]);

export interface EeRoleSeed {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly permissions: readonly AuthorizationAction[];
}

const USER_PRESET_PERMISSIONS: readonly AuthorizationAction[] = [
  'server.list',
  'server.create',
  'server.manage',
  'server.config.read',
  'group.read',
  'group.create',
  'group.manage',
  'prompt.list',
  'resource.list',
  'skill.list',
  'skill.create',
  'skill.manage',
  'market.read',
  'registry.read',
  'cost.read',
  'settings.read',
  'template.import',
  'template.export',
];

export const BUILTIN_ROLE_SEEDS: readonly EeRoleSeed[] = [
  {
    id: BUILTIN_ROLE_IDS.administrator,
    slug: ADMINISTRATOR_ROLE_SLUG,
    name: 'Administrator',
    description:
      'Protected built-in role holding every management capability plus the Community administrator data-visibility and runtime trust exceptions.',
    permissions: DELEGATABLE_ACTIONS,
  },
  {
    id: BUILTIN_ROLE_IDS.user,
    slug: USER_ROLE_SLUG,
    name: 'User',
    description:
      'Protected built-in role preserving the Community self-service surface: manage your own servers, groups and skills, browse the directory, and import or export templates.',
    permissions: USER_PRESET_PERMISSIONS,
  },
] as const;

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

export interface EePrincipalRole {
  activated: boolean;
  roleId: string | null;
  roleSlug: string | null;
  roleName: string | null;
  isBuiltin: boolean;
  permissions: readonly AuthorizationAction[];
}

export const isAdministratorRole = (
  role: Pick<EeRoleRecord, 'slug' | 'isBuiltin'> | null | undefined,
): boolean => Boolean(role?.isBuiltin) && role?.slug === ADMINISTRATOR_ROLE_SLUG;

export const effectiveOwnerOf = (action: AuthorizationAction, owner?: string): string | null => {
  const trimmed = owner?.trim();
  if (EFFECTIVE_OWNER_ACTIONS.has(action)) {
    return trimmed || 'admin';
  }
  return trimmed ?? null;
};

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;

export const validateRoleSlug = (value: unknown): string => {
  if (typeof value !== 'string' || value !== value.trim() || !SLUG_PATTERN.test(value)) {
    throw new Error(
      'Role slug must be 2-63 characters of lowercase letters, digits or hyphens and start with a letter or digit',
    );
  }
  if (RESERVED_ROLE_SLUGS.has(value)) {
    throw new Error(`Role slug '${value}' is reserved for a protected built-in role`);
  }
  return value;
};

export const validateRoleName = (value: unknown): string => {
  if (typeof value !== 'string') {
    throw new Error('Role name must be a string');
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120) {
    throw new Error('Role name must be between 1 and 120 characters');
  }
  return trimmed;
};

export const validateRoleDescription = (value: unknown): string | null => {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new Error('Role description must be a string or null');
  }
  const trimmed = value.trim();
  if (trimmed.length > 500) {
    throw new Error('Role description must be at most 500 characters');
  }
  return trimmed || null;
};

/**
 * Validates a custom role permission set against the fixed catalog and its
 * fixed dependencies. Anything outside the catalog is rejected rather than
 * silently dropped so a caller never believes a protected capability was
 * granted.
 */
export const validateDelegatablePermissions = (
  permissions: unknown,
): AuthorizationAction[] => {
  if (!Array.isArray(permissions)) {
    throw new Error('Role permissions must be an array');
  }
  const result: AuthorizationAction[] = [];
  const seen = new Set<string>();
  for (const entry of permissions) {
    if (typeof entry !== 'string' || !entry.trim() || entry !== entry.trim()) {
      throw new Error(`Invalid permission action '${String(entry)}'`);
    }
    if (!DELEGATABLE_ACTION_SET.has(entry as AuthorizationAction)) {
      throw new Error(
        `Permission '${entry}' is not delegatable; it stays a protected Administrator operation`,
      );
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      result.push(entry as AuthorizationAction);
    }
  }
  assertPermissionDependencies(result);
  return result;
};

export const assertPermissionDependencies = (
  permissions: readonly AuthorizationAction[],
): void => {
  const granted = new Set<string>(permissions);
  for (const action of permissions) {
    const dependencies = PERMISSION_DEPENDENCIES.get(action);
    if (!dependencies) {
      continue;
    }
    for (const dependency of dependencies) {
      if (!granted.has(dependency)) {
        throw new Error(`Permission '${action}' requires '${dependency}'`);
      }
    }
  }
};

export interface PermissionModule {
  readonly id: string;
  readonly actions: readonly AuthorizationAction[];
}

/** Menu-aligned grouping used by the dashboard permission matrix. */
export const PERMISSION_MODULES: readonly PermissionModule[] = [
  { id: 'servers', actions: ['server.list', 'server.create', 'server.manage', 'server.config.read'] },
  { id: 'groups', actions: ['group.read', 'group.create', 'group.manage', 'group.manage.all'] },
  { id: 'prompts', actions: ['prompt.list', 'prompt.manage'] },
  { id: 'resources', actions: ['resource.list', 'resource.manage'] },
  { id: 'skills', actions: ['skill.list', 'skill.create', 'skill.manage', 'skill.manage.all'] },
  { id: 'market', actions: ['market.read', 'registry.read'] },
  { id: 'audit', actions: ['audit.read', 'audit.export', 'cost.read'] },
  { id: 'settings', actions: ['settings.read', 'settings.safe.manage'] },
  { id: 'templates', actions: ['template.import', 'template.export'] },
] as const;
