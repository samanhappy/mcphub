import { EeRbacRepository } from '../../src/features/rbac/repository.js';

const ASSIGNED_AT = new Date('2026-01-01T00:00:00.000Z');
const UPDATED_AT = new Date('2026-01-02T00:00:00.000Z');

const sql: string[] = [];

const fakeExecutor = {
  query: async (text: string) => {
    sql.push(text);
    return [
      {
        user_id: '11111111-1111-4111-8111-111111111111',
        username: 'alice',
        disabled: false,
        role_id: '22222222-2222-4222-8222-222222222222',
        role_slug: 'user',
        role_name: 'User',
        role_is_builtin: true,
        assigned_by: null,
        assigned_at: ASSIGNED_AT,
        updated_at: UPDATED_AT,
      },
      {
        user_id: '33333333-3333-4333-8333-333333333333',
        username: 'bob',
        disabled: false,
        role_id: null,
        role_slug: null,
        role_name: null,
        role_is_builtin: null,
        assigned_by: null,
        assigned_at: null,
        updated_at: null,
      },
    ];
  },
};

beforeEach(() => {
  sql.length = 0;
});

describe('EeRbacRepository.listAssignments', () => {
  it('selects every user so one without a role can still be assigned one', async () => {
    const repository = new EeRbacRepository(() => fakeExecutor);

    await repository.listAssignments();

    // Starting from `ee_rbac_user_roles` would hide users created after
    // activation, and the dashboard renders its role selectors from this list,
    // so such a user could never receive a first role.
    expect(sql[0]).toContain('FROM users u');
    expect(sql[0]).toContain('LEFT JOIN');
  });

  it('reports a user with no assignment as unassigned rather than inventing a role', async () => {
    const repository = new EeRbacRepository(() => fakeExecutor);

    const [assigned, unassigned] = await repository.listAssignments();

    expect(assigned).toMatchObject({
      username: 'alice',
      roleSlug: 'user',
      roleIsBuiltin: true,
      assignedAt: ASSIGNED_AT.toISOString(),
      updatedAt: UPDATED_AT.toISOString(),
    });
    expect(unassigned).toEqual({
      userId: '33333333-3333-4333-8333-333333333333',
      username: 'bob',
      disabled: false,
      roleId: null,
      roleSlug: null,
      roleName: null,
      roleIsBuiltin: false,
      assignedBy: null,
      assignedAt: null,
      updatedAt: null,
    });
  });
});
