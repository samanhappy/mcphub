import { jest } from '@jest/globals';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  RESERVED_EXTENSION_PATH_SEGMENTS,
  applyFrontendExtensionLocales,
  getFrontendExtensionNavItems,
  getFrontendExtensionRoutes,
  getFrontendExtensions,
  registerFrontendExtension,
  resetFrontendExtensionsForTests,
} from '../../frontend/src/extensions/registry';
import {
  getVisibleSidebarSections,
  resolveBreadcrumbs,
} from '../../frontend/src/utils/navigationRegistry';
import {
  buildCreateRolePayload,
  buildUpdateRolePayload,
  deleteRole,
  getRbacCatalog,
  getRbacStatus,
  listAssignments,
  listRoles,
  resolveRbacErrorMessage,
  updateRole,
} from '../../frontend/src/features/rbac/api';
import { formatDateTime } from '../../frontend/src/features/rbac/format';
import { EE_RBAC_LOCALES } from '../../frontend/src/features/rbac/locales';
import { clampPage, paginate } from '../../frontend/src/features/rbac/tableControls';
import {
  AUTHORIZATION_ACTIONS,
  buildDuplicateSlug,
  builtinRoleNameKey,
  groupPermissionsByModule,
  isLocalizedBuiltinRole,
  moduleLabelKey,
  permissionLabelKey,
  resolveRoleDescription,
  resolveRoleName,
  withDependencies,
  withoutDependents,
  type AuthorizationAction,
} from '../../frontend/src/features/rbac/types';
import { DELEGATABLE_ACTIONS, PERMISSION_MODULES } from '../../src/features/rbac/types.js';

const flattenKeys = (obj: Record<string, unknown>, prefix = ''): string[] => {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
};

