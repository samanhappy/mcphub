import { jest } from '@jest/globals';

jest.mock('../../frontend/src/features/rbac/api', () => ({
  getUserRoles: jest.fn(),
}));

import { getUserRoles } from '../../frontend/src/features/rbac/api';
import {
  EE_RBAC_ROLE_PROVIDER_ID,
  EE_ROLE_ID_FIELD,
  createEeRbacRoleProvider,
} from '../../frontend/src/features/rbac/roleProvider';
import type { User } from '../../frontend/src/types';

const ADMIN_ROLE_ID = '00000000-0000-4000-9000-000000000001';
const USER_ROLE_ID = '00000000-0000-4000-9000-000000000002';
const AUDITOR_ROLE_ID = '00000000-0000-4000-9000-000000000003';

const roles = [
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
  {
    id: AUDITOR_ROLE_ID,
    slug: 'auditor',
    name: 'Auditor',
    description: null,
    isBuiltin: false,
    permissions: [],
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const assignment = (username: string, role: (typeof roles)[number] | null) => ({
  userId: `id-${username}`,
  username,
  disabled: false,
  roleId: role?.id ?? null,
  roleSlug: role?.slug ?? null,
  roleName: role?.name ?? null,
  roleIsBuiltin: role?.isBuiltin ?? false,
  assignedBy: null,
  assignedAt: null,
  updatedAt: null,
});

const respond = (data: { roles: typeof roles; assignments: ReturnType<typeof assignment>[] }) => {
  (getUserRoles as jest.MockedFunction<typeof getUserRoles>).mockResolvedValue({
    success: true,
    status: 200,
    data,
  } as never);
};

const user = (username: string): User => ({ username, isAdmin: false }) as User;

beforeEach(() => {
  (getUserRoles as jest.MockedFunction<typeof getUserRoles>).mockReset();
});

describe('enterprise RBAC role provider', () => {
  it('offers every role and marks only the built-in administrator as administrator', async () => {
    respond({ roles, assignments: [] });

    const snapshot = await createEeRbacRoleProvider().loadRoles();

    expect(snapshot.roles).toEqual([
      {
        id: ADMIN_ROLE_ID,
        slug: 'administrator',
        name: 'Administrator',
        labelKey: 'eeRbac.builtinRoles.administrator.name',
        isAdministrator: true,
      },
      {
        id: USER_ROLE_ID,
        slug: 'user',
        name: 'User',
        labelKey: 'eeRbac.builtinRoles.user.name',
        isAdministrator: false,
      },
      { id: AUDITOR_ROLE_ID, slug: 'auditor', name: 'Auditor', isAdministrator: false },
    ]);
    expect(getUserRoles).toHaveBeenCalledTimes(1);
  });

  it('selects the role already assigned to the edited user', async () => {
    respond({ roles, assignments: [assignment('bob', roles[2])] });

    const snapshot = await createEeRbacRoleProvider().loadRoles(user('bob'));

    expect(snapshot.selectedRoleId).toBe(AUDITOR_ROLE_ID);
  });

  it('leaves a new user and an unassigned user without a selection', async () => {
    respond({ roles, assignments: [assignment('bob', null)] });
    const provider = createEeRbacRoleProvider();

    expect((await provider.loadRoles()).selectedRoleId).toBeNull();
    expect((await provider.loadRoles(user('bob'))).selectedRoleId).toBeNull();
  });

  it('contributes only the enterprise role field to the user payload', () => {
    expect(createEeRbacRoleProvider().buildRolePayload(AUDITOR_ROLE_ID)).toEqual({
      [EE_ROLE_ID_FIELD]: AUDITOR_ROLE_ID,
    });
  });

  it('reports the role of every listed user in one request', async () => {
    respond({
      roles,
      assignments: [
        assignment('admin', roles[0]),
        assignment('bob', roles[2]),
        assignment('carol', null),
        assignment('dave', roles[1]),
      ],
    });

    const reported = await createEeRbacRoleProvider().getRolesForUsers([
      user('admin'),
      user('bob'),
      user('carol'),
    ]);

    expect(reported).toEqual({
      // The user list renders `labelKey` when it is present, so a built-in role
      // shows the dashboard language instead of the seeded English name.
      admin: {
        id: ADMIN_ROLE_ID,
        slug: 'administrator',
        name: 'Administrator',
        labelKey: 'eeRbac.builtinRoles.administrator.name',
        isAdministrator: true,
      },
      bob: { id: AUDITOR_ROLE_ID, slug: 'auditor', name: 'Auditor', isAdministrator: false },
    });
    expect(getUserRoles).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the role options cannot be read', async () => {
    (getUserRoles as jest.MockedFunction<typeof getUserRoles>).mockResolvedValue({
      success: false,
      status: 403,
      message: 'Forbidden',
    } as never);
    const provider = createEeRbacRoleProvider();

    await expect(provider.loadRoles()).rejects.toThrow(/Forbidden/);
    await expect(provider.getRolesForUsers([user('bob')])).rejects.toThrow(/Forbidden/);
  });

  it('offers the built-in roles when the enterprise runtime is absent', async () => {
    // A deployment whose runtime never initialized still authorizes through the
    // legacy column, so replacing its roles would block user creation.
    (getUserRoles as jest.MockedFunction<typeof getUserRoles>).mockResolvedValue({
      success: false,
      status: 503,
      code: 'unavailable',
      message: 'Enterprise RBAC storage is not available on this deployment',
    } as never);
    const provider = createEeRbacRoleProvider();

    await expect(provider.loadRoles()).resolves.toEqual({
      roles: [
        {
          id: 'admin',
          slug: 'admin',
          name: 'Administrator',
          labelKey: 'users.admin',
          isAdministrator: true,
        },
        { id: 'user', slug: 'user', name: 'User', labelKey: 'users.user', isAdministrator: false },
      ],
      selectedRoleId: 'user',
    });
    await expect(provider.loadRoles({ username: 'root', isAdmin: true } as User)).resolves.toEqual(
      expect.objectContaining({ selectedRoleId: 'admin' }),
    );
  });

  it('submits the legacy column for a role offered without the runtime', () => {
    (getUserRoles as jest.MockedFunction<typeof getUserRoles>).mockResolvedValue({
      success: false,
      status: 503,
      code: 'unavailable',
    } as never);
    const provider = createEeRbacRoleProvider();

    expect(provider.buildRolePayload('admin')).toEqual({ isAdmin: true });
    expect(provider.buildRolePayload('user')).toEqual({ isAdmin: false });
    expect(provider.buildRolePayload(AUDITOR_ROLE_ID)).toEqual({
      [EE_ROLE_ID_FIELD]: AUDITOR_ROLE_ID,
    });
  });

  it('reports the built-in role of every listed user without the runtime', async () => {
    (getUserRoles as jest.MockedFunction<typeof getUserRoles>).mockResolvedValue({
      success: false,
      status: 503,
      code: 'unavailable',
    } as never);

    const reported = await createEeRbacRoleProvider().getRolesForUsers([
      user('bob'),
      { username: 'root', isAdmin: true } as User,
    ]);

    expect(reported).toEqual({
      bob: {
        id: 'user',
        slug: 'user',
        name: 'User',
        labelKey: 'users.user',
        isAdministrator: false,
      },
      root: {
        id: 'admin',
        slug: 'admin',
        name: 'Administrator',
        labelKey: 'users.admin',
        isAdministrator: true,
      },
    });
  });

  it('still fails closed on a 503 that is not a missing runtime', async () => {
    (getUserRoles as jest.MockedFunction<typeof getUserRoles>).mockResolvedValue({
      success: false,
      status: 503,
      code: 'database-unavailable',
      message: 'Database unavailable',
    } as never);
    const provider = createEeRbacRoleProvider();

    await expect(provider.loadRoles()).rejects.toThrow(/Database unavailable/);
    await expect(provider.getRolesForUsers([user('bob')])).rejects.toThrow(/Database unavailable/);
  });

  it('uses an id that cannot collide with the built-in provider', () => {
    expect(EE_RBAC_ROLE_PROVIDER_ID).toBe('ee-rbac');
  });
});
