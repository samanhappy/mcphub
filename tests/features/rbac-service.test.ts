import {
  BUILTIN_ROLE_IDS,
  EeRbacError,
  EeRbacService,
  type EeAssignmentRecord,
  type EeRbacRepository,
  type EeRbacState,
  type EeRoleRecord,
  type SqlQueryExecutor,
} from '../../src/features/rbac/index.js';
import type { AuthorizationAction } from '../../src/services/authorization/index.js';

const ADMIN_ROLE_ID = BUILTIN_ROLE_IDS.administrator;
const USER_ROLE_ID = BUILTIN_ROLE_IDS.user;

interface FakeUser {
  id: string;
  username: string;
  disabled: boolean;
  isAdmin: boolean;
}

interface FakeState {
  state: EeRbacState | null;
  roles: EeRoleRecord[];
  permissions: Map<string, AuthorizationAction[]>;
  assignments: Map<string, { roleId: string; assignedBy: string | null }>;
  users: FakeUser[];
  revision: number;
  lockDepth: number;
  maxConcurrentTransactions: number;
}

const USER_ADMIN = '11111111-1111-4111-8111-111111111111';
const USER_BOB = '22222222-2222-4222-8222-222222222222';
const USER_MISSING = '33333333-3333-4333-8333-333333333333';

const executor = { query: async () => [] } as unknown as SqlQueryExecutor;

const cloneRole = (role: EeRoleRecord): EeRoleRecord => ({
  ...role,
  permissions: [...role.permissions],
});

