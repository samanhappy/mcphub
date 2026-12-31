import { hasBackendExtension, registerBackendExtension } from './registry.js';
import { BUILTIN_FEATURES_EXTENSION } from '../features/index.js';

/**
 * Idempotently registers MCPHub's built-in backend extensions.
 *
 * Forks can register additional custom extensions here (or in a separate
 * module imported from here) without modifying `src/server.ts` or
 * `src/routes/index.ts`.
 */
export const registerBuiltinBackendExtensions = (): void => {
  if (!hasBackendExtension(BUILTIN_FEATURES_EXTENSION.id)) {
    registerBackendExtension(BUILTIN_FEATURES_EXTENSION);
  }
};
