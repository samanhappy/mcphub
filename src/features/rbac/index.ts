import { getAppDataSource, isDatabaseInitialized } from '../../db/connection.js';
import { registerAuthorizationEvaluator } from '../../services/authorization/index.js';
import { logger } from '../../utils/logger.js';
import { RbacEvaluator } from './evaluator.js';
import { EeRbacRepository } from './repository.js';
import {
  areBuiltinRolesSeeded,
  ensureEeRbacSchema,
  seedBuiltinRoles,
  verifyEeRbacSchemaExists,
} from './schema.js';
import { EeRbacService } from './service.js';
import { EE_RBAC_TABLE_LIST } from './types.js';

export interface EeRbacRuntime {
  readonly repository: EeRbacRepository;
  readonly service: EeRbacService;
  readonly evaluator: RbacEvaluator;
  shutdown(): Promise<void>;
}

let activeRuntime: EeRbacRuntime | null = null;

const isDatabaseModeConfigured = (): boolean =>
  process.env.USE_DB !== undefined ? process.env.USE_DB === 'true' : Boolean(process.env.DB_URL);

export const getEeRbacRuntime = (): EeRbacRuntime | null => activeRuntime;

/**
 * Initializes Enterprise RBAC persistence, activates the model and
 * registers its evaluator through the upstream multi-strategy SPI.
 *
 * There is no deactivated state to serve in: activation happens here, so a
 * deployment either enforces the model or refuses to start.
 *
 * Fail-closed guarantees:
 * - A partially migrated schema throws instead of silently degrading to the
 *   legacy `isAdmin` column.
 * - A preflight that cannot produce an enabled Administrator throws instead of
 *   serving a deployment whose management plane nobody can administer.
 */
export const initializeEeRbac = async (): Promise<EeRbacRuntime | null> => {
  if (activeRuntime) {
    return activeRuntime;
  }

  if (!isDatabaseModeConfigured() || !isDatabaseInitialized()) {
    return null;
  }

  const dataSource = getAppDataSource();
  const skipDdl = process.env.DB_SYNCHRONIZE === 'false';

  if (!skipDdl) {
    await ensureEeRbacSchema(dataSource);
  } else {
    const check = await verifyEeRbacSchemaExists(dataSource);
    if (!check.ready) {
      if (check.missingTables.length === EE_RBAC_TABLE_LIST.length) {
        logger.warn(
          `[ee-rbac] Tables missing (${check.missingTables.join(', ')}) with DB_SYNCHRONIZE=false; Enterprise RBAC stays unavailable`,
        );
        return null;
      }
      throw new Error(
        `Incomplete Enterprise RBAC schema: missing ${check.missingTables.join(', ')} while DB_SYNCHRONIZE=false. Apply docs/migrations/0025-rbac.sql before starting serving replicas.`,
      );
    }
    // The documented migration creates the schema but deliberately leaves the
    // protected built-in roles to the service, so a freshly migrated replica
    // would otherwise never be able to activate. Seeding is idempotent DML and
    // only runs while a built-in role is missing, so a replica that already has
    // them stays read-only on boot. It runs in one transaction so a crash cannot
    // leave a role row behind that would suppress the repair on the next boot.
    if (!(await areBuiltinRolesSeeded(dataSource))) {
      await dataSource.transaction(async (manager) => {
        await seedBuiltinRoles(manager);
      });
    }
  }

  const repository = new EeRbacRepository(() => getAppDataSource());
  const service = new EeRbacService({ repository });

  const state = await repository.getState();
  if (!state) {
    // Without the marker row the principal middleware refuses every
    // authenticated request, so this must fail loudly at startup instead.
    throw new Error(
      'Enterprise RBAC state row is missing. Apply docs/migrations/0025-rbac.sql before starting serving replicas.',
    );
  }

  let activated = state.activated;
  if (!activated) {
    const preflight = await service.runPreflight();
    if (!preflight.ok) {
      throw new Error(
        `Enterprise RBAC cannot activate at startup: ${preflight.issues
          .map((issue) => `${issue.code} (${issue.message})`)
          .join('; ')}`,
      );
    }
    await service.activate();
    activated = true;
  }

  const evaluator = new RbacEvaluator(repository);

  const unregisterEvaluator = registerAuthorizationEvaluator(evaluator);

  const runtime: EeRbacRuntime = {
    repository,
    service,
    evaluator,
    shutdown: async () => {
      unregisterEvaluator();
      if (activeRuntime === runtime) {
        activeRuntime = null;
      }
    },
  };

  activeRuntime = runtime;
  logger.info('[ee-rbac] Enterprise RBAC initialized', {
    activated,
    schemaVersion: state.schemaVersion,
  });

  return runtime;
};

export const shutdownEeRbac = async (): Promise<void> => {
  if (activeRuntime) {
    await activeRuntime.shutdown();
  }
};

export * from './types.js';
export * from './schema.js';
export * from './repository.js';
export * from './service.js';
export * from './evaluator.js';
export * from './principalMiddleware.js';
export * from './routes.js';