const buildRepository = (state: FakeState): EeRbacRepository => {
  const repository = {
    async getState() {
      return state.state ? { ...state.state } : null;
    },
    async listRoles() {
      return state.roles.map(cloneRole);
    },
    async getRoleById(roleId: string) {
      const role = state.roles.find((entry) => entry.id === roleId);
      return role ? cloneRole(role) : null;
    },
    async getRoleBySlug(slug: string) {
      const role = state.roles.find((entry) => entry.slug === slug);
      return role ? cloneRole(role) : null;
    },
    async insertRole(
      input: { id: string; slug: string; name: string; description: string | null; createdBy: string | null },
      permissions: readonly AuthorizationAction[],
    ) {
      state.roles.push({
        id: input.id,
        slug: input.slug,
        name: input.name,
        description: input.description,
        isBuiltin: false,
        permissions: [...permissions],
        createdBy: input.createdBy,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    },
    async updateRole(roleId: string, input: { name: string; description: string | null }) {
      const role = state.roles.find((entry) => entry.id === roleId);
      if (role) {
        role.name = input.name;
        role.description = input.description;
      }
    },
    async replaceRolePermissions(roleId: string, permissions: readonly AuthorizationAction[]) {
      const role = state.roles.find((entry) => entry.id === roleId);
      if (role) {
        role.permissions = [...permissions];
      }
    },
    async deleteRole(roleId: string) {
      state.roles = state.roles.filter((entry) => entry.id !== roleId);
    },
    async listAssignments(): Promise<EeAssignmentRecord[]> {
      return [...state.assignments.entries()].map(([userId, assignment]) => {
        const user = state.users.find((entry) => entry.id === userId)!;
        const role = state.roles.find((entry) => entry.id === assignment.roleId)!;
        return {
          userId,
          username: user.username,
          disabled: user.disabled,
          roleId: role.id,
          roleSlug: role.slug,
          roleName: role.name,
          roleIsBuiltin: role.isBuiltin,
          assignedBy: assignment.assignedBy,
          assignedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        };
      });
    },
    async listUnassignedUsers() {
      return state.users
        .filter((user) => !state.assignments.has(user.id))
        .map((user) => ({ id: user.id, username: user.username, isAdmin: user.isAdmin }));
    },
    async getAssignmentForUser(userId: string) {
      const assignment = state.assignments.get(userId);
      if (!assignment) {
        return null;
      }
      const role = state.roles.find((entry) => entry.id === assignment.roleId)!;
      return { userId, roleId: assignment.roleId, roleSlug: role.slug };
    },
    async upsertAssignment(input: { userId: string; roleId: string; assignedBy: string | null }) {
      state.assignments.set(input.userId, {
        roleId: input.roleId,
        assignedBy: input.assignedBy,
      });
    },
    async setUserAdminFlag(userId: string, isAdmin: boolean) {
      const user = state.users.find((entry) => entry.id === userId);
      if (user) {
        user.isAdmin = isAdmin;
      }
    },
    async countEnabledAdministrators(options: { excludeUserId?: string } = {}) {
      let total = 0;
      for (const [userId, assignment] of state.assignments.entries()) {
        if (options.excludeUserId && userId === options.excludeUserId) {
          continue;
        }
        const role = state.roles.find((entry) => entry.id === assignment.roleId);
        const user = state.users.find((entry) => entry.id === userId);
        if (role?.isBuiltin && role.slug === 'administrator' && user && !user.disabled) {
          total += 1;
        }
      }
      return total;
    },
    async bumpPolicyRevision() {
      state.revision += 1;
      if (state.state) {
        state.state = { ...state.state, policyRevision: String(state.revision) };
      }
      return String(state.revision);
    },
    async setActivated(input: { activated: boolean; activatedBy: string | null }) {
      if (state.state) {
        state.state = {
          ...state.state,
          activated: input.activated,
          activatedBy: input.activatedBy,
        };
      }
    },
    async findUserIdByUsername(username: string) {
      return state.users.find((user) => user.username === username)?.id ?? null;
    },
    async getUserById(userId: string) {
      const user = state.users.find((entry) => entry.id === userId);
      return user ? { id: user.id, username: user.username, disabled: user.disabled } : null;
    },
    async resolvePrincipalRole() {
      return null;
    },
  };
  return repository as unknown as EeRbacRepository;
};

const buildState = (overrides: Partial<FakeState> = {}): FakeState => ({
  state: {
    schemaVersion: 1,
    activated: false,
    policyRevision: '0',
    activatedAt: null,
    activatedBy: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  roles: [
    {
      id: ADMIN_ROLE_ID,
      slug: 'administrator',
      name: 'Administrator',
      description: null,
      isBuiltin: true,
      permissions: [],
      createdBy: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: USER_ROLE_ID,
      slug: 'user',
      name: 'User',
      description: null,
      isBuiltin: true,
      permissions: [],
      createdBy: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  permissions: new Map(),
  assignments: new Map(),
  users: [
    { id: USER_ADMIN, username: 'admin', disabled: false, isAdmin: true },
    { id: USER_BOB, username: 'bob', disabled: false, isAdmin: false },
  ],
  revision: 0,
  lockDepth: 0,
  maxConcurrentTransactions: 0,
  ...overrides,
});

const buildService = (state: FakeState): EeRbacService =>
  new EeRbacService({
    repository: buildRepository(state),
    runInTransaction: async (work) => {
      state.lockDepth += 1;
      state.maxConcurrentTransactions = Math.max(
        state.maxConcurrentTransactions,
        state.lockDepth,
      );
      try {
        return await work(executor);
      } finally {
        state.lockDepth -= 1;
      }
    },
  });

describe('RBAC service', () => {
  describe('preflight and activation', () => {
    it('reports a missing version marker row', async () => {
      const state = buildState({ state: null });
      const result = await buildService(state).runPreflight();
      expect(result.ok).toBe(false);
      expect(result.issues.map((issue) => issue.code)).toContain('state-missing');
    });

    it('plans a one-time initialization from the legacy isAdmin column', async () => {
      const state = buildState();
      const result = await buildService(state).runPreflight();
      expect(result.ok).toBe(true);
      expect(result.usersToInitialize).toEqual([
        { id: USER_ADMIN, username: 'admin', targetRoleSlug: 'administrator' },
        { id: USER_BOB, username: 'bob', targetRoleSlug: 'user' },
      ]);
    });

    it('refuses activation when no enabled Administrator would remain', async () => {
      const state = buildState({
        users: [{ id: USER_BOB, username: 'bob', disabled: false, isAdmin: false }],
      });
      const result = await buildService(state).runPreflight();
      expect(result.ok).toBe(false);
      expect(result.issues.map((issue) => issue.code)).toContain('no-administrator');
      // Startup turns a refused preflight into a boot failure, so activation
      // must not have written anything on the way out.
      await expect(buildService(state).activate()).rejects.toMatchObject({
        status: 409,
        code: 'preflight-failed',
      });
      expect(state.state?.activated).toBe(false);
      expect(state.assignments.size).toBe(0);
    });

    it('initializes assignments, syncs the derived column and activates', async () => {
      const state = buildState();
      const status = await buildService(state).activate();
      expect(status.state?.activated).toBe(true);
      expect(state.assignments.get(USER_ADMIN)?.roleId).toBe(ADMIN_ROLE_ID);
      expect(state.assignments.get(USER_BOB)?.roleId).toBe(USER_ROLE_ID);
      expect(state.users.find((user) => user.id === USER_ADMIN)?.isAdmin).toBe(true);
      expect(state.users.find((user) => user.id === USER_BOB)?.isAdmin).toBe(false);
      expect(state.state?.policyRevision).toBe('1');
    });

    it('exposes no way to turn the model off again', () => {
      // Activation is a one-way door: a deactivated state would hand every
      // management action back to the Community evaluator.
      expect((buildService(buildState()) as unknown as Record<string, unknown>).deactivate).toBe(
        undefined,
      );
    });
  });

  describe('custom role lifecycle', () => {
    it('rejects a permission outside the delegatable catalog', async () => {
      const service = buildService(buildState());
      await expect(
        service.createRole({ slug: 'ops', name: 'Ops', permissions: ['user.manage'] }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid-role' });
    });

    it('rejects a permission whose fixed dependency is missing', async () => {
      const service = buildService(buildState());
      await expect(
        service.createRole({ slug: 'ops', name: 'Ops', permissions: ['server.manage'] }),
      ).rejects.toThrow(/requires 'server.list'/);
      await expect(
        service.createRole({
          slug: 'ops',
          name: 'Ops',
          permissions: ['server.list', 'server.manage'],
        }),
      ).rejects.toThrow(/requires 'server.config.read'/);
      await expect(
        service.createRole({
          slug: 'ops',
          name: 'Ops',
          permissions: ['group.read', 'group.manage.all'],
        }),
      ).rejects.toThrow(/requires 'group.manage'/);
    });

    it('rejects a reserved built-in slug', async () => {
      const service = buildService(buildState());
      await expect(
        service.createRole({ slug: 'administrator', name: 'Ops', permissions: [] }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid-role' });
    });

    it('creates a valid custom role and rejects a duplicate slug', async () => {
      const state = buildState();
      const service = buildService(state);
      const created = await service.createRole({
        slug: 'ops',
        name: 'Ops',
        description: 'Operations',
        permissions: ['server.list', 'server.config.read', 'server.manage'],
      });
      expect(created).toMatchObject({ slug: 'ops', isBuiltin: false });
      expect(created.permissions).toEqual(['server.list', 'server.config.read', 'server.manage']);
      await expect(
        service.createRole({ slug: 'ops', name: 'Other', permissions: [] }),
      ).rejects.toMatchObject({ status: 409, code: 'role-slug-taken' });
    });

    it('refuses to modify or delete a protected built-in role', async () => {
      const service = buildService(buildState());
      await expect(service.updateRole(ADMIN_ROLE_ID, { name: 'Root' })).rejects.toMatchObject({
        status: 409,
        code: 'builtin-role-protected',
      });
      await expect(service.deleteRole(USER_ROLE_ID)).rejects.toMatchObject({
        status: 409,
        code: 'builtin-role-protected',
      });
    });

    it('refuses to delete a role that is still assigned', async () => {
      const state = buildState();
      const service = buildService(state);
      const created = await service.createRole({ slug: 'ops', name: 'Ops', permissions: [] });
      await service.assignRole(USER_BOB, created.id);
      await expect(service.deleteRole(created.id)).rejects.toMatchObject({
        status: 409,
        code: 'role-in-use',
      });
    });

    it('rejects a non-UUID identifier', async () => {
      const service = buildService(buildState());
      await expect(service.deleteRole('not-a-uuid')).rejects.toMatchObject({
        status: 400,
        code: 'invalid-id',
      });
    });
  });

  describe('single assignment and the last-Administrator invariant', () => {
    it('assigns exactly one role and derives the isAdmin column', async () => {
      const state = buildState();
      const service = buildService(state);
      await service.activate();
      const assignment = await service.assignRole(USER_BOB, ADMIN_ROLE_ID);
      expect(assignment).toMatchObject({ userId: USER_BOB, roleSlug: 'administrator' });
      expect(state.users.find((user) => user.id === USER_BOB)?.isAdmin).toBe(true);
      expect(state.assignments.size).toBe(2);
    });

    it('refuses to demote the last enabled Administrator', async () => {
      const state = buildState();
      const service = buildService(state);
      await service.activate();
      await expect(service.assignRole(USER_ADMIN, USER_ROLE_ID)).rejects.toMatchObject({
        status: 409,
        code: 'last-administrator',
      });
      expect(state.assignments.get(USER_ADMIN)?.roleId).toBe(ADMIN_ROLE_ID);
    });

    it('allows a demotion while another enabled Administrator remains', async () => {
      const state = buildState();
      const service = buildService(state);
      await service.activate();
      await service.assignRole(USER_BOB, ADMIN_ROLE_ID);
      await service.assignRole(USER_ADMIN, USER_ROLE_ID);
      expect(state.assignments.get(USER_ADMIN)?.roleId).toBe(USER_ROLE_ID);
      expect(state.users.find((user) => user.id === USER_ADMIN)?.isAdmin).toBe(false);
    });

    it('ignores a disabled Administrator when counting survivors', async () => {
      const state = buildState();
      const service = buildService(state);
      await service.activate();
      await service.assignRole(USER_BOB, ADMIN_ROLE_ID);
      state.users.find((user) => user.id === USER_BOB)!.disabled = true;
      await expect(service.assignRole(USER_ADMIN, USER_ROLE_ID)).rejects.toMatchObject({
        status: 409,
        code: 'last-administrator',
      });
    });

    it('serializes every mutation through one transaction at a time', async () => {
      const state = buildState();
      const service = buildService(state);
      await service.activate();
      await service.createRole({ slug: 'ops', name: 'Ops', permissions: [] });
      expect(state.maxConcurrentTransactions).toBe(1);
    });

    it('refuses to disable or delete the last enabled Administrator', async () => {
      const state = buildState();
      const service = buildService(state);
      await service.activate();
      await expect(service.assertNotLastAdministrator(USER_ADMIN, executor)).rejects.toMatchObject({
        status: 409,
        code: 'last-administrator',
      });
      await expect(service.assertNotLastAdministrator(USER_BOB, executor)).resolves.toBeUndefined();
    });

    it('reports a missing user or role', async () => {
      const state = buildState();
      const service = buildService(state);
      await expect(service.assignRole(USER_MISSING, ADMIN_ROLE_ID)).rejects.toMatchObject({
        status: 404,
        code: 'user-not-found',
      });
      await expect(
        service.assignRole(USER_BOB, '99999999-9999-4999-8999-999999999999'),
      ).rejects.toMatchObject({ status: 404, code: 'role-not-found' });
    });
  });

  it('exposes a typed error', () => {
    const error = new EeRbacError(409, 'code', 'message');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('EeRbacError');
  });
});
