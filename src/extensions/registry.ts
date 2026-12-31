import type { Router } from 'express';
import { logger } from '../utils/logger.js';

/**
 * Contract for compile-time backend extensions (built-in governance modules or
 * fork customizations).
 *
 * Extensions register once via `registerBackendExtension()` and plug cleanly
 * into startup (`initialize`), authenticated management principal resolution
 * (`registerPrincipalMiddleware`), authenticated API routing (`registerRoutes`),
 * and graceful teardown (`shutdown`) without modifying `src/server.ts` or
 * `src/routes/index.ts`.
 */
export interface BackendExtension {
  /** Unique extension identifier (e.g. `builtin-governance`, `acme-audit`). */
  readonly id: string;
  /** Optional startup hook run after core database & user-group setup. */
  initialize?: () => void | Promise<void>;
  /**
   * Optional middleware mounted on the authenticated `/api` router ahead of
   * every management route (including `/cluster`).
   */
  registerPrincipalMiddleware?: (authenticatedRouter: Router) => void;
  /** Optional routes mounted on the authenticated `/api` router. */
  registerRoutes?: (authenticatedRouter: Router) => void;
  /**
   * Optional teardown hook run in reverse registration order (LIFO) during
   * graceful shutdown, before closing the database pool.
   */
  shutdown?: () => void | Promise<void>;
}

const extensions = new Map<string, BackendExtension>();

const validateExtension = (extension: BackendExtension): void => {
  if (!extension || typeof extension.id !== 'string' || extension.id.trim().length === 0) {
    throw new Error('BackendExtension must declare a non-empty id');
  }
  if (extensions.has(extension.id)) {
    throw new Error(`BackendExtension "${extension.id}" is already registered`);
  }
};

/**
 * Registers a backend extension and returns an idempotent unregister callback.
 */
export const registerBackendExtension = (extension: BackendExtension): (() => void) => {
  validateExtension(extension);
  const frozen = Object.freeze({ ...extension });
  extensions.set(extension.id, frozen);

  return () => {
    if (extensions.get(extension.id) === frozen) {
      extensions.delete(extension.id);
    }
  };
};

export const getBackendExtensions = (): BackendExtension[] => [...extensions.values()];

export const hasBackendExtension = (id: string): boolean => extensions.has(id);

export const initializeBackendExtensions = async (): Promise<void> => {
  for (const extension of extensions.values()) {
    if (extension.initialize) {
      await extension.initialize();
    }
  }
};

export const registerBackendExtensionPrincipalMiddlewares = (
  authenticatedRouter: Router,
): void => {
  for (const extension of extensions.values()) {
    if (extension.registerPrincipalMiddleware) {
      extension.registerPrincipalMiddleware(authenticatedRouter);
    }
  }
};

export const registerBackendExtensionRoutes = (authenticatedRouter: Router): void => {
  for (const extension of extensions.values()) {
    if (extension.registerRoutes) {
      extension.registerRoutes(authenticatedRouter);
    }
  }
};

/**
 * Tears down registered backend extensions in reverse registration order (LIFO).
 * Errors from individual extensions are logged so remaining extensions still
 * run their teardown hooks.
 */
export const shutdownBackendExtensions = async (): Promise<void> => {
  const ordered = [...extensions.values()].reverse();
  for (const extension of ordered) {
    if (!extension.shutdown) continue;
    try {
      await extension.shutdown();
    } catch (error) {
      logger.error(`[SHUTDOWN] Error shutting down backend extension "${extension.id}"`, error);
    }
  }
};

/** Test helper: removes every registered backend extension. */
export const clearBackendExtensionsForTest = (): void => {
  extensions.clear();
};
