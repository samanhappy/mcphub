import type { ComponentType } from 'react';
import {
  getFrontendExtensionNavItems,
  type FrontendExtensionAccessCheck,
  type FrontendExtensionIconProps,
} from '../extensions/registry';
import {
  canManageSkills,
  canManageUsers,
  canViewActivity,
  canViewAudit,
  canViewGroups,
  canViewMarket,
  canViewPrompts,
  canViewResources,
  canViewServers,
  canViewSystemLogs,
  type NavigationUser,
} from './navigationPermissions';
import type { CapabilityMap } from '../services/capabilityService';

export type NavSectionId = 'workspace' | 'capabilities' | 'system';

export type NavIconId =
  | 'dashboard'
  | 'servers'
  | 'groups'
  | 'market'
  | 'prompts'
  | 'resources'
  | 'skills'
  | 'users'
  | 'activity'
  | 'audit'
  | 'logs'
  | 'settings'
  | 'credentials'
  | 'passkeys'
  | 'oauthApplications'
  | 'changePassword'
  | 'extension';

export type NavAccessRule =
  | 'authenticated'
  | 'viewServers'
  | 'viewGroups'
  | 'viewMarket'
  | 'viewPrompts'
  | 'viewResources'
  | 'manageUsers'
  | 'manageSkills'
  | 'viewLogs'
  | 'viewActivity'
  | 'viewAudit';

export interface NavItemMeta {
  id: string;
  path: string;
  labelKey: string;
  icon: NavIconId;
  end?: boolean;
  access: NavAccessRule;
  badgeKey?: 'servers' | 'groups';
  /** Custom icon supplied by a frontend extension; overrides `icon` when set. */
  iconComponent?: ComponentType<FrontendExtensionIconProps>;
  /** Additional visibility check supplied by a frontend extension. */
  canAccess?: FrontendExtensionAccessCheck;
}

export interface NavSectionMeta {
  id: NavSectionId;
  labelKey: string;
  items: NavItemMeta[];
}

export interface AccountMenuItemMeta {
  id: string;
  path: string;
  matchPath?: string;
  labelKey: string;
  icon: NavIconId;
}

export interface NavAccessContext {
  user: NavigationUser;
  capabilities?: CapabilityMap | null;
  activityAvailable?: boolean;
  auditAvailable?: boolean;
}

export interface BreadcrumbItem {
  label: string;
  to?: string;
}

export const SIDEBAR_SECTIONS: NavSectionMeta[] = [
  {
    id: 'workspace',
    labelKey: 'nav.workspace',
    items: [
      {
        id: 'dashboard',
        path: '/',
        labelKey: 'nav.dashboard',
        icon: 'dashboard',
        end: true,
        access: 'authenticated',
      },
      {
        id: 'servers',
        path: '/servers',
        labelKey: 'nav.servers',
        icon: 'servers',
        access: 'viewServers',
        badgeKey: 'servers',
      },
      {
        id: 'groups',
        path: '/groups',
        labelKey: 'nav.groups',
        icon: 'groups',
        access: 'viewGroups',
        badgeKey: 'groups',
      },
      {
        id: 'market',
        path: '/market',
        labelKey: 'nav.market',
        icon: 'market',
        access: 'viewMarket',
      },
    ],
  },
  {
    id: 'capabilities',
    labelKey: 'nav.capabilities',
    items: [
      {
        id: 'prompts',
        path: '/prompts',
        labelKey: 'nav.prompts',
        icon: 'prompts',
        access: 'viewPrompts',
      },
      {
        id: 'resources',
        path: '/resources',
        labelKey: 'nav.resources',
        icon: 'resources',
        access: 'viewResources',
      },
      {
        id: 'skills',
        path: '/skills',
        labelKey: 'skills.title',
        icon: 'skills',
        access: 'manageSkills',
      },
    ],
  },
  {
    id: 'system',
    labelKey: 'nav.system',
    items: [
      {
        id: 'users',
        path: '/users',
        labelKey: 'nav.users',
        icon: 'users',
        access: 'manageUsers',
      },
      {
        id: 'activity',
        path: '/activity',
        labelKey: 'nav.activity',
        icon: 'activity',
        access: 'viewActivity',
      },
      {
        id: 'audit',
        path: '/audit',
        labelKey: 'nav.audit',
        icon: 'audit',
        access: 'viewAudit',
      },
      {
        id: 'logs',
        path: '/logs',
        labelKey: 'nav.logs',
        icon: 'logs',
        access: 'viewLogs',
      },
      {
        id: 'settings',
        path: '/settings',
        labelKey: 'nav.settings',
        icon: 'settings',
        access: 'authenticated',
      },
    ],
  },
];

export const ACCOUNT_MENU_ITEMS: AccountMenuItemMeta[] = [
  {
    id: 'credentials',
    path: '/credentials',
    matchPath: '/credentials',
    labelKey: 'credentials.title',
    icon: 'credentials',
  },
  {
    id: 'passkeys',
    path: '/passkeys',
    matchPath: '/passkeys',
    labelKey: 'passkeys.title',
    icon: 'passkeys',
  },
  {
    id: 'oauth-applications',
    path: '/oauth-applications',
    matchPath: '/oauth-applications',
    labelKey: 'oauthApprovals.title',
    icon: 'oauthApplications',
  },
  {
    id: 'change-password',
    path: '/settings?category=account&section=password',
    labelKey: 'nav.changePassword',
    icon: 'changePassword',
  },
];

