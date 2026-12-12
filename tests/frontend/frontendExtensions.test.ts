import {
  ANCHORABLE_EXTENSION_NAV_ITEMS,
  RESERVED_EXTENSION_PATH_SEGMENTS,
  applyFrontendExtensionLocales,
  getFrontendExtensionNavItems,
  getFrontendExtensionRoutes,
  getFrontendExtensions,
  registerFrontendExtension,
  resetFrontendExtensionsForTests,
} from '../../frontend/src/extensions/registry';
import {
  SIDEBAR_SECTIONS,
  getVisibleSidebarSections,
  resolveBreadcrumbs,
} from '../../frontend/src/utils/navigationRegistry';
import type { CapabilityMap } from '../../frontend/src/services/capabilityService';

const ReportsPage = () => null;
const ReportsIcon = () => null;

describe('frontend extension registry', () => {
  afterEach(() => {
    resetFrontendExtensionsForTests();
  });

  it('registers routes, navigation items and locales and unregisters idempotently', () => {
    const unregister = registerFrontendExtension({
      id: 'reports',
      routes: [{ path: '/reports', component: ReportsPage }],
      navItems: [{ id: 'reports', path: '/reports', labelKey: 'reports.nav', section: 'system' }],
      locales: { en: { reports: { nav: 'Reports' } } },
    });

    expect(getFrontendExtensions().map((extension) => extension.id)).toEqual(['reports']);
    expect(getFrontendExtensionRoutes().map((route) => route.path)).toEqual(['/reports']);
    expect(getFrontendExtensionNavItems().map((item) => item.id)).toEqual(['reports']);

    unregister();
    unregister();
    expect(getFrontendExtensions()).toEqual([]);
  });

  it('does not let a stale unregister callback remove a re-registered extension', () => {
    const unregisterFirst = registerFrontendExtension({ id: 'reports' });
    unregisterFirst();
    registerFrontendExtension({ id: 'reports' });
    unregisterFirst();

    expect(getFrontendExtensions().map((extension) => extension.id)).toEqual(['reports']);
  });

  it('rejects invalid IDs, duplicates and conflicting paths', () => {
    expect(() => registerFrontendExtension({ id: 'Bad ID' })).toThrow(/Invalid/);

    registerFrontendExtension({
      id: 'reports',
      routes: [{ path: '/reports', component: ReportsPage }],
      navItems: [{ id: 'reports', path: '/reports', labelKey: 'reports.nav', section: 'system' }],
    });

    expect(() => registerFrontendExtension({ id: 'reports' })).toThrow(/already registered/);
    expect(() =>
      registerFrontendExtension({
        id: 'other',
        routes: [{ path: '/reports', component: ReportsPage }],
      }),
    ).toThrow(/already registered/);
    expect(() =>
      registerFrontendExtension({
        id: 'other',
        navItems: [{ id: 'reports', path: '/other', labelKey: 'other.nav', section: 'system' }],
      }),
    ).toThrow(/already registered/);
    expect(() =>
      registerFrontendExtension({
        id: 'other',
        routes: [
          { path: '/other', component: ReportsPage },
          { path: '/other', component: ReportsPage },
        ],
      }),
    ).toThrow(/already registered/);
    expect(() =>
      registerFrontendExtension({
        id: 'other',
        routes: [{ path: 'relative', component: ReportsPage }],
      }),
    ).toThrow(/invalid route path/);
    expect(() =>
      registerFrontendExtension({
        id: 'other',
        locales: { en: [] as unknown as Record<string, unknown> },
      }),
    ).toThrow(/invalid "en" locale bundle/);

    // Failed registrations leave no partial state behind.
    expect(getFrontendExtensions().map((extension) => extension.id)).toEqual(['reports']);
  });

  it.each(['/', '/settings', '/users/new', '/api/foo', '/login', '/oauth/authorize'])(
    'refuses to shadow the reserved path %s',
    (path) => {
      expect(() =>
        registerFrontendExtension({
          id: 'shadow',
          routes: [{ path, component: ReportsPage }],
        }),
      ).toThrow(/reserved route path/);
      expect(() =>
        registerFrontendExtension({
          id: 'shadow',
          navItems: [{ id: 'shadow', path, labelKey: 'shadow', section: 'workspace' }],
        }),
      ).toThrow(/reserved navigation path/);
    },
  );

  it('reserves every built-in sidebar path segment', () => {
    for (const segment of ['servers', 'groups', 'market', 'skills', 'activity', 'audit', 'logs']) {
      expect(RESERVED_EXTENSION_PATH_SEGMENTS.has(segment)).toBe(true);
    }
  });

  it('merges extension locales without overwriting core translations', () => {
    registerFrontendExtension({
      id: 'reports',
      locales: {
        en: { reports: { nav: 'Reports' } },
        zh: { reports: { nav: '报表' } },
      },
    });
    const addResourceBundle = jest.fn();

    applyFrontendExtensionLocales({ addResourceBundle });

    expect(addResourceBundle).toHaveBeenCalledWith(
      'en',
      'translation',
      { reports: { nav: 'Reports' } },
      true,
      false,
    );
    expect(addResourceBundle).toHaveBeenCalledWith(
      'zh',
      'translation',
      { reports: { nav: '报表' } },
      true,
      false,
    );
  });
});

