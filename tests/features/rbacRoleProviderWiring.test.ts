import { jest } from '@jest/globals';

jest.mock('../../frontend/src/features/rbac/api', () => ({
  getUserRoles: jest.fn(),
}));

import {
  listRoleProviderIds,
  resetRoleProvidersForTests,
  resolveRoleProvider,
} from '../../frontend/src/roles/registry';
import { createLegacyRoleProvider } from '../../frontend/src/roles/legacyProvider';
import { EE_RBAC_ROLE_PROVIDER_ID, EE_ROLE_ID_FIELD } from '../../frontend/src/features/rbac/roleProvider';

const ROLE_ID = '00000000-0000-4000-9000-000000000003';

describe('enterprise role provider wiring', () => {
  afterEach(() => {
    resetRoleProvidersForTests();
  });

  it('replaces the built-in provider when the enterprise extension loads', async () => {
    // The extension module registers at evaluation, which is where a duplicate
    // or reserved id would throw and take the whole dashboard down.
    await import('../../frontend/src/features/extension');

    expect(listRoleProviderIds()).toEqual([EE_RBAC_ROLE_PROVIDER_ID]);
    const resolved = resolveRoleProvider(createLegacyRoleProvider());
    expect(resolved?.id).toBe(EE_RBAC_ROLE_PROVIDER_ID);
    expect(resolved?.buildRolePayload(ROLE_ID)).toEqual({ [EE_ROLE_ID_FIELD]: ROLE_ID });
  });
});
