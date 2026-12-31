import type { Router } from 'express';
import type { BackendExtension } from '../extensions/registry.js';
import {
  createRbacPrincipalMiddleware,
  createRbacRouter,
  getEeRbacRuntime,
  initializeEeRbac,
  shutdownEeRbac,
} from './rbac/index.js';
import {
  initializeEeInboundConnectors,
  shutdownEeInboundConnectors,
} from './inboundConnectors/index.js';
import {
  createIdentityFederationRouter,
  getEeIdentityFederationRuntime,
  initializeEeIdentityFederation,
  shutdownEeIdentityFederation,
} from './identityFederation/index.js';
import {
  createOidcGroupMappingRouter,
  getEeOidcGroupMappingRuntime,
  initializeEeOidcGroupMapping,
  shutdownEeOidcGroupMapping,
} from './oidcGroupMapping/index.js';

/**
 * Single startup assembly point for Enterprise Edition capabilities (ADR 0001).
 * Invoked from `AppServer.initialize()` before serving API or MCP traffic.
 */
export const initializeEnterprise = async (): Promise<void> => {
  await initializeEeRbac();
  initializeEeInboundConnectors();
  await initializeEeIdentityFederation();
  await initializeEeOidcGroupMapping();
};

/**
 * Installs the Enterprise principal middleware on the authenticated router.
 *
 * It must run before every management route so `isAdmin` is derived from the
 * assigned role rather than read from the stored column, and so the management
 * invariants the shared routes cannot express are enforced.
 */
export const registerEnterprisePrincipalMiddleware = (authenticatedRouter: Router): void => {
  authenticatedRouter.use(
    createRbacPrincipalMiddleware({ getRuntime: () => getEeRbacRuntime() }),
  );
};

/**
 * Mount Enterprise Edition API routers onto the authenticated `/api` router (ADR 0001).
 * Invoked from `initRoutes()` in `src/routes/index.ts`.
 */
export const registerEnterpriseRoutes = (authenticatedRouter: Router): void => {
  const rbacRouter = createRbacRouter({ getRuntime: () => getEeRbacRuntime() });
  const federationRouter = createIdentityFederationRouter({
    getRuntime: () => getEeIdentityFederationRuntime(),
  });
  const oidcGroupMappingRouter = createOidcGroupMappingRouter({
    getRuntime: () => getEeOidcGroupMappingRuntime(),
  });

  // Primary API routes
  authenticatedRouter.use('/rbac', rbacRouter);
  authenticatedRouter.use('/identity-federation', federationRouter);
  authenticatedRouter.use('/oidc-group-mapping', oidcGroupMappingRouter);

  // Backward-compatible legacy aliases
  authenticatedRouter.use('/ee/rbac', rbacRouter);
  authenticatedRouter.use('/ee/identity-federation', federationRouter);
  authenticatedRouter.use('/ee/oidc-group-mapping', oidcGroupMappingRouter);
};

/**
 * Graceful teardown for Enterprise Edition capabilities (ADR 0001).
 * Invoked from `AppServer.shutdown()` before closing the database pool.
 */
export const shutdownEnterprise = async (): Promise<void> => {
  await shutdownEeOidcGroupMapping();
  await shutdownEeIdentityFederation();
  shutdownEeInboundConnectors();
  await shutdownEeRbac();
};

export const BUILTIN_FEATURES_EXTENSION: BackendExtension = {
  id: 'builtin-features',
  initialize: initializeEnterprise,
  registerPrincipalMiddleware: registerEnterprisePrincipalMiddleware,
  registerRoutes: registerEnterpriseRoutes,
  shutdown: shutdownEnterprise,
};

export {
  initializeEeOidcGroupMapping,
  shutdownEeOidcGroupMapping,
  getEeOidcGroupMappingRuntime,
} from './oidcGroupMapping/index.js';

export {
  initializeEeIdentityFederation,
  shutdownEeIdentityFederation,
  getEeIdentityFederationRuntime,
} from './identityFederation/index.js';

export {
  initializeEeInboundConnectors,
  shutdownEeInboundConnectors,
} from './inboundConnectors/index.js';

export {
  initializeEeRbac,
  shutdownEeRbac,
  getEeRbacRuntime,
} from './rbac/index.js';
