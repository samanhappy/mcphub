import type { ComponentType } from 'react';
import type { CapabilityMap } from '../services/capabilityService';
import type { NavigationUser } from '../utils/navigationPermissions';

/**
 * Frontend extension registry.
 *
 * Optional dashboard modules register their pages, sidebar entries and
 * translations here instead of editing the core router, sidebar or locale
 * files. Modules are discovered at build time by `loadExtensions.ts` and must
 * register synchronously while their entry module is evaluated, before the app
 * renders. The registry only shapes the UI: every extension API must still
 * enforce its own authorization on the server.
 */

export type FrontendExtensionSectionId = 'workspace' | 'capabilities' | 'system';

/**
 * Client-side visibility check. `capabilities` is the caller's management
 * capability report, or `null` while it is loading or after it failed, so a
 * check can hide an entry the API would refuse.
 */
export type FrontendExtensionAccessCheck = (
  user: NavigationUser,
  capabilities?: CapabilityMap | null,
) => boolean;

export interface FrontendExtensionIconProps {
  className?: string;
  'aria-hidden'?: boolean | 'true' | 'false';
}

export interface FrontendExtensionRoute {
  /** Absolute dashboard path, for example `/reports` or `/reports/:id`. */
  path: string;
  /** Page component. Prefer `React.lazy` so the module stays out of the main chunk. */
  component: ComponentType;
  /** Optional client-side visibility check. Unauthorized users are redirected to `/`. */
  canAccess?: FrontendExtensionAccessCheck;
}

export interface FrontendExtensionNavItem {
  /** Unique navigation item ID. */
  id: string;
  /** Absolute dashboard path the item links to. */
  path: string;
  /** Translation key rendered as the item label. */
  labelKey: string;
  /** Sidebar section the item is appended to. */
  section: FrontendExtensionSectionId;
  /** Sort order among extension items within the section (ascending, default 0). */
  order?: number;
  /** Optional icon component; a generic extension icon is used when omitted. */
  icon?: ComponentType<FrontendExtensionIconProps>;
  /** Match the path exactly when computing the active state. */
  end?: boolean;
  /**
   * Built-in navigation item this one is placed directly after, for example
   * `users`. Must belong to the same `section`. Without it the item is appended
   * after every built-in item of the section.
   */
  after?: string;
  /** Optional client-side visibility check. */
  canAccess?: FrontendExtensionAccessCheck;
}

/**
 * Built-in sidebar items an extension item may anchor to, mapped to the section
 * that owns them. Declared here rather than derived from the sidebar registry
 * because that module already imports this one at runtime.
 */
export const ANCHORABLE_EXTENSION_NAV_ITEMS: ReadonlyMap<string, FrontendExtensionSectionId> =
  new Map([
    ['dashboard', 'workspace'],
    ['servers', 'workspace'],
    ['groups', 'workspace'],
    ['market', 'workspace'],
    ['prompts', 'capabilities'],
    ['resources', 'capabilities'],
    ['skills', 'capabilities'],
    ['users', 'system'],
    ['activity', 'system'],
    ['audit', 'system'],
    ['logs', 'system'],
    ['settings', 'system'],
  ]);

/** Translation bundles keyed by language code (`en`, `zh`, ...). */
export type FrontendExtensionLocales = Readonly<Record<string, Record<string, unknown>>>;

export interface FrontendExtension {
  /** Unique extension ID. */
  id: string;
  routes?: readonly FrontendExtensionRoute[];
  navItems?: readonly FrontendExtensionNavItem[];
  locales?: FrontendExtensionLocales;
}

/** Minimal subset of the i18next API needed to merge extension translations. */
export interface FrontendExtensionI18n {
  addResourceBundle: (
    lng: string,
    ns: string,
    resources: Record<string, unknown>,
    deep?: boolean,
    overwrite?: boolean,
  ) => unknown;
}

/**
 * First path segments owned by the core dashboard or backend. Extensions cannot
 * claim them, so an extension can never shadow or hijack a built-in page.
 */
export const RESERVED_EXTENSION_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  '',
  'activity',
  'api',
  'audit',
  'cloud',
  'credentials',
  'groups',
  'health',
  'login',
  'logs',
  'market',
  'mcp',
  'messages',
  'oauth',
  'oauth-applications',
  'passkeys',
  'prompts',
  'resources',
  'servers',
  'settings',
  'skills',
  'sse',
  'users',
]);

const EXTENSION_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const EXTENSION_PATH_PATTERN = /^\/[A-Za-z0-9._~:\-/]*$/;

const extensions = new Map<string, FrontendExtension>();

const firstPathSegment = (path: string): string => path.split('/')[1] ?? '';

