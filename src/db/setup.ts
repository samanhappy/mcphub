import 'reflect-metadata';
import { initializeDatabaseMode } from '../utils/migration.js';
import { closeDatabase, getAppDataSource } from './connection.js';
import { installReplicaSchema, registerReplicaWatchedTable } from './replicaSchema.js';
import { registerBuiltinBackendExtensions } from '../extensions/loadBuiltinExtensions.js';
import {
  initializeBackendExtensions,
  shutdownBackendExtensions,
} from '../extensions/registry.js';
import { EE_FEDERATION_TABLE_LIST } from '../features/identityFederation/types.js';
import { logger } from '../utils/logger.js';
import { initializeDefaultUser } from '../models/User.js';
import { getOAuthClientDao, getOAuthTokenDao } from '../dao/DaoFactory.js';

try {
  if (!process.env.DB_URL?.startsWith('postgres') || process.env.USE_DB === 'false')
    throw new Error('db:setup requires a PostgreSQL DB_URL');
  if (process.env.MCPHUB_REPLICA_MODE === 'true' || process.env.DB_SYNCHRONIZE === 'false')
    throw new Error('Run db:setup without replica mode and with DB_SYNCHRONIZE=true');
  if (!(await initializeDatabaseMode())) throw new Error('Database setup failed');
  await initializeDefaultUser();
  registerBuiltinBackendExtensions();
  await initializeBackendExtensions();
  for (const table of EE_FEDERATION_TABLE_LIST) {
    registerReplicaWatchedTable(table);
  }
  await installReplicaSchema(getAppDataSource());
  if (process.env.MCPHUB_HASH_LEGACY_OAUTH_CREDENTIALS === 'true') {
    const hashedClients = await getOAuthClientDao().hashLegacySecrets();
    const hashedTokens = await getOAuthTokenDao().hashLegacyTokens();
    logger.info(
      `Hashed legacy OAuth credentials in database (clients=${hashedClients}, tokens=${hashedTokens})`,
    );
  }
  logger.info('Database schema and replica revision tracking are ready');
} catch (error) {
  logger.error('Database setup failed', error);
  process.exitCode = 1;
} finally {
  await shutdownBackendExtensions().catch(() => undefined);
  await closeDatabase();
}
