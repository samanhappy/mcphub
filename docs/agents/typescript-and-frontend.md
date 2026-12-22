# TypeScript and frontend conventions

- Use `.js` extensions for relative ESM imports, including in TypeScript files.
- Keep TypeScript strict; narrow types or define shared types instead of using `any` as a workaround.
- Write code comments in English.
- Follow the repository formatter: two-space indentation and single quotes. Use the flat [eslint.config.mjs](../../eslint.config.mjs) ESLint configuration.
- Name services and DAOs with `Service` and `Dao` suffixes.
- Name React components and their files in `PascalCase`; name utility modules in `camelCase`.
- Put shared types in [src/types/](../../src/types/) instead of redefining DTOs locally.
- Keep translation keys and interpolation placeholders in sync across the JSON files in `locales/`. To add a language, add a catalog named for its canonical BCP 47 language tag (for example, `pt-BR.json`). Vite checks filenames with `Intl.getCanonicalLocales`. The backend discovers catalogs at startup and Vite bundles them at build time. The dashboard language switcher and general settings use the same set of bundled languages.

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

## Dashboard layout

Design primarily for desktop. Verify changes in a browser at desktop, short-window, and phone sizes. Check that content remains readable without overlap and that users can reach and operate all controls.

### Cards and actions

- Show the information users need to identify and compare items. Omit repeated totals and empty categories unless zero conveys a meaningful state, such as no available tools.
- Use localized short labels beside the item name for visibility and status when space permits. Keep longer explanations accessible without relying on hover alone.
- In equal-height grids, prefer a popover for brief, read-only details. Forms and long lists can expand inline when users need room to work. Verify that opening a popover leaves neighboring cards in place, stays within the viewport, and supports dismissal with Escape and an outside click.
- Prefer one entry point when actions open the same management dialog on different tabs. Keep separate shortcuts when they serve distinct tasks or permissions.
- Match icon size and placement across peer actions. Use a neutral color for icon-only delete buttons at rest and the danger color on hover and keyboard focus. Keep destructive confirmation actions clearly marked.

### Responsive tables

- Data tables must fit the viewport at every width. Do not wrap them in `overflow-x-auto` with a fixed `min-width`; horizontal scrolling hides row actions and reads as a defect.
- Keep row actions in a fixed-width column that stays visible at every width, and let clicking the row open the detail view as a fallback. Hide secondary columns progressively instead of scrolling.
- Two sanctioned patterns: CSS grid rows with `@container` column tiers (the card gets `@container`, rows use a `hub-grid-*` class from [index.css](../../frontend/src/index.css)), or `table-fixed` with `truncate` cells and `title` tooltips. Hidden cells must drop out of layout (`hidden @[Npx]:table-cell` / `flex` / `block`), and the column template at each tier must match the cells visible at that tier.
- Collapse a text button into an icon button with `aria-label` and `title` on narrow cards rather than dropping the action.
- Verify by measuring overflow (`scrollWidth` vs `clientWidth`) and checking for clipped controls at desktop, tablet, and phone widths, not by eye alone.

### Full-height viewers

- Dedicated full-height viewers — a log stream ([LogsPage](../../frontend/src/pages/LogsPage.tsx) + [LogViewer](../../frontend/src/components/LogViewer.tsx)) or a file reader ([SkillsPage](../../frontend/src/pages/SkillsPage.tsx) + [SkillFileBrowser](../../frontend/src/components/SkillFileBrowser.tsx)) — fill the available viewport and scroll internally. Never cap the scroll region at a hardcoded `calc(100vh - Npx)` or a fixed `vh`; the offset miscalibrates against the real chrome and leaves dead space below the card that grows with viewport height.
- Content pages (card grids, tables, forms) keep natural document flow. Do not stretch short content to fill the viewport — that only produces empty oversized cards. Reserve viewport-fill for views whose whole purpose is to devote the screen to one scrollable artifact.
- A `flex-1` / `min-h-full` chain alone does not constrain a scroll region: when an ancestor is content-sized (`height: auto`), intrinsic sizing lets the content win and the card grows past the viewport. Give the page root a definite height (`h-[calc(100dvh-96px)]` = 48px topbar + 24px content top padding + 24px bottom gutter), then `flex-1 min-h-0` down to the scroller. Cancel the shared [Content](../../frontend/src/components/layout/Content.tsx) wrapper's `pb-16` with a negative bottom margin (`-mb-10`) so the card lands one gutter above the viewport edge.
- Gate the fill behavior at a breakpoint that guarantees the multi-pane layout (`lg` for the two-pane skill reader), and keep natural stacked flow below it. Activating flex fill while the layout is still single-column traps the panes in a height band.
- Verify by measuring dead space (viewport height − card bottom) at several viewport heights and checking internal scroll, auto-scroll, and expanded sections — not by eye alone. See PR #1944.

## Custom CSS and Tailwind layering

