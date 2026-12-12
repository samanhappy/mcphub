import {
  ACCOUNT_MENU_ITEMS,
  SIDEBAR_SECTIONS,
  getVisibleSidebarSections,
  isAccountRoute,
  resolveBreadcrumbs,
} from '../../frontend/src/utils/navigationRegistry';
import type { CapabilityMap } from '../../frontend/src/services/capabilityService';

describe('navigationRegistry', () => {
  const fullAdmin = {
    isAdmin: true,
    permissions: ['*', 'x'],
  };
  const ordinaryUser = {
    isAdmin: false,
    permissions: [],
  };
  // Mirrors what /api/auth/capabilities reports for a Community non-admin.
  const ordinaryCapabilities: CapabilityMap = {
    'server.list': 'allow',
    'group.read': 'allow',
    'prompt.list': 'allow',
    'resource.list': 'allow',
    'skill.list': 'allow',
    'market.read': 'allow',
    'cloud.read': 'allow',
    'registry.read': 'allow',
    'settings.read': 'allow',
    'activity.read': 'allow',
    'user.manage': 'deny',
    'audit.read': 'deny',
    'diagnostics.read': 'deny',
  };

  it('keeps sidebar and account menu paths distinct without duplicate /settings entries', () => {
    const sidebarPaths = SIDEBAR_SECTIONS.flatMap((section) => section.items.map((item) => item.path));
    const accountPaths = ACCOUNT_MENU_ITEMS.map((item) => item.path);

    expect(new Set(sidebarPaths).size).toBe(sidebarPaths.length);
    expect(new Set(accountPaths).size).toBe(accountPaths.length);
    expect(accountPaths).not.toContain('/settings');
    expect(sidebarPaths).not.toContain('/credentials');
    expect(accountPaths).toContain('/credentials');
    expect(accountPaths).toContain('/passkeys');
    expect(accountPaths).toContain('/oauth-applications');
  });

  it('assigns distinct icon identifiers across all sidebar and account items', () => {
    const allIcons = [
      ...SIDEBAR_SECTIONS.flatMap((section) => section.items.map((item) => item.icon)),
      ...ACCOUNT_MENU_ITEMS.map((item) => item.icon),
    ];

    expect(new Set(allIcons).size).toBe(allIcons.length);
  });

  it('returns all sections and items for admins when activity and audit are enabled', () => {
    const sections = getVisibleSidebarSections({
      user: fullAdmin,
      activityAvailable: true,
      auditAvailable: true,
    });

    expect(sections.map((s) => s.id)).toEqual(['workspace', 'capabilities', 'system']);
    expect(sections[0].items.map((i) => i.id)).toEqual(['dashboard', 'servers', 'groups', 'market']);
    expect(sections[1].items.map((i) => i.id)).toEqual(['prompts', 'resources', 'skills']);
    expect(sections[2].items.map((i) => i.id)).toEqual([
      'users',
      'activity',
      'audit',
      'logs',
      'settings',
    ]);
  });

  it('hides activity and audit when unavailable and hides admin-only entries from ordinary users', () => {
    const adminWithoutActivityOrAudit = getVisibleSidebarSections({
      user: fullAdmin,
      activityAvailable: false,
      auditAvailable: false,
    });
    expect(adminWithoutActivityOrAudit[2].items.map((i) => i.id)).toEqual([
      'users',
      'logs',
      'settings',
    ]);

    const adminWithAuditOnly = getVisibleSidebarSections({
      user: fullAdmin,
      activityAvailable: false,
      auditAvailable: true,
    });
    expect(adminWithAuditOnly[2].items.map((i) => i.id)).toEqual([
      'users',
      'audit',
      'logs',
      'settings',
    ]);

    const userSections = getVisibleSidebarSections({
      user: ordinaryUser,
      capabilities: ordinaryCapabilities,
      activityAvailable: true,
      auditAvailable: true,
    });
    expect(userSections.map((s) => s.id)).toEqual(['workspace', 'capabilities', 'system']);
    expect(userSections[1].items.map((i) => i.id)).toEqual(['prompts', 'resources', 'skills']);
    expect(userSections[2].items.map((i) => i.id)).toEqual(['activity', 'settings']);
  });

  it('follows the capability report for the directory entries', () => {
    const restricted: CapabilityMap = {
      ...ordinaryCapabilities,
      'server.list': 'scoped',
      'group.read': 'deny',
      'prompt.list': 'deny',
      'resource.list': 'deny',
      'market.read': 'deny',
      'cloud.read': 'deny',
      'registry.read': 'deny',
    };
    const sections = getVisibleSidebarSections({
      user: ordinaryUser,
      capabilities: restricted,
      activityAvailable: true,
      auditAvailable: true,
    });

    // An ownership-scoped report still opens the page; the route gate decides
    // which rows the caller may act on.
    expect(sections[0].items.map((i) => i.id)).toEqual(['dashboard', 'servers']);
    expect(sections[1].items.map((i) => i.id)).toEqual(['skills']);
    expect(sections[2].items.map((i) => i.id)).toEqual(['activity', 'settings']);

    // The market page browses three catalogs, so one of them keeps the entry.
    const registryOnly = getVisibleSidebarSections({
      user: ordinaryUser,
      capabilities: { ...ordinaryCapabilities, 'market.read': 'deny', 'cloud.read': 'deny' },
    });
    expect(registryOnly[0].items.map((i) => i.id)).toContain('market');
  });

  it('keeps the directory entries visible while no capability report is available', () => {
    // A report that is still loading or failed must not collapse the sidebar;
    // the API enforces every route regardless of what the menu shows.
    const sections = getVisibleSidebarSections({
      user: ordinaryUser,
      activityAvailable: true,
      auditAvailable: true,
    });

    expect(sections[0].items.map((i) => i.id)).toEqual(['dashboard', 'servers', 'groups', 'market']);
    expect(sections[1].items.map((i) => i.id)).toEqual(['prompts', 'resources']);
    expect(sections[2].items.map((i) => i.id)).toEqual(['settings']);
  });

  it('detects account routes accurately', () => {
    expect(isAccountRoute('/credentials')).toBe(true);
    expect(isAccountRoute('/passkeys')).toBe(true);
    expect(isAccountRoute('/oauth-applications')).toBe(true);
    expect(isAccountRoute('/settings')).toBe(false);
    expect(isAccountRoute('/servers')).toBe(false);
  });

  it('resolves clickable breadcrumbs for workspace, market details, and account pages', () => {
    const t = (key: string) => key;

    expect(resolveBreadcrumbs('/', {}, 'MCPHub', t)).toEqual([
      { label: 'MCPHub', to: '/' },
      { label: 'nav.dashboard' },
    ]);

    expect(resolveBreadcrumbs('/market/github', { serverName: 'github' }, 'MCPHub', t)).toEqual([
      { label: 'MCPHub', to: '/' },
      { label: 'nav.market', to: '/market' },
      { label: 'github' },
    ]);

    expect(resolveBreadcrumbs('/passkeys', {}, 'MCPHub', t)).toEqual([
      { label: 'MCPHub', to: '/' },
      { label: 'nav.account', to: '/settings?category=account' },
      { label: 'passkeys.title' },
    ]);

    expect(resolveBreadcrumbs('/credentials', {}, 'MCPHub', t)).toEqual([
      { label: 'MCPHub', to: '/' },
      { label: 'nav.account', to: '/settings?category=account' },
      { label: 'credentials.title' },
    ]);

    expect(resolveBreadcrumbs('/audit', {}, 'MCPHub', t)).toEqual([
      { label: 'MCPHub', to: '/' },
      { label: 'nav.audit' },
    ]);
  });
});