describe('EE Enterprise RBAC frontend extension', () => {
  afterEach(() => {
    resetFrontendExtensionsForTests();
    jest.restoreAllMocks();
  });

  it('registers /rbac route, sidebar nav item, breadcrumbs, and locales', async () => {
    const extensionModule = await import('../../frontend/src/features/extension');
    const extension = extensionModule.EE_RBAC_EXTENSION;
    const { canReadRoles } = extensionModule;

    resetFrontendExtensionsForTests();
    const unregister = registerFrontendExtension(extension);

    expect(extension.id).toBe('ee-rbac');
    expect(RESERVED_EXTENSION_PATH_SEGMENTS.has('rbac')).toBe(false);
    expect(getFrontendExtensions().map((ext) => ext.id)).toEqual(['ee-rbac']);
    expect(getFrontendExtensionRoutes().map((r) => r.path)).toEqual(['/rbac']);
    expect(getFrontendExtensionNavItems().map((n) => n.id)).toEqual(['ee-rbac']);

    const route = getFrontendExtensionRoutes()[0];
    expect(route.canAccess?.({ isAdmin: true })).toBe(true);
    expect(route.canAccess?.({ isAdmin: false })).toBe(false);
    expect(route.canAccess?.(null)).toBe(false);

    // Role management is a protected Administrator operation, so the entry
    // follows `role.read` instead of advertising a page the API answers with 403.
    expect(canReadRoles({ isAdmin: false }, { 'role.read': 'allow' })).toBe(true);
    expect(canReadRoles({ isAdmin: false }, { 'role.read': 'scoped' })).toBe(true);
    expect(canReadRoles({ isAdmin: false }, { 'role.read': 'deny' })).toBe(false);
    expect(canReadRoles({ isAdmin: false }, { 'audit.read': 'allow' })).toBe(false);
    expect(canReadRoles({ isAdmin: false }, null)).toBe(false);

    const adminSections = getVisibleSidebarSections({
      user: { isAdmin: true },
    });
    expect(adminSections.find((s) => s.id === 'system')?.items.some((item) => item.id === 'ee-rbac')).toBe(true);

    const memberSections = getVisibleSidebarSections({
      user: { isAdmin: false },
    });
    expect(memberSections.flatMap((s) => s.items).some((item) => item.id === 'ee-rbac')).toBe(false);

    // The sidebar passes the report to the entry, so a delegated `role.read`
    // opens it and a denial hides it. Without this the entry could silently
    // become invisible to every non-administrator.
    const delegatedSections = getVisibleSidebarSections({
      user: { isAdmin: false },
      capabilities: { 'role.read': 'allow' },
    });
    expect(delegatedSections.flatMap((s) => s.items).some((item) => item.id === 'ee-rbac')).toBe(true);

    const deniedSections = getVisibleSidebarSections({
      user: { isAdmin: false },
      capabilities: { 'role.read': 'deny' },
    });
    expect(deniedSections.flatMap((s) => s.items).some((item) => item.id === 'ee-rbac')).toBe(false);

    // The sidebar and breadcrumb label come from the bundle, so a drift back to
    // the long page title would resurface here.
    const navTitle = (EE_RBAC_LOCALES.en.eeRbac as { navTitle: string }).navTitle;
    expect(navTitle).toBe('Roles');
    const breadcrumbs = resolveBreadcrumbs('/rbac', {}, 'MCPHub', (key) =>
      key === 'eeRbac.navTitle' ? navTitle : key,
    );
    expect(breadcrumbs.some((crumb) => crumb.label === navTitle)).toBe(true);

    const bundles = new Map<string, Record<string, unknown>>();
    applyFrontendExtensionLocales({
      addResourceBundle: (lng, _ns, resources) => {
        bundles.set(lng, resources);
      },
    });
    expect([...bundles.keys()].sort()).toEqual(['en', 'es', 'fr', 'tr', 'vi', 'zh']);

    unregister();
    expect(getFrontendExtensions()).toEqual([]);
  });

  it('is still discovered by the eager extension glob', () => {
    // `loadExtensions.ts` globs `../*/extension.{ts,tsx}` eagerly, so deleting
    // this file would silently drop the RBAC page from the dashboard with no
    // compile error. Importing the module directly, as the test above does,
    // cannot catch that: the import still resolves after the file is moved out
    // of the glob's reach.
    const srcDir = join(process.cwd(), 'frontend/src');
    const loader = readFileSync(join(srcDir, 'extensions/loadExtensions.ts'), 'utf8');
    expect(loader).toContain("import.meta.glob('../*/extension.{ts,tsx}'");

    const discovered = readdirSync(srcDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) =>
        ['extension.ts', 'extension.tsx']
          .map((name) => join(entry.name, name))
          .filter((relative) => existsSync(join(srcDir, relative))),
      );

    expect(discovered).toContain(join('features', 'extension.ts'));
  });

  it('keeps complete i18n key parity across all 6 supported locales', () => {
    const languages = Object.keys(EE_RBAC_LOCALES).sort();
    expect(languages).toEqual(['en', 'es', 'fr', 'tr', 'vi', 'zh']);

    const enKeys = flattenKeys(EE_RBAC_LOCALES.en);
    for (const lng of languages) {
      expect(flattenKeys(EE_RBAC_LOCALES[lng])).toEqual(enKeys);
    }
  });

  it('resolves every literal translation key used by the RBAC components', () => {
    // Key parity only proves the bundles agree with each other; a key that no
    // bundle defines renders as the raw key in the page.
    const dir = join(process.cwd(), 'frontend/src/features/rbac');
    const sources = readdirSync(dir)
      .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
      .map((name) => readFileSync(join(dir, name), 'utf8'));
    const used = new Set(
      sources.flatMap((source) => [...source.matchAll(/\bt\(\s*'(eeRbac\.[^']+)'/g)]).map((m) => m[1]),
    );

    expect(used.size).toBeGreaterThan(0);
    const enKeys = new Set(flattenKeys(EE_RBAC_LOCALES.en));
    expect([...used].filter((key) => !enKeys.has(key))).toEqual([]);
  });

  it('labels every catalog permission in every locale', () => {
    // The UI resolves a label per action at runtime, so an action missing from a
    // bundle renders as a raw i18n key instead of a permission name.
    for (const [lng, bundle] of Object.entries(EE_RBAC_LOCALES)) {
      const actions =
        (bundle as { eeRbac?: { actions?: Record<string, string> } }).eeRbac?.actions ?? {};
      const missing = AUTHORIZATION_ACTIONS.filter(
        (action) => typeof actions[permissionLabelKey(action).split('.').pop() as string] !== 'string',
      );
      expect({ lng, missing }).toEqual({ lng, missing: [] });
    }
  });

  it('matches the backend delegatable permission catalog exactly', () => {
    // A narrower union would let a role payload the backend accepts reach the API
    // as an untyped string; a wider one would describe permissions no role can hold.
    expect([...AUTHORIZATION_ACTIONS].sort()).toEqual([...DELEGATABLE_ACTIONS].sort());
    expect(new Set(AUTHORIZATION_ACTIONS).size).toBe(AUTHORIZATION_ACTIONS.length);
  });

  it('resolves translation keys without leaking dots into i18next', () => {
    expect(permissionLabelKey('server.manage.all')).toBe('eeRbac.actions.server_manage_all');
    expect(moduleLabelKey('servers')).toBe('eeRbac.modules.servers');
  });

  it('places every delegatable permission in exactly one catalog module', () => {
    // The role table and the detail modal group by module, so a permission that
    // sits in no module — or in two — would silently disappear or double-count.
    const grouped = PERMISSION_MODULES.flatMap((module) => [...module.actions]);
    expect([...grouped].sort()).toEqual([...DELEGATABLE_ACTIONS].sort());
    expect(new Set(grouped).size).toBe(grouped.length);
  });

  it('labels every catalog module in every locale', () => {
    // A module without a label renders as a raw i18n key in the permission chips.
    for (const [lng, bundle] of Object.entries(EE_RBAC_LOCALES)) {
      const modules =
        (bundle as { eeRbac?: { modules?: Record<string, string> } }).eeRbac?.modules ?? {};
      const missing = PERMISSION_MODULES.filter(
        (module) => typeof modules[module.id] !== 'string',
      ).map((module) => module.id);
      expect({ lng, missing }).toEqual({ lng, missing: [] });
    }
  });

  it('groups a role permission set along the catalog modules', () => {
    const modules = PERMISSION_MODULES as unknown as {
      id: string;
      actions: AuthorizationAction[];
    }[];
    const groups = groupPermissionsByModule(
      ['server.list', 'server.config.read', 'audit.read'],
      modules,
    );

    expect(groups.map((group) => group.id)).toEqual(['servers', 'audit']);
    expect(groups[0].actions).toEqual(['server.list', 'server.config.read']);
    expect(groups[1].actions).toEqual(['audit.read']);
    expect(groupPermissionsByModule([], modules)).toEqual([]);
  });

  it('localizes only the two protected built-in roles', () => {
    const t = (key: string) => `translated:${key}`;
    const administrator = {
      slug: 'administrator',
      isBuiltin: true,
      name: 'Administrator',
      description: 'Seeded English description',
    };
    const custom = {
      slug: 'ops-lead',
      isBuiltin: false,
      name: 'Ops Lead',
      description: 'Typed by an operator',
    };

    expect(isLocalizedBuiltinRole(administrator)).toBe(true);
    expect(isLocalizedBuiltinRole(custom)).toBe(false);
    expect(builtinRoleNameKey('user')).toBe('eeRbac.builtinRoles.user.name');
    expect(resolveRoleName(administrator, t)).toBe(
      'translated:eeRbac.builtinRoles.administrator.name',
    );
    expect(resolveRoleDescription(administrator, t)).toBe(
      'translated:eeRbac.builtinRoles.administrator.description',
    );
    expect(resolveRoleName(custom, t)).toBe('Ops Lead');
    expect(resolveRoleDescription(custom, t)).toBe('Typed by an operator');
  });

  it('formats timestamps in the app language and keeps unreadable values visible', () => {
    expect(formatDateTime(null)).toBe('—');
    expect(formatDateTime(undefined)).toBe('—');
    expect(formatDateTime('not-a-date')).toBe('not-a-date');
    expect(formatDateTime('2026-01-02T03:04:05.000Z', 'en')).toContain('2026');
    // i18next can report a pseudo-language that Intl rejects.
    expect(formatDateTime('2026-01-02T03:04:05.000Z', 'cimode')).toContain('2026');
  });

  it('keeps a duplicated role slug inside the backend slug limits', () => {
    expect(buildDuplicateSlug('ops-lead')).toBe('ops-lead-copy');
    // The trim keeps the result free of a doubled hyphen before the suffix.
    expect(buildDuplicateSlug('a'.repeat(58) + '-tail')).toBe(`${'a'.repeat(58)}-copy`);

    const longest = buildDuplicateSlug('b'.repeat(63));
    expect(longest).toHaveLength(63);
    expect(longest).toMatch(/^[a-z0-9][a-z0-9-]{1,62}$/);
    expect(longest).not.toBe('administrator');
    expect(longest).not.toBe('user');
  });

  it('shapes strict backend-allowlisted payloads without unknown fields', () => {
    expect(
      buildCreateRolePayload({
        slug: ' team-reader ',
        name: ' Team Reader ',
        description: '  ',
        permissions: ['server.list', 'server.list', 'server.config.read'],
      }),
    ).toEqual({
      slug: 'team-reader',
      name: 'Team Reader',
      description: null,
      permissions: ['server.list', 'server.config.read'],
    });

    expect(
      buildCreateRolePayload({
        slug: 'ops',
        name: 'Ops',
        permissions: ['settings.read'],
      }),
    ).toEqual({
      slug: 'ops',
      name: 'Ops',
      permissions: ['settings.read'],
    });

    expect(
      buildUpdateRolePayload({
        name: ' Updated ',
        permissions: ['server.list', 'server.list'],
      }),
    ).toEqual({
      name: 'Updated',
      permissions: ['server.list'],
    });

    expect(buildUpdateRolePayload({ description: '   ' })).toEqual({ description: null });
  });

  it('uses exact backend HTTP methods and endpoint paths', async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      __MCPHUB_CONFIG__: { basePath: '', version: 'dev', name: 'mcphub' },
    };
    const calls: Array<{ url: string; method?: string }> = [];
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    try {
      await getRbacCatalog();
      await getRbacStatus();
      await listRoles();
      await updateRole('role 1', { name: 'Renamed' });
      await deleteRole('role 1');
      await listAssignments();
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
    }

    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(calls).toEqual([
      { url: '/api/rbac/catalog', method: 'GET' },
      { url: '/api/rbac/status', method: 'GET' },
      { url: '/api/rbac/roles', method: 'GET' },
      { url: '/api/rbac/roles/role%201', method: 'PUT' },
      { url: '/api/rbac/roles/role%201', method: 'DELETE' },
      { url: '/api/rbac/assignments', method: 'GET' },
    ]);
  });

  it('keeps role assignment out of the roles page', () => {
    // Roles are assigned from the Users page, so the roles page must not ship a
    // second assignment surface that would need its own authorization review.
    const dir = join(process.cwd(), 'frontend/src/features/rbac');
    expect(existsSync(join(dir, 'AssignmentsTab.tsx'))).toBe(false);

    const sources = readdirSync(dir)
      .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
      .map((name) => readFileSync(join(dir, name), 'utf8'))
      .join('\n');
    expect(sources).not.toMatch(/assignRole/);
    expect(sources).not.toMatch(/eeRbac\.assignments/);
  });

  it('keeps the roles page to the title, the refresh action and the table', () => {
    // The page opened with a subtitle, a stat strip and an activation preflight
    // panel, none of which an operator managing roles asked for.
    const dir = join(process.cwd(), 'frontend/src/features/rbac');
    const page = readFileSync(join(dir, 'RbacPage.tsx'), 'utf8');

    expect(page).toContain("t('eeRbac.navTitle')");
    expect(page).not.toMatch(/eeRbac\.title/);
    expect(page).not.toMatch(/eeRbac\.subtitle/);
    expect(page).not.toMatch(/eeRbac\.status\./);
    expect(page).not.toMatch(/StatTile/);
    expect(page).not.toMatch(/preflight/i);

    const enKeys = new Set(flattenKeys(EE_RBAC_LOCALES.en));
    for (const key of ['eeRbac.title', 'eeRbac.subtitle', 'eeRbac.status', 'eeRbac.preflight']) {
      expect([...enKeys].some((existing) => existing === key || existing.startsWith(`${key}.`))).toBe(
        false,
      );
    }
  });

  it('maps known RBAC error codes to localized messages', () => {
    const t = (key: string) => `translated:${key}`;
    expect(resolveRbacErrorMessage({ code: 'last-administrator' }, t)).toBe(
      'translated:eeRbac.errors.lastAdministrator',
    );
    expect(resolveRbacErrorMessage({ code: 'role-in-use' }, t)).toBe(
      'translated:eeRbac.errors.roleInUse',
    );
    expect(resolveRbacErrorMessage({ code: 'builtin-role-protected' }, t)).toBe(
      'translated:eeRbac.errors.builtinRoleProtected',
    );
    expect(resolveRbacErrorMessage({ code: 'is-admin-read-only' }, t)).toBe(
      'translated:eeRbac.errors.isAdminReadOnly',
    );
    expect(resolveRbacErrorMessage({ code: 'role-slug-taken' }, t)).toBe(
      'translated:eeRbac.errors.roleSlugTaken',
    );
    // The backend answers unprivileged callers without a code; the status decides.
    expect(resolveRbacErrorMessage({ status: 403, message: 'Forbidden' }, t)).toBe(
      'translated:eeRbac.errors.forbidden',
    );
    // An untranslated key falls back to the server message rather than leaking
    // the raw i18n key into the UI.
    expect(
      resolveRbacErrorMessage({ code: 'not-a-known-code', message: 'Server said no' }, (key) => key),
    ).toBe('Server said no');
    expect(resolveRbacErrorMessage(null, (key) => key)).toBe('eeRbac.errors.generic');
  });

  it('adds every fixed prerequisite when a dependent permission is checked', () => {
    const dependencies: Record<string, AuthorizationAction[]> = {
      'server.config.read': ['server.list'],
      'server.manage': ['server.list', 'server.config.read'],
    };
    const selected = new Set<AuthorizationAction>(['server.manage']);

    expect([...withDependencies(selected, dependencies)].sort()).toEqual([
      'server.config.read',
      'server.list',
      'server.manage',
    ]);
  });

  it('drops permissions that would be stranded when a prerequisite is unchecked', () => {
    const dependencies: Record<string, AuthorizationAction[]> = {
      'server.config.read': ['server.list'],
      'server.manage': ['server.list', 'server.config.read'],
      'group.read': [],
    };
    const selected = new Set<AuthorizationAction>([
      'server.list',
      'server.config.read',
      'server.manage',
      'group.read',
    ]);

    expect([...withoutDependents(selected, 'server.list', dependencies)]).toEqual(['group.read']);
  });

  it('clamps a stale page after the list shrinks', () => {
    const eleven = Array.from({ length: 11 }, (_, index) => index);
    expect(paginate(eleven, 2, 10)).toEqual([10]);
    // Deleting the only row on page 2 must not leave the table empty.
    const ten = eleven.slice(0, 10);
    expect(clampPage(2, ten.length, 10)).toBe(1);
    expect(paginate(ten, 2, 10)).toEqual(ten);
    expect(paginate([], 3, 10)).toEqual([]);
    expect(clampPage(0, ten.length, 10)).toBe(1);
    expect(clampPage(5, 0, 10)).toBe(1);
  });
});
