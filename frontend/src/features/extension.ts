import React from 'react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import {
  registerFrontendExtension,
  type FrontendExtension,
} from '../extensions/registry';
import { registerRoleProvider } from '../roles/registry';
import { canPerform, type CapabilityMap } from '../services/capabilityService';
import type { NavigationUser } from '../utils/navigationPermissions';
import { EE_IDENTITY_LOCALES } from './identity/locales';
import { EE_FEDERATION_LOCALES } from './identityFederation/locales';
import { EE_OIDC_GROUP_MAPPING_LOCALES } from './oidcGroupMapping/locales';
import { EE_RBAC_LOCALES } from './rbac/locales';
import { createEeRbacRoleProvider } from './rbac/roleProvider';

const RbacPage = React.lazy(() => import('./rbac/RbacPage'));
const IdentityPage = React.lazy(() => import('./identity/IdentityPage'));

/**
 * Role management is a protected Administrator operation, so the entry follows
 * the `role.read` capability instead of showing a page the API answers with 403.
 * No custom role can hold `role.read` today, which makes the entry
 * administrator-only in practice.
 *
 * `ProtectedRoute` passes the report for the route, and the sidebar passes it
 * for the navigation item, so an absent report denies a non-administrator.
 */
export const canReadRoles = (user: NavigationUser, capabilities?: CapabilityMap | null): boolean => {
  if (!user) {
    return false;
  }
  if (user.isAdmin) {
    return true;
  }
  return canPerform('role.read', capabilities ?? null);
};

export const EE_RBAC_EXTENSION: FrontendExtension = {
  id: 'ee-rbac',
  routes: [
    {
      path: '/rbac',
      component: RbacPage,
      canAccess: canReadRoles,
    },
  ],
  navItems: [
    {
      id: 'ee-rbac',
      path: '/rbac',
      labelKey: 'eeRbac.navTitle',
      section: 'system',
      after: 'users',
      order: 11,
      icon: ShieldCheck,
      canAccess: canReadRoles,
    },
  ],
  locales: EE_RBAC_LOCALES,
};

export const unregisterEeRbacExtension = registerFrontendExtension(
  EE_RBAC_EXTENSION,
);

export const canManageFederation = (
  user: NavigationUser,
  capabilities?: CapabilityMap | null,
): boolean => {
  if (!user) {
    return false;
  }
  if (user.isAdmin) {
    return true;
  }
  return canPerform('system.config.manage', capabilities ?? null);
};

export const canManageOidcGroupMapping = (
  user: NavigationUser,
  capabilities?: CapabilityMap | null,
): boolean => {
  if (!user) {
    return false;
  }
  if (user.isAdmin) {
    return true;
  }
  return canPerform('user.manage', capabilities ?? null);
};

export const canAccessEnterpriseIdentity = (
  user: NavigationUser,
  capabilities?: CapabilityMap | null,
): boolean => canManageFederation(user, capabilities) || canManageOidcGroupMapping(user, capabilities);

export const EE_IDENTITY_EXTENSION: FrontendExtension = {
  id: 'ee-identity',
  routes: [
    {
      path: '/identity',
      component: IdentityPage,
      canAccess: canAccessEnterpriseIdentity,
    },
    {
      path: '/identity-federation',
      component: IdentityPage,
      canAccess: canManageFederation,
    },
    {
      path: '/oidc-group-mapping',
      component: IdentityPage,
      canAccess: canManageOidcGroupMapping,
    },
  ],
  navItems: [
    {
      id: 'ee-identity',
      path: '/identity',
      labelKey: 'eeIdentity.navTitle',
      section: 'system',
      after: 'users',
      order: 12,
      icon: KeyRound,
      canAccess: canAccessEnterpriseIdentity,
    },
  ],
  locales: {
    en: {
      ...EE_IDENTITY_LOCALES.en,
      ...EE_FEDERATION_LOCALES.en,
      ...EE_OIDC_GROUP_MAPPING_LOCALES.en,
    },
    zh: {
      ...EE_IDENTITY_LOCALES.zh,
      ...EE_FEDERATION_LOCALES.zh,
      ...EE_OIDC_GROUP_MAPPING_LOCALES.zh,
    },
  },
};

export const unregisterEeIdentityExtension = registerFrontendExtension(EE_IDENTITY_EXTENSION);

// Replaces the built-in Administrator/User provider, so the user forms offer the
// enterprise roles and submit the role with the profile write. A deployment
// without the enterprise runtime answers 503 `unavailable`, and the provider
// then answers with the built-in roles instead.
export const unregisterEeRbacRoleProvider = registerRoleProvider(
  createEeRbacRoleProvider(),
);
