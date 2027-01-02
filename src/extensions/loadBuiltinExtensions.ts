/**
 * Idempotently registers MCPHub's built-in backend extensions.
 *
 * Forks and built-in feature modules can register extensions here via
 * `registerBackendExtension()` without modifying `src/server.ts` or
 * `src/routes/index.ts`.
 */
export const registerBuiltinBackendExtensions = (): void => {
  // Built-in backend extensions are registered here.
};