export const canAccessNavRule = (rule: NavAccessRule, context: NavAccessContext): boolean => {
  switch (rule) {
    case 'authenticated':
      return true;
    case 'viewServers':
      return canViewServers(context.user, context.capabilities);
    case 'viewGroups':
      return canViewGroups(context.user, context.capabilities);
    case 'viewMarket':
      return canViewMarket(context.user, context.capabilities);
    case 'viewPrompts':
      return canViewPrompts(context.user, context.capabilities);
    case 'viewResources':
      return canViewResources(context.user, context.capabilities);
    case 'manageUsers':
      return canManageUsers(context.user, context.capabilities);
    case 'manageSkills':
      return canManageSkills(context.user, context.capabilities);
    case 'viewLogs':
      return canViewSystemLogs(context.user, context.capabilities);
    case 'viewActivity':
      return (
        Boolean(context.activityAvailable) && canViewActivity(context.user, context.capabilities)
      );
    case 'viewAudit':
      return Boolean(context.auditAvailable) && canViewAudit(context.user, context.capabilities);
  }
};

const BUILT_IN_SIDEBAR_IDS = new Set(
  SIDEBAR_SECTIONS.flatMap((section) => section.items.map((item) => item.id)),
);
const BUILT_IN_SIDEBAR_PATHS = new Set(
  SIDEBAR_SECTIONS.flatMap((section) => section.items.map((item) => item.path)),
);

/**
 * Returns extension navigation items for one section, sorted by `order` and
 * excluding any item that collides with a built-in entry.
 */
const getExtensionSectionItems = (
  sectionId: NavSectionId,
): Array<{ item: NavItemMeta; after?: string }> =>
  getFrontendExtensionNavItems()
    .filter(
      (item) =>
        item.section === sectionId &&
        !BUILT_IN_SIDEBAR_IDS.has(item.id) &&
        !BUILT_IN_SIDEBAR_PATHS.has(item.path),
    )
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (a.item.order ?? 0) - (b.item.order ?? 0) || a.index - b.index)
    .map(({ item }) => ({
      item: {
        id: item.id,
        path: item.path,
        labelKey: item.labelKey,
        icon: 'extension' as const,
        iconComponent: item.icon,
        end: item.end,
        access: 'authenticated' as const,
        canAccess: item.canAccess,
      },
      after: item.after,
    }));

/**
 * Built-in sidebar sections merged with registered extension items. An item
 * that names a built-in anchor is inserted directly after it; every other
 * extension item follows the built-in items of the section.
 */
export const getSidebarSections = (): NavSectionMeta[] =>
  SIDEBAR_SECTIONS.map((section) => {
    const anchored = new Map<string, NavItemMeta[]>();
    const unanchored: NavItemMeta[] = [];

    for (const { item, after } of getExtensionSectionItems(section.id)) {
      if (after && section.items.some((candidate) => candidate.id === after)) {
        const group = anchored.get(after);
        if (group) {
          group.push(item);
        } else {
          anchored.set(after, [item]);
        }
        continue;
      }
      unanchored.push(item);
    }

    const items: NavItemMeta[] = [];
    for (const item of section.items) {
      items.push(item);
      const group = anchored.get(item.id);
      if (group) {
        items.push(...group);
      }
    }

    return { ...section, items: [...items, ...unanchored] };
  });

const canAccessNavItem = (item: NavItemMeta, context: NavAccessContext): boolean => {
  if (!canAccessNavRule(item.access, context)) {
    return false;
  }
  if (!item.canAccess) {
    return true;
  }
  try {
    return item.canAccess(context.user, context.capabilities);
  } catch {
    // Fail closed when an extension visibility check throws.
    return false;
  }
};

export const getVisibleSidebarSections = (context: NavAccessContext): NavSectionMeta[] =>
  getSidebarSections()
    .map((section) => ({
      ...section,
      items: section.items.filter((item) => canAccessNavItem(item, context)),
    }))
    .filter((section) => section.items.length > 0);

const ACCOUNT_ROUTE_PREFIXES = ACCOUNT_MENU_ITEMS.map((item) => item.matchPath).filter(
  (matchPath): matchPath is string => Boolean(matchPath),
);

export const isAccountRoute = (pathname: string): boolean =>
  ACCOUNT_ROUTE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));

export const resolveBreadcrumbs = (
  pathname: string,
  params: Readonly<Record<string, string | undefined>>,
  rootLabel: string,
  translate: (key: string) => string,
): BreadcrumbItem[] => {
  if (pathname === '/') {
    return [{ label: rootLabel, to: '/' }, { label: translate('nav.dashboard') }];
  }

  const matchedAccount = ACCOUNT_MENU_ITEMS.find(
    (item) =>
      item.matchPath && (pathname === item.matchPath || pathname.startsWith(`${item.matchPath}/`)),
  );
  if (matchedAccount) {
    return [
      { label: rootLabel, to: '/' },
      { label: translate('nav.account'), to: '/settings?category=account' },
      { label: translate(matchedAccount.labelKey) },
    ];
  }

  if (pathname === '/market' || pathname.startsWith('/market/')) {
    const serverName = params.serverName;
    if (serverName) {
      return [
        { label: rootLabel, to: '/' },
        { label: translate('nav.market'), to: '/market' },
        { label: serverName },
      ];
    }
    return [{ label: rootLabel, to: '/' }, { label: translate('nav.market') }];
  }

  const matchedItem = getSidebarSections()
    .flatMap((section) => section.items)
    .find(
      (item) =>
        item.path !== '/' && (pathname === item.path || pathname.startsWith(`${item.path}/`)),
    );
  if (matchedItem) {
    return [{ label: rootLabel, to: '/' }, { label: translate(matchedItem.labelKey) }];
  }

  return [{ label: rootLabel }];
};