describe('navigation registry with frontend extensions', () => {
  const admin = { isAdmin: true, permissions: ['*'] };
  const ordinaryUser = { isAdmin: false, permissions: [] };

  afterEach(() => {
    resetFrontendExtensionsForTests();
  });

  it('appends visible extension items to their section in order', () => {
    registerFrontendExtension({
      id: 'reports',
      navItems: [
        {
          id: 'reports-b',
          path: '/reports/b',
          labelKey: 'reports.b',
          section: 'system',
          order: 20,
        },
        {
          id: 'reports-a',
          path: '/reports/a',
          labelKey: 'reports.a',
          section: 'system',
          order: 10,
          icon: ReportsIcon,
        },
        {
          id: 'reports-admin',
          path: '/reports/admin',
          labelKey: 'reports.admin',
          section: 'system',
          order: 30,
          canAccess: (user) => Boolean(user?.isAdmin),
        },
      ],
    });

    const adminSystemItems =
      getVisibleSidebarSections({ user: admin }).find((section) => section.id === 'system')
        ?.items ?? [];
    const adminExtensionItems = adminSystemItems.filter((item) => item.icon === 'extension');
    expect(adminExtensionItems.map((item) => item.id)).toEqual([
      'reports-a',
      'reports-b',
      'reports-admin',
    ]);
    expect(adminExtensionItems[0].iconComponent).toBe(ReportsIcon);
    // Extension items follow every built-in item.
    expect(adminSystemItems.at(-3)?.id).toBe('reports-a');

    const userSystemItems =
      getVisibleSidebarSections({ user: ordinaryUser }).find((section) => section.id === 'system')
        ?.items ?? [];
    expect(userSystemItems.map((item) => item.id)).not.toContain('reports-admin');
  });

  it('passes the capability report to an extension visibility check', () => {
    const seen: Array<CapabilityMap | null | undefined> = [];
    registerFrontendExtension({
      id: 'reports',
      navItems: [
        {
          id: 'reports',
          path: '/reports',
          labelKey: 'reports.nav',
          section: 'system',
          canAccess: (_user, capabilities) => {
            seen.push(capabilities);
            return capabilities?.['reports.read'] === 'allow';
          },
        },
      ],
    });

    const capabilities: CapabilityMap = { 'reports.read': 'deny' };
    const items = getVisibleSidebarSections({ user: ordinaryUser, capabilities }).flatMap(
      (section) => section.items,
    );
    expect(items.map((item) => item.id)).not.toContain('reports');
    expect(seen).toEqual([capabilities]);

    const allowed = getVisibleSidebarSections({
      user: ordinaryUser,
      capabilities: { 'reports.read': 'allow' },
    }).flatMap((section) => section.items);
    expect(allowed.map((item) => item.id)).toContain('reports');
  });

  it('fails closed when an extension visibility check throws', () => {
    registerFrontendExtension({
      id: 'reports',
      navItems: [
        {
          id: 'reports',
          path: '/reports',
          labelKey: 'reports.nav',
          section: 'workspace',
          canAccess: () => {
            throw new Error('boom');
          },
        },
      ],
    });

    const items = getVisibleSidebarSections({ user: admin }).flatMap((section) => section.items);
    expect(items.map((item) => item.id)).not.toContain('reports');
  });

  it('resolves breadcrumbs for extension pages', () => {
    registerFrontendExtension({
      id: 'reports',
      navItems: [{ id: 'reports', path: '/reports', labelKey: 'reports.nav', section: 'system' }],
    });

    expect(resolveBreadcrumbs('/reports/details', {}, 'Hub', (key) => `t:${key}`)).toEqual([
      { label: 'Hub', to: '/' },
      { label: 't:reports.nav' },
    ]);
  });

  it('anchors to exactly the built-in sidebar items', () => {
    // The anchor map is a literal in the extension registry because the sidebar
    // registry already imports it, so this is what keeps the two in step.
    const builtIn = SIDEBAR_SECTIONS.flatMap((section) =>
      section.items.map((item) => [item.id, section.id] as const),
    );

    expect([...ANCHORABLE_EXTENSION_NAV_ITEMS.entries()].sort()).toEqual([...builtIn].sort());
  });

  it('places an anchored item directly after the built-in item it names', () => {
    registerFrontendExtension({
      id: 'reports',
      navItems: [
        { id: 'reports', path: '/reports', labelKey: 'reports.nav', section: 'system', after: 'users' },
      ],
    });

    const ids = (
      getVisibleSidebarSections({ user: admin }).find((section) => section.id === 'system')?.items ?? []
    ).map((item) => item.id);

    expect(ids.indexOf('reports')).toBe(ids.indexOf('users') + 1);
    expect(ids.indexOf('reports')).toBeLessThan(ids.indexOf('settings'));
  });

  it('keeps anchored items in order when several share one anchor', () => {
    registerFrontendExtension({
      id: 'reports',
      navItems: [
        {
          id: 'reports-b',
          path: '/reports/b',
          labelKey: 'reports.b',
          section: 'system',
          after: 'users',
          order: 20,
        },
        {
          id: 'reports-a',
          path: '/reports/a',
          labelKey: 'reports.a',
          section: 'system',
          after: 'users',
          order: 10,
        },
      ],
    });

    const ids = (
      getVisibleSidebarSections({ user: admin }).find((section) => section.id === 'system')?.items ?? []
    ).map((item) => item.id);

    expect(ids.slice(ids.indexOf('users'), ids.indexOf('users') + 3)).toEqual([
      'users',
      'reports-a',
      'reports-b',
    ]);
  });

  it('rejects an anchor that is unknown or belongs to another section', () => {
    expect(() =>
      registerFrontendExtension({
        id: 'reports',
        navItems: [
          { id: 'reports', path: '/reports', labelKey: 'reports.nav', section: 'system', after: 'nope' },
        ],
      }),
    ).toThrow(/unknown built-in navigation item/);

    expect(() =>
      registerFrontendExtension({
        id: 'reports',
        navItems: [
          { id: 'reports', path: '/reports', labelKey: 'reports.nav', section: 'system', after: 'servers' },
        ],
      }),
    ).toThrow(/belongs to section "workspace"/);

    expect(getFrontendExtensions()).toEqual([]);
  });
});
