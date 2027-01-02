import express from 'express';
import { jest } from '@jest/globals';

// A function declaration rather than a `const` so the `jest.mock` factory can
// reference it even if the import below is moved above this point.
function eePrincipalSentinel(_req: unknown, _res: unknown, next: () => void): void {
  next();
}

// Replacing the Enterprise principal middleware with a named sentinel makes its
// position in the router stack observable without standing up a database-backed
// Enterprise runtime.
jest.mock('../../src/features/rbac/principalMiddleware.js', () => ({
  createRbacPrincipalMiddleware: () => eePrincipalSentinel,
}));

// openid-client ships ESM-only and breaks the ts-jest transform, so it is
// stubbed to let the real controllers load.
jest.mock('openid-client', () => ({}));

import { initRoutes } from '../../src/routes/index.js';

type ExpressLayer = {
  handle?: unknown;
  name?: string;
  route?: { path: string | string[] };
};

type ExpressLayerHandle = { stack?: ExpressLayer[] };

const findAuthenticatedRouter = (app: express.Application): ExpressLayerHandle => {
  const appRouter = (app as express.Application & { _router?: { stack?: ExpressLayer[] } })._router;
  const apiRouterLayer = appRouter?.stack?.find(
    (layer) => layer.name === 'router' && layer.handle?.stack,
  );
  const apiRouter = apiRouterLayer?.handle as ExpressLayerHandle | undefined;
  const authenticatedRouterLayer = apiRouter?.stack?.find(
    (layer) => layer.name === 'router' && layer.handle?.stack,
  );

  if (!authenticatedRouterLayer?.handle?.stack) {
    throw new Error('Expected initRoutes to mount an authenticated API sub-router');
  }

  return authenticatedRouterLayer.handle as ExpressLayerHandle;
};

describe('Enterprise principal middleware ordering', () => {
  it('registers no management route ahead of the principal middleware', async () => {
    const app = express();

    await initRoutes(app);

    const stack = findAuthenticatedRouter(app).stack ?? [];
    const principalIndex = stack.findIndex((layer) => layer.handle === eePrincipalSentinel);
    expect(principalIndex).toBeGreaterThanOrEqual(0);

    // A route registered ahead of the middleware has no seeded authorization
    // memo, so the evaluator denies a management action for want of a role and
    // a data-plane request would be decided from the stored `users."isAdmin"`
    // column. That is fail-open for a user whose Administrator role was removed.
    const routesAhead = stack
      .slice(0, principalIndex)
      .filter((layer) => layer.route !== undefined)
      .map((layer) => layer.route?.path);

    expect(routesAhead).toEqual([]);
  });

  it('registers /cluster behind the principal middleware', async () => {
    const app = express();

    await initRoutes(app);

    const stack = findAuthenticatedRouter(app).stack ?? [];
    const principalIndex = stack.findIndex((layer) => layer.handle === eePrincipalSentinel);
    const clusterIndex = stack.findIndex((layer) => layer.route?.path === '/cluster');

    // Reserved synthetic identities such as `guest` and `system` have no `users`
    // row, so ahead of the middleware they resolve to no role at all and the
    // non-delegatable `diagnostics.read` action would 403 them.
    expect(principalIndex).toBeGreaterThanOrEqual(0);
    expect(clusterIndex).toBeGreaterThan(principalIndex);
  });
});