- Custom classes in [index.css](../../frontend/src/index.css) are unlayered, while Tailwind v4 utilities live in `@layer utilities`. Unlayered rules win the cascade regardless of specificity, so a custom class that sets `display` (such as `.hub-btn` or `.hub-icon-btn`) overrides `hidden` and responsive variants like `@[580px]:hidden` applied to the same element.
- To show/hide such controls responsively, put the visibility classes on a plain wrapper element — for example a `<span className="hidden @[580px]:inline-flex">` around the text variant and `<span className="@[580px]:hidden">` around the icon variant — never on the styled control itself. Elements without a custom `display` rule hide normally.

## UI controls: Reuse shared components first

- When changing a recurring interaction, check equivalent controls on other pages. Put common behavior in shared components and visual states in shared CSS. Avoid per-page inline overrides and `!important`.
- Before introducing a new control or styling a raw HTML form element, check [frontend/src/components/ui/](../../frontend/src/components/ui/) and reuse the existing shared primitives (`Select`, `MultiSelect`, `Switch`, `Button`, `Badge`, `Pagination`, `ConfirmDialog`, `DeleteDialog`, `Toast`, etc.). Extend an existing shared component when a new variant or prop is genuinely needed instead of duplicating markup or styling locally.

## UI controls: Select

- Use the shared `Select` component ([Select.tsx](../../frontend/src/components/ui/Select.tsx), backed by `.hub-select-*` in [index.css](../../frontend/src/index.css)) for all single-choice dropdowns — including form fields, settings controls, toolbar filters, and page-size pickers. Do not add raw `<select>` elements in dashboard pages or components.
- Use `size="md"` (default, 32px height, matching `.hub-input`) for form fields and settings rows; use `size="sm"` (28px height) for compact toolbar filters, card inline selectors, and pagination page-size pickers. Pass `className="w-full"` when the select should span its container width, and `mutedWhenEmpty` for "All …" / placeholder empty-value options.
- Always pair `Select` with an accessible name (`id` + `<label htmlFor>`, `aria-labelledby`, or `aria-label`) and `aria-describedby` when helper text is present.
- Use `MultiSelect` ([MultiSelect.tsx](../../frontend/src/components/ui/MultiSelect.tsx)) for searchable multi-choice pickers.

## UI controls: Switch vs. checkbox

- Use the shared `Switch` component ([ToggleGroup.tsx](../../frontend/src/components/ui/ToggleGroup.tsx), backed by `.hub-switch` in [index.css](../../frontend/src/index.css)) for all standalone binary on/off toggles — including feature flags, enable/disable switches, boolean settings, runtime options, and boolean form fields.
- Use `SettingsToggleRow` ([SettingsPrimitives.tsx](../../frontend/src/components/settings/SettingsPrimitives.tsx)) for full-width setting rows inside settings cards; use `<Switch size="regular">` for standalone configuration cards, `<Switch size="card">` for card headers, and `<Switch size="compact">` for inline toggles, modals, and form subsections.
- Always pair `Switch` with an accessible name (`id` + `<label htmlFor>`, `aria-labelledby`, or `aria-label`) and `aria-describedby` when descriptive text is present.
- Reserve `<input type="checkbox">` strictly for multi-select item checklists (users, groups, servers, skills, capabilities, parameters, fields) and explicit opt-in confirmations before destructive or overwriting actions.

## Forms, dialogs, and copy

- Prevent browser credential autofill on non-login secret inputs: set `autoComplete="new-password"` on `type="password"` fields for API keys, tokens, secrets, and new/reset user passwords, and set `autoComplete="off"` on adjacent non-credential text inputs in the same form or settings section so switching tabs or opening modals does not silently trigger false dirty/`Unsaved` states. Reserve `autoComplete="current-password"` strictly for login and current-password verification inputs.
- Native `<dialog>` elements opened with `.showModal()` render in the browser top-layer above normal-DOM toasts (`ToastContext`). Close the dialog on successful mutation alongside calling `showToast(..., 'success')` so feedback is visible instead of hidden behind the backdrop. Support backdrop-click dismissal (`event.target === event.currentTarget` when not busy) and keep an explicit Close/Cancel button in the footer.
- Avoid vertical layout shift in centered dialogs: do not insert or remove extra rows or summary banners when toggling checkboxes. Communicate the consequence through the primary button's label and tone (for example, `Publish`, `Save`, or a `danger` `Unpublish`), and place any concise contextual hint in an existing fixed slot such as the footer's left side.
- Keep action labels concise when the surrounding page or dialog already names the object or domain (for example, `Publishing` instead of `Manage publication`; `Publish`, `Pause`, and `Resume` inside a publication dialog instead of repeating the object name).

## Settings and feature management

- When adding user-facing configuration, provide matching controls in the existing settings UI, including defaults, validation, permission checks, and translations. Configuration-file or API support alone does not complete a dashboard-managed feature.
- When a feature creates user-managed state such as application authorizations, provide a discoverable page to inspect and revoke it. Keep personal controls available to ordinary authenticated users and restrict global settings to their existing permissions.
- Verify saving and reloading settings and the relevant management actions in a running browser. Include screenshots in the PR as required by [git-and-contribution.md](git-and-contribution.md).