const assertExtensionPath = (extensionId: string, path: string, kind: string): void => {
  if (!EXTENSION_PATH_PATTERN.test(path) || path.includes('//')) {
    throw new Error(`Frontend extension "${extensionId}" has an invalid ${kind} path: ${path}`);
  }
  if (RESERVED_EXTENSION_PATH_SEGMENTS.has(firstPathSegment(path))) {
    throw new Error(
      `Frontend extension "${extensionId}" cannot register reserved ${kind} path: ${path}`,
    );
  }
};

const validateExtension = (extension: FrontendExtension): void => {
  if (!EXTENSION_ID_PATTERN.test(extension.id)) {
    throw new Error(`Invalid frontend extension ID: ${extension.id}`);
  }
  if (extensions.has(extension.id)) {
    throw new Error(`Frontend extension "${extension.id}" is already registered`);
  }

  const takenRoutePaths = new Set(getFrontendExtensionRoutes().map((route) => route.path));
  const takenNavIds = new Set(getFrontendExtensionNavItems().map((item) => item.id));
  const ownRoutePaths = new Set<string>();

  for (const route of extension.routes ?? []) {
    assertExtensionPath(extension.id, route.path, 'route');
    if (typeof route.component !== 'function' && typeof route.component !== 'object') {
      throw new Error(`Frontend extension "${extension.id}" route ${route.path} has no component`);
    }
    if (takenRoutePaths.has(route.path) || ownRoutePaths.has(route.path)) {
      throw new Error(
        `Frontend extension "${extension.id}" route ${route.path} is already registered`,
      );
    }
    ownRoutePaths.add(route.path);
  }

  const ownNavIds = new Set<string>();
  for (const item of extension.navItems ?? []) {
    assertExtensionPath(extension.id, item.path, 'navigation');
    if (!item.id || takenNavIds.has(item.id) || ownNavIds.has(item.id)) {
      throw new Error(
        `Frontend extension "${extension.id}" navigation item "${item.id}" is already registered`,
      );
    }
    ownNavIds.add(item.id);
    if (item.after) {
      const anchorSection = ANCHORABLE_EXTENSION_NAV_ITEMS.get(item.after);
      if (!anchorSection) {
        throw new Error(
          `Frontend extension "${extension.id}" navigation item "${item.id}" anchors to unknown built-in navigation item: ${item.after}`,
        );
      }
      if (anchorSection !== item.section) {
        throw new Error(
          `Frontend extension "${extension.id}" navigation item "${item.id}" anchors to "${item.after}", which belongs to section "${anchorSection}" rather than "${item.section}"`,
        );
      }
    }
  }

  for (const [language, bundle] of Object.entries(extension.locales ?? {})) {
    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
      throw new Error(
        `Frontend extension "${extension.id}" has an invalid "${language}" locale bundle`,
      );
    }
  }
};

/**
 * Registers a frontend extension. Throws on invalid or conflicting definitions
 * so mistakes fail the build smoke test instead of silently shadowing pages.
 * Returns an idempotent unregister callback.
 */
export const registerFrontendExtension = (extension: FrontendExtension): (() => void) => {
  validateExtension(extension);
  const frozen: FrontendExtension = Object.freeze({
    ...extension,
    routes: Object.freeze([...(extension.routes ?? [])]),
    navItems: Object.freeze([...(extension.navItems ?? [])]),
    locales: extension.locales ? Object.freeze({ ...extension.locales }) : undefined,
  });
  extensions.set(extension.id, frozen);

  return () => {
    if (extensions.get(extension.id) === frozen) {
      extensions.delete(extension.id);
    }
  };
};

export const getFrontendExtensions = (): FrontendExtension[] => [...extensions.values()];

export const getFrontendExtensionRoutes = (): FrontendExtensionRoute[] =>
  getFrontendExtensions().flatMap((extension) => extension.routes ?? []);

export const getFrontendExtensionNavItems = (): FrontendExtensionNavItem[] =>
  getFrontendExtensions().flatMap((extension) => extension.navItems ?? []);

/**
 * Merges extension translations into i18next without overwriting core keys.
 */
export const applyFrontendExtensionLocales = (
  i18n: FrontendExtensionI18n,
  source: readonly FrontendExtension[] = getFrontendExtensions(),
): void => {
  for (const extension of source) {
    for (const [language, bundle] of Object.entries(extension.locales ?? {})) {
      i18n.addResourceBundle(language, 'translation', bundle, true, false);
    }
  }
};

/** Test helper: removes every registered extension. */
export const resetFrontendExtensionsForTests = (): void => {
  extensions.clear();
};
