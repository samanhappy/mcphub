# TypeScript and frontend conventions

- Use `.js` extensions for relative ESM imports, including in TypeScript files.
- Keep TypeScript strict; narrow types or define shared types instead of using `any` as a workaround.
- Write code comments in English.
- Follow the repository formatter: two-space indentation and single quotes. Use the flat [eslint.config.mjs](../../eslint.config.mjs) ESLint configuration.
- Name services and DAOs with `Service` and `Dao` suffixes.
- Name React components and their files in `PascalCase`; name utility modules in `camelCase`.
- Put shared types in [src/types/](../../src/types/) instead of redefining DTOs locally.
- When adding a translation key, add it to every locale file in `locales/`: `locales/en.json`, `locales/es.json`, `locales/fr.json`, `locales/ru.json`, `locales/tr.json`, `locales/vi.json`, and `locales/zh.json`. The backend discovers locales from the directory (see [src/utils/i18n.ts](../../src/utils/i18n.ts)), but the frontend registers each locale explicitly in [frontend/src/i18n.ts](../../frontend/src/i18n.ts) and lists it in both [frontend/src/components/ui/LanguageSwitch.tsx](../../frontend/src/components/ui/LanguageSwitch.tsx) and [frontend/src/components/settings/GeneralSettingsSection.tsx](../../frontend/src/components/settings/GeneralSettingsSection.tsx).

## Frontend extension modules

- Optional dashboard modules can add pages, sidebar items and translations without editing the core router, sidebar or `locales/` files. Create `frontend/src/<module>/extension.ts` (or `.tsx`) and call `registerFrontendExtension` from [frontend/src/extensions/registry.ts](../../frontend/src/extensions/registry.ts) at module evaluation time; [loadExtensions.ts](../../frontend/src/extensions/loadExtensions.ts) discovers these entry files with `import.meta.glob` before the app renders.
- Load extension pages with `React.lazy`. Extension routes render inside the authenticated layout; `canAccess` only hides UI, so the backend must still enforce authorization for every extension API.
- Registration rejects invalid IDs, duplicate route paths or navigation IDs and any path whose first segment belongs to the core dashboard or backend (`RESERVED_EXTENSION_PATH_SEGMENTS`). Extension translations merge into the `translation` namespace without overwriting core keys.
- A navigation item may name a built-in sidebar item in `after` to sit directly under it, for example `after: 'users'`. The anchor must belong to the same `section` (`ANCHORABLE_EXTENSION_NAV_ITEMS`); without `after` the item follows every built-in item of its section. `tests/frontend/frontendExtensions.test.ts` asserts the anchor map still matches `SIDEBAR_SECTIONS`, because the sidebar registry already imports the extension registry and the map cannot be derived from it.

## User roles

- The user forms render the roles offered by the active `RoleProvider` and merge the provider's request fields into the user payload, so the forms never choose a role field themselves and a role change costs no extra request. `AddUserForm` and `EditUserForm` get those fields from [useRoleControl.ts](../../frontend/src/roles/useRoleControl.ts).
- The built-in provider ([legacyProvider.ts](../../frontend/src/roles/legacyProvider.ts)) maps two roles onto the legacy `isAdmin` column. A deployment that manages roles elsewhere registers its own provider with `registerRoleProvider` from [registry.ts](../../frontend/src/roles/registry.ts), following the multi-strategy SPI contract: unique ID, `'legacy'` reserved, idempotent unregister.
- Fail closed on roles. `resolveRoleProvider` returns `null` when more than one provider is registered, and the control reports `unavailable` when the provider throws or cannot offer the user's current role. An unavailable control contributes no role fields, and it blocks user creation instead of creating a user with an unknown role.
- `loadRoles` returns the roles and the selected one in a single call, and `buildRolePayload` returns the request fields that carry a role. A provider that needs a separate endpoint cannot be expressed; extend the user payload through the backend instead of adding a second request.
- The users table role column shows the role the active provider reports through `getRolesForUsers`, which answers for the whole list in one call; it never falls back to `isAdmin`. [useRoleLabels.ts](../../frontend/src/roles/useRoleLabels.ts) reports `unavailable` when the provider cannot be resolved or fails, and the column then shows `—`.

## Backend runtime logging

- Use the shared [logger](../../src/utils/logger.ts) for application logs at every level. Emit one event per physical line in the terminal and one record per event in the dashboard log stream.
- Pass a short message and structured fields as separate arguments. [LogService](../../src/services/logService.ts) renders fields as compact JSON and escapes line breaks in text and stack traces. Use the existing redaction and error-summary helpers for sensitive and upstream data.

## UI controls: Switch vs. checkbox

- Use the shared `Switch` component ([ToggleGroup.tsx](../../frontend/src/components/ui/ToggleGroup.tsx), backed by `.hub-switch` in [index.css](../../frontend/src/index.css)) for all standalone binary on/off toggles — including feature flags, enable/disable switches, boolean settings, runtime options, and boolean form fields.
- Use `SettingsToggleRow` ([SettingsPrimitives.tsx](../../frontend/src/components/settings/SettingsPrimitives.tsx)) for full-width setting rows inside settings cards; use `<Switch size="regular">` for standalone configuration cards, `<Switch size="card">` for card headers, and `<Switch size="compact">` for inline toggles, modals, and form subsections.
- Always pair `Switch` with an accessible name (`id` + `<label htmlFor>`, `aria-labelledby`, or `aria-label`) and `aria-describedby` when descriptive text is present.
- Reserve `<input type="checkbox">` strictly for multi-select item checklists (users, groups, servers, skills, capabilities, parameters, fields) and explicit opt-in confirmations before destructive or overwriting actions.

## Settings and feature management

- When adding user-facing configuration, provide matching controls in the existing settings UI, including defaults, validation, permission checks, and translations. Configuration-file or API support alone does not complete a dashboard-managed feature.
- When a feature creates user-managed state such as application authorizations, provide a discoverable page to inspect and revoke it. Keep personal controls available to ordinary authenticated users and restrict global settings to their existing permissions.
- Verify saving and reloading settings and the relevant management actions in a running browser. Include screenshots in the PR as required by [git-and-contribution.md](git-and-contribution.md).
