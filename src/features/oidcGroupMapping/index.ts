import { getAppDataSource, isDatabaseInitialized } from '../../db/connection.js';
import { registerReplicaWatchedTable } from '../../db/replicaSchema.js';
import { registerOidcSignInReconciler } from '../../services/oidcSignInReconciler.js';
import { registerUserGroupDeleteGuard } from '../../services/userGroupService.js';
import { getAuditDao, isAuditLoggingEnabled } from '../../dao/DaoFactory.js';
import { logger } from '../../utils/logger.js';
import { EeOidcGroupMappingRepository } from './repository.js';
import {
  ensureEeOidcGroupMappingSchema,
  verifyEeOidcGroupMappingSchemaExists,
} from './schema.js';
import { EeOidcGroupMappingService } from './service.js';
import {
  EE_OIDC_GROUP_MAPPING_STRATEGY_ID,
  EE_OIDC_GROUP_MAPPING_TABLE_LIST,
  EE_OIDC_GROUP_MAPPING_TABLES,
} from './types.js';

export interface EeOidcGroupMappingRuntime {
  readonly repository: EeOidcGroupMappingRepository;
  readonly service: EeOidcGroupMappingService;
  shutdown(): Promise<void>;
}

let activeRuntime: EeOidcGroupMappingRuntime | null = null;

const isDatabaseModeConfigured = (): boolean =>
  process.env.USE_DB !== undefined ? process.env.USE_DB === 'true' : Boolean(process.env.DB_URL);

export const getEeOidcGroupMappingRuntime = (): EeOidcGroupMappingRuntime | null => activeRuntime;

export const initializeEeOidcGroupMapping =
  async (): Promise<EeOidcGroupMappingRuntime | null> => {
    if (activeRuntime) {
      return activeRuntime;
    }

    if (!isDatabaseModeConfigured() || !isDatabaseInitialized()) {
      return null;
    }

    const dataSource = getAppDataSource();
    const skipDdl = process.env.DB_SYNCHRONIZE === 'false';

    if (!skipDdl) {
      await ensureEeOidcGroupMappingSchema(dataSource);
    } else {
      const check = await verifyEeOidcGroupMappingSchemaExists(dataSource);
      if (!check.ready) {
        if (check.missingTables.length === EE_OIDC_GROUP_MAPPING_TABLE_LIST.length) {
          logger.warn(
            `[ee-oidc-group-mapping] Tables missing (${check.missingTables.join(', ')}) with DB_SYNCHRONIZE=false; Enterprise OIDC Group Mapping stays unavailable`,
          );
          return null;
        }
        throw new Error(
          `Incomplete OIDC Group Mapping schema: missing ${check.missingTables.join(', ')} while DB_SYNCHRONIZE=false. Apply docs/migrations/0027-oidc-group-mapping.sql before starting.`,
        );
      }
    }

    const repository = new EeOidcGroupMappingRepository(() => getAppDataSource());
    const service = new EeOidcGroupMappingService({
      repository,
      recordReconcileAudit: async (event) => {
        if (!isAuditLoggingEnabled()) return;
        const auditDao = getAuditDao();
        if (!auditDao) return;
        try {
          await auditDao.create({
            actorUsername: event.username,
            actorVia: 'sso',
            action: 'ee.oidc_group_mapping.reconcile',
            targetType: 'user_group',
            targetId: event.username,
            outcome: event.outcome,
            detail: {
              providerId: event.providerId,
              reasonCode: event.reasonCode,
              ...(event.addedCount !== undefined ? { addedCount: event.addedCount } : {}),
              ...(event.removedCount !== undefined ? { removedCount: event.removedCount } : {}),
            },
          });
        } catch {
          logger.warn('[ee-oidc-group-mapping] Failed to write reconcile audit event', {
            providerId: event.providerId,
            reasonCode: event.reasonCode,
          });
        }
      },
    });

    const unregisterReconciler = registerOidcSignInReconciler({
      id: EE_OIDC_GROUP_MAPPING_STRATEGY_ID,
      reconcile: (input) => service.reconcileSignIn(input),
    });
    const unregisterDeleteGuard = registerUserGroupDeleteGuard(
      EE_OIDC_GROUP_MAPPING_STRATEGY_ID,
      (group) => service.checkUserGroupDeleteGuard(group),
    );
    const unregisterWatchConfig = registerReplicaWatchedTable(EE_OIDC_GROUP_MAPPING_TABLES.config);
    const unregisterWatchMappings = registerReplicaWatchedTable(
      EE_OIDC_GROUP_MAPPING_TABLES.mappings,
    );

    const runtime: EeOidcGroupMappingRuntime = {
      repository,
      service,
      async shutdown() {
        unregisterReconciler();
        unregisterDeleteGuard();
        unregisterWatchConfig();
        unregisterWatchMappings();
        if (activeRuntime === runtime) {
          activeRuntime = null;
        }
      },
    };

    activeRuntime = runtime;
    return runtime;
  };

export const shutdownEeOidcGroupMapping = async (): Promise<void> => {
  if (!activeRuntime) return;
  await activeRuntime.shutdown();
};

export { createOidcGroupMappingRouter } from './routes.js';
export { EeOidcGroupMappingError, EeOidcGroupMappingService } from './service.js';
export { EeOidcGroupMappingRepository } from './repository.js';
export * from './types.js';
