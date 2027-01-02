import { dirname, join } from 'node:path';
import { getSettingsPath } from '../../config/index.js';
import { getAppDataSource, isDatabaseInitialized } from '../../db/connection.js';
import { registerReplicaWatchedTable } from '../../db/replicaSchema.js';
import { registerReplicaRefreshListener } from '../../services/replicaService.js';
import { logger } from '../../utils/logger.js';
import { EeFederationOrchestrator } from './orchestrator.js';
import { ensureEeFederationSchema, verifyEeFederationSchemaExists } from './schema.js';
import {
  JsonEeFederationStore,
  PostgresEeFederationStore,
  type EeFederationStore,
} from './store.js';
import { registerEntraOboStrategy } from './strategies/entraObo.js';
import { registerKeycloakRfc8693Strategy } from './strategies/rfc8693.js';
import { EE_FEDERATION_TABLES, EE_FEDERATION_TABLE_LIST } from './types.js';

export interface EeIdentityFederationRuntime {
  readonly store: EeFederationStore;
  readonly orchestrator: EeFederationOrchestrator;
  readonly storageMode: 'postgres' | 'json';
  shutdown(): Promise<void>;
}

let activeRuntime: EeIdentityFederationRuntime | null = null;

export const isEeIdentityFederationFeatureEnabled = (
  env: NodeJS.ProcessEnv = process.env,
): boolean =>
  env.MCPHUB_IDENTITY_FEDERATION_ENABLED === 'true' ||
  env.MCPHUB_EE_IDENTITY_FEDERATION_ENABLED === 'true';

const isDatabaseModeConfigured = (): boolean =>
  process.env.USE_DB !== undefined ? process.env.USE_DB === 'true' : Boolean(process.env.DB_URL);

export const getEeIdentityFederationRuntime = (): EeIdentityFederationRuntime | null =>
  activeRuntime;

/**
 * Opt-in initialization for Enterprise Identity Federation (Keycloak RFC 8693
 * and Microsoft Entra ID v2.0 OBO).
 *
 * Remains completely inactive unless `MCPHUB_EE_IDENTITY_FEDERATION_ENABLED=true`.
 */
export const initializeEeIdentityFederation = async (): Promise<
  EeIdentityFederationRuntime | null
> => {
  if (activeRuntime) {
    return activeRuntime;
  }

  if (!isEeIdentityFederationFeatureEnabled()) {
    return null;
  }

  let store: EeFederationStore;
  let storageMode: 'postgres' | 'json';

  if (isDatabaseModeConfigured() && isDatabaseInitialized()) {
    const dataSource = getAppDataSource();
    const skipDdl = process.env.DB_SYNCHRONIZE === 'false';
    if (!skipDdl) {
      await ensureEeFederationSchema(dataSource);
    } else {
      const check = await verifyEeFederationSchemaExists(dataSource);
      if (!check.ready) {
        if (check.missingTables.length === EE_FEDERATION_TABLE_LIST.length) {
          logger.warn(
            `[ee-federation] Tables missing (${check.missingTables.join(', ')}) with DB_SYNCHRONIZE=false; Enterprise Identity Federation stays unavailable`,
          );
          return null;
        }
        throw new Error(
          `Incomplete Identity Federation schema: missing ${check.missingTables.join(', ')} while DB_SYNCHRONIZE=false. Apply docs/migrations/0026-identity-federation.sql before starting serving replicas.`,
        );
      }
    }
    store = new PostgresEeFederationStore(dataSource);
    storageMode = 'postgres';
  } else {
    const filePath = join(dirname(getSettingsPath()), 'ee-identity-federation.json');
    store = new JsonEeFederationStore(filePath);
    storageMode = 'json';
  }

  const orchestrator = new EeFederationOrchestrator({
    store,
    enabled: () => isEeIdentityFederationFeatureEnabled(),
  });
  await orchestrator.reload();

  registerKeycloakRfc8693Strategy(orchestrator);
  registerEntraOboStrategy(orchestrator);

  if (storageMode === 'postgres') {
    orchestrator.trackUnregister(registerReplicaWatchedTable(EE_FEDERATION_TABLES.providers));
    orchestrator.trackUnregister(registerReplicaWatchedTable(EE_FEDERATION_TABLES.targets));
    orchestrator.trackUnregister(
      registerReplicaRefreshListener(() => orchestrator.reload()),
    );
  }

  const runtime: EeIdentityFederationRuntime = {
    store,
    orchestrator,
    storageMode,
    async shutdown() {
      orchestrator.shutdown();
    },
  };
  activeRuntime = runtime;
  logger.info(`[ee-federation] Enterprise Identity Federation initialized (${storageMode} storage)`);
  return runtime;
};

export const shutdownEeIdentityFederation = async (): Promise<void> => {
  const current = activeRuntime;
  activeRuntime = null;
  if (current) {
    await current.shutdown();
  }
};

export { createIdentityFederationRouter } from './routes.js';
export { EeFederationOrchestrator } from './orchestrator.js';
export { registerKeycloakRfc8693Strategy, RFC8693_STRATEGY_ID } from './strategies/rfc8693.js';
export { registerEntraOboStrategy, ENTRA_OBO_STRATEGY_ID } from './strategies/entraObo.js';
