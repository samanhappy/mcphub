import i18n from '../i18n';
import { applyFrontendExtensionLocales } from './registry';

// Evaluate optional extension entry modules (`src/<module>/extension.ts[x]`)
// at build time. Each entry calls `registerFrontendExtension` while it is
// evaluated, so this module must be imported before the app renders. Builds
// without any extension entry resolve this glob to an empty object.
import.meta.glob('../*/extension.{ts,tsx}', { eager: true });

applyFrontendExtensionLocales(i18n);
