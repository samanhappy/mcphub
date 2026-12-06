import {
  LEGACY_ROLE_PROVIDER_ID,
  listRoleProviderIds,
  registerRoleProvider,
  resetRoleProvidersForTests,
  resolveRoleProvider,
} from '../../frontend/src/roles/registry';
import {
  LEGACY_ADMIN_ROLE_ID,
  LEGACY_USER_ROLE_ID,
  createLegacyRoleProvider,
} from '../../frontend/src/roles/legacyProvider';
import type { RoleProvider } from '../../frontend/src/roles/types';

const stubProvider = (id: string): RoleProvider => ({
  id,
  loadRoles: async () => ({ roles: [], selectedRoleId: null }),
  buildRolePayload: () => ({}),
  getRolesForUsers: async () => ({}),
});

describe('role provider registry', () => {
  afterEach(() => {
    resetRoleProvidersForTests();
  });

  it('registers a provider and unregisters idempotently', () => {
    const unregister = registerRoleProvider(stubProvider('rbac'));

    expect(listRoleProviderIds()).toEqual(['rbac']);

    unregister();
    unregister();
    expect(listRoleProviderIds()).toEqual([]);
  });

  it('does not let a stale unregister callback remove a re-registered provider', () => {
    const unregisterFirst = registerRoleProvider(stubProvider('rbac'));
    unregisterFirst();
    registerRoleProvider(stubProvider('rbac'));
    unregisterFirst();

    expect(listRoleProviderIds()).toEqual(['rbac']);
  });

  it('rejects invalid, reserved and duplicate IDs', () => {
    expect(() => registerRoleProvider(stubProvider(''))).toThrow(/non-empty id/);
    expect(() => registerRoleProvider(stubProvider(' rbac'))).toThrow(/non-empty id/);
    expect(() => registerRoleProvider(stubProvider(LEGACY_ROLE_PROVIDER_ID))).toThrow(/reserved/);

    registerRoleProvider(stubProvider('rbac'));
    expect(() => registerRoleProvider(stubProvider('rbac'))).toThrow(/already registered/);

    expect(listRoleProviderIds()).toEqual(['rbac']);
  });

  it('falls back to the built-in provider when none is registered', () => {
    const fallback = stubProvider(LEGACY_ROLE_PROVIDER_ID);

    expect(resolveRoleProvider(fallback)).toBe(fallback);
  });

  it('prefers the single registered provider over the fallback', () => {
    const registered = stubProvider('rbac');
    registerRoleProvider(registered);

    expect(resolveRoleProvider(stubProvider(LEGACY_ROLE_PROVIDER_ID))).toBe(registered);
  });

  it('fails closed when more than one provider is registered', () => {
    registerRoleProvider(stubProvider('rbac'));
    registerRoleProvider(stubProvider('other'));

    expect(resolveRoleProvider(stubProvider(LEGACY_ROLE_PROVIDER_ID))).toBeNull();
  });
});

describe('legacy role provider', () => {
  const provider = createLegacyRoleProvider();

  it('offers exactly the administrator and user roles', async () => {
    const { roles } = await provider.loadRoles();

    expect(roles.map((role) => role.id)).toEqual([LEGACY_ADMIN_ROLE_ID, LEGACY_USER_ROLE_ID]);
    expect(roles.map((role) => role.isAdministrator)).toEqual([true, false]);
    expect(roles.every((role) => Boolean(role.labelKey))).toBe(true);
  });

  it('derives the selected role from the legacy isAdmin flag', async () => {
    await expect(provider.loadRoles({ username: 'a', isAdmin: true })).resolves.toMatchObject({
      selectedRoleId: LEGACY_ADMIN_ROLE_ID,
    });
    await expect(provider.loadRoles({ username: 'a', isAdmin: false })).resolves.toMatchObject({
      selectedRoleId: LEGACY_USER_ROLE_ID,
    });
  });

  it('defaults new users to the non-administrator role', async () => {
    await expect(provider.loadRoles()).resolves.toMatchObject({
      selectedRoleId: LEGACY_USER_ROLE_ID,
    });
  });

  it('carries the chosen role in the user payload as isAdmin', () => {
    expect(provider.buildRolePayload(LEGACY_ADMIN_ROLE_ID)).toEqual({ isAdmin: true });
    expect(provider.buildRolePayload(LEGACY_USER_ROLE_ID)).toEqual({ isAdmin: false });
  });

  it('rejects an unknown role', () => {
    expect(() => provider.buildRolePayload('nope')).toThrow(/Unknown role/);
  });

  it('reports the role of every listed user', async () => {
    await expect(
      provider.getRolesForUsers([
        { username: 'a', isAdmin: true },
        { username: 'b', isAdmin: false },
      ]),
    ).resolves.toEqual({
      a: expect.objectContaining({ id: LEGACY_ADMIN_ROLE_ID, isAdministrator: true }),
      b: expect.objectContaining({ id: LEGACY_USER_ROLE_ID, isAdministrator: false }),
    });
  });
});
