import { initializeWithGroupNameCheck } from './groupSchema.js';
import 'reflect-metadata'; // Ensure reflect-metadata is imported here too
import { DataSource, DataSourceOptions } from 'typeorm';
import entities from './entities/index.js';
import { registerPostgresVectorType } from './types/postgresVectorType.js';
import { VectorEmbeddingSubscriber } from './subscribers/VectorEmbeddingSubscriber.js';
import { getSmartRoutingConfig } from '../utils/smartRouting.js';
import { createVectorIndex } from '../services/vectorSearchService.js';
import { isRetryableDbError } from '../utils/dbRetry.js';
import { withTimeout } from '../utils/withTimeout.js';
import { logger } from '../utils/logger.js';
import { scopedDataSource } from './transactionContext.js';

// Connection pool and retry configuration
/**
 * Reads a DB timeout in ms from the environment. An unset, blank or malformed
 * value (`abc`, or `5s`, which parseInt would read as 5 ms) falls back to the
 * default, so a typo cannot leave reconnection unbounded. An explicit integer,
 * including zero or a negative value, is kept as written.
 */
export const readTimeoutEnv = (
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
): number => {
  const raw = env[name]?.trim();
  return raw && /^[+-]?\d+$/.test(raw) ? Number(raw) : fallback;
};

/**
 * Reads a whole-number DB setting from the environment. An unset, blank,
 * malformed, or out-of-range value falls back to the default. parseInt would
 * accept `10abc` as 10 and `abc` as NaN, which can stall the pool or turn the
 * health check into a tight loop.
 */
export const readPositiveIntEnv = (
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
  min = 1,
): number => {
  const raw = env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : fallback;
};

const CONNECTION_CONFIG = {
  // Connection pool settings
  poolSize: readPositiveIntEnv('DB_POOL_SIZE', 10),
  poolIdleTimeout: readTimeoutEnv('DB_POOL_IDLE_TIMEOUT', 30000), // 30 seconds
  connectionTimeout: readTimeoutEnv('DB_CONNECTION_TIMEOUT', 60000), // 60 seconds

  // Automatic reconnection settings
  maxConnectionRetries: readPositiveIntEnv('DB_MAX_CONNECTION_RETRIES', 5, process.env, 0),
  connectionRetryDelayMs: readPositiveIntEnv('DB_CONNECTION_RETRY_DELAY', 3000),
  // Bounds pool teardown during reconnection. pg-pool's end() only completes
  // once every client is returned, so a client stuck in an open transaction
  // (idle in transaction) would otherwise wedge reconnection forever (#1205).
  destroyTimeout: readTimeoutEnv('DB_DESTROY_TIMEOUT', 15000), // 15 seconds

  // Postgres-side safety valves (0 = use PostgreSQL defaults / disabled). Set
  // per-connection via the startup packet so a hung query or a session left in
  // `idle in transaction` cannot hold a pooled connection indefinitely.
  statementTimeout: readTimeoutEnv('DB_STATEMENT_TIMEOUT', 0),
  idleInTransactionSessionTimeout: readTimeoutEnv('DB_IDLE_IN_TRANSACTION_TIMEOUT', 0),

  // Health check settings
  healthCheckIntervalMs: readPositiveIntEnv('DB_HEALTH_CHECK_INTERVAL', 30000), // 30 seconds
  healthCheckQueryTimeout: readTimeoutEnv('DB_HEALTH_CHECK_QUERY_TIMEOUT', 5000), // 5 seconds
  enableHealthCheck: process.env.DB_ENABLE_HEALTH_CHECK !== 'false',
};

// Health check state
let healthCheckInterval: NodeJS.Timeout | null = null;
let isHealthy = false;
let lastHealthCheckError: Error | null = null;
let reconnectionInProgress = false;
let reconnectionPromise: Promise<DataSource> | null = null;
const databaseCloseHooks = new Set<() => Promise<void> | void>();
const databaseOpenHooks = new Set<() => Promise<void> | void>();

export const registerDatabaseCloseHook = (hook: () => Promise<void> | void): (() => void) => {
  databaseCloseHooks.add(hook);
  return () => {
    databaseCloseHooks.delete(hook);
  };
};

export const registerDatabaseOpenHook = (hook: () => Promise<void> | void): (() => void) => {
  databaseOpenHooks.add(hook);
  return () => {
    databaseOpenHooks.delete(hook);
  };
};

const runDatabaseOpenHooks = async (): Promise<void> => {
  for (const hook of databaseOpenHooks) {
    try {
      await hook();
    } catch (hookError) {
      logger.warn('Database open hook failed:', hookError);
    }
  }
};

// Helper function to create required PostgreSQL extensions
const createRequiredExtensions = async (dataSource: DataSource): Promise<void> => {
  try {
    await dataSource.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";');
    logger.log('UUID extension created or already exists.');
  } catch (err: any) {
    logger.warn('Failed to create uuid-ossp extension:', err.message);
    logger.warn('UUID generation functionality may not be available.');
  }

  try {
    await dataSource.query('CREATE EXTENSION IF NOT EXISTS vector;');
    logger.log('Vector extension created or already exists.');
  } catch (err: any) {
    logger.warn('Failed to create vector extension:', err.message);
    logger.warn('Vector functionality may not be available.');
  }
};

// Get database URL from smart routing config or fallback to environment variable
const getDatabaseUrl = async (): Promise<string> => {
  return (await getSmartRoutingConfig()).dbUrl;
};

const ensureEmbeddingColumnIsVector = async (dataSource: DataSource): Promise<void> => {
  const columnType = await dataSource.query(`
    SELECT data_type, udt_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'vector_embeddings'
    AND column_name = 'embedding';
  `);

  if (columnType.length === 0) {
    await dataSource.query(`
      ALTER TABLE vector_embeddings
      ADD COLUMN embedding vector;
    `);
    logger.log('Created missing embedding column with vector type.');
    return;
  }

  const isVectorType = columnType[0].udt_name === 'vector' || columnType[0].data_type === 'vector';
  if (isVectorType) {
    return;
  }

  await dataSource.query(`
    ALTER TABLE vector_embeddings
    ALTER COLUMN embedding TYPE vector USING embedding::vector;
  `);
  logger.log('Vector embedding column type updated successfully.');
};

// Default database configuration with connection pooling
const getDefaultConfig = async (): Promise<DataSourceOptions> => {
  return {
    type: 'postgres',
    url: await getDatabaseUrl(),
    synchronize: process.env.DB_SYNCHRONIZE !== 'false',
    entities: entities,
    subscribers: [VectorEmbeddingSubscriber],
    // Connection pool configuration for better resilience
    extra: {
      // Maximum number of clients in the pool
      max: CONNECTION_CONFIG.poolSize,
      // Close idle connections after this many milliseconds
      idleTimeoutMillis: CONNECTION_CONFIG.poolIdleTimeout,
      // Connection timeout
      connectionTimeoutMillis: CONNECTION_CONFIG.connectionTimeout,
      // Keep-alive settings to detect dead connections faster
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
      // Postgres-side safety valves (0 = PostgreSQL default / disabled): a
      // hung query or a session stuck in `idle in transaction` must not be
      // able to hold a pooled connection indefinitely (#1205).
      statement_timeout: CONNECTION_CONFIG.statementTimeout,
      idle_in_transaction_session_timeout: CONNECTION_CONFIG.idleInTransactionSessionTimeout,
    },
  };
};

// AppDataSource is the TypeORM data source (initialized with empty config, will be updated)
let appDataSource: DataSource | null = null;

// Global promise to track initialization status
let initializationPromise: Promise<DataSource> | null = null;

// Function to create a new DataSource with updated configuration
export const updateDataSourceConfig = async (): Promise<DataSource> => {
  const newConfig = await getDefaultConfig();

  // If the configuration has changed, we need to create a new DataSource
  if (appDataSource) {
    const currentUrl = (appDataSource.options as any).url;
    const newUrl = (newConfig as any).url;
    if (currentUrl !== newUrl) {
      logger.log('Database URL configuration changed, updating DataSource...');
      appDataSource = new DataSource(newConfig);
      // Reset initialization promise when configuration changes
      initializationPromise = null;
    }
  } else {
    // First time initialization
    appDataSource = new DataSource(newConfig);
  }

  return appDataSource;
};

// Get the current AppDataSource instance
export const getAppDataSource = (): DataSource => {
  if (!appDataSource) {
    throw new Error('Database not initialized. Call initializeDatabase() first.');
  }
  return scopedDataSource(appDataSource);
};

export const isDatabaseInitialized = (): boolean => Boolean(appDataSource?.isInitialized);

// Reconnect the database using the current DataSource configuration
export const reconnectDatabase = async (): Promise<DataSource> => {
  try {
    return await attemptReconnection();
  } catch (error) {
    logger.error('Error during database reconnection:', error);
    throw error;
  }
};

// Initialize database connection with concurrency control
export const initializeDatabase = async (): Promise<DataSource> => {
  // If initialization is already in progress, wait for it to complete
  if (initializationPromise) {
    logger.log('Database initialization already in progress, waiting for completion...');
    return initializationPromise;
  }

  // If already initialized, return the existing instance
  if (appDataSource && appDataSource.isInitialized) {
    logger.log('Database already initialized, returning existing instance');
    return Promise.resolve(appDataSource);
  }

  // Create a new initialization promise
  initializationPromise = performDatabaseInitialization();

  try {
    const result = await initializationPromise;
    logger.log('Database initialization completed successfully');

    // Start health check after successful initialization
    isHealthy = true;
    startHealthCheck();

    await runDatabaseOpenHooks();

    return result;
  } catch (error) {
    // Reset the promise on error so initialization can be retried
    initializationPromise = null;
    logger.error('Database initialization failed:', error);
    throw error;
  }
};

// Internal function to perform the actual database initialization
const performDatabaseInitialization = async (): Promise<DataSource> => {
  try {
    // Update configuration before initializing
    appDataSource = await updateDataSourceConfig();

    if (!appDataSource.isInitialized) {
      logger.log('Initializing database connection...');
      // Register the vector type with TypeORM
      await initializeWithGroupNameCheck(appDataSource);
      registerPostgresVectorType(appDataSource);

      // Serving replicas never run DDL; schema preparation is a separate deployment job.
      if (process.env.DB_SYNCHRONIZE === 'false') return appDataSource;

      // Create required PostgreSQL extensions
      await createRequiredExtensions(appDataSource);

      // Set up vector column and index with a more direct approach
      try {
        // Check if table exists first
        const tableExists = await appDataSource.query(`
          SELECT EXISTS (
            SELECT FROM information_schema.tables 
            WHERE table_schema = 'public'
            AND table_name = 'vector_embeddings'
          );
        `);

        // ⚠️  synchronize: false is set on this entity. TypeORM will NOT auto-apply
        // future schema changes. Any new columns / type changes MUST be added:
        //   1. In the CREATE TABLE statement below (for new installs)
        //   2. As ALTER TABLE ADD COLUMN IF NOT EXISTS checks (for existing installs)
        // Consider adding TypeORM migrations for this table.
        let justCreated = false;
        if (!tableExists[0].exists) {
          // vector_embeddings has synchronize:false on the entity (prevents the
          // TypeORM DROP+ADD cycle that nulls stored embeddings on every startup).
          // Create the table manually so new installations work correctly.
          logger.log('Creating vector_embeddings table...');
          await appDataSource.query(`
            CREATE TABLE IF NOT EXISTS vector_embeddings (
              id           uuid                        NOT NULL DEFAULT uuid_generate_v4() PRIMARY KEY,
              content_type character varying           NOT NULL,
              content_id   character varying           NOT NULL,
              text_content text                        NOT NULL,
              metadata     text                        NOT NULL,
              dimensions   integer                     NOT NULL,
              model        character varying           NOT NULL,
              created_at   timestamp without time zone NOT NULL DEFAULT now(),
              updated_at   timestamp without time zone NOT NULL DEFAULT now(),
              embedding    vector
            );
          `);
          justCreated = true;
        }

        // Ensure the unique index exists (needed for atomic ON CONFLICT upserts).
        // Deduplicate first — duplicate rows cause CREATE UNIQUE INDEX to fail,
        // which would silently leave saveEmbedding() broken on affected installs.
        try {
          await appDataSource.query(`
            DELETE FROM vector_embeddings
            WHERE id NOT IN (
              SELECT DISTINCT ON (content_type, content_id) id
              FROM vector_embeddings
              ORDER BY content_type, content_id, updated_at DESC NULLS LAST
            );
          `);
          await appDataSource.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS uq_vector_embeddings_content
            ON vector_embeddings (content_type, content_id);
          `);
        } catch (idxError: any) {
          logger.warn('Could not create unique index on vector_embeddings:', idxError.message);
        }

        if (tableExists[0].exists || justCreated) {
          // Add pgvector support via raw SQL commands
          logger.log('Configuring vector support for embeddings table...');

          // Step 1: Drop any existing index on the column
          try {
            await appDataSource.query(`DROP INDEX IF EXISTS idx_vector_embeddings_embedding;`);
          } catch (dropError: any) {
            logger.warn('Note: Could not drop existing index:', dropError.message);
          }

          // Step 2: Ensure embedding column exists and uses vector type
          try {
            await ensureEmbeddingColumnIsVector(appDataSource);
          } catch (alterError: any) {
            logger.warn('Could not alter embedding column type:', alterError.message);
            logger.warn('Will try to recreate the table later.');
          }

          // Step 3: Try to create appropriate indices
          try {
            // First, let's check if there are any records to determine the dimensions
            const records = await appDataSource.query(`
              SELECT dimensions FROM vector_embeddings LIMIT 1;
            `);

            let dimensions = 1536; // Default to common OpenAI embedding size
            if (records && records.length > 0 && records[0].dimensions) {
              dimensions = records[0].dimensions;
              logger.log(`Found vector dimension from existing data: ${dimensions}`);
            } else {
              logger.log(`Using default vector dimension: ${dimensions} (no existing data found)`);
            }

            // Set the vector dimensions explicitly only if table has data
            if (records && records.length > 0) {
              await appDataSource.query(`
                ALTER TABLE vector_embeddings 
                ALTER COLUMN embedding TYPE vector(${dimensions});
              `);

              // Create appropriate vector index using the helper function
              const result = await createVectorIndex(appDataSource, dimensions);
              if (!result.success) {
                logger.log('Continuing without optimized vector index...');
              }
            } else {
              logger.log(
                'No existing vector data found, skipping index creation - will be handled by vector service.',
              );
            }
          } catch (indexError: any) {
            logger.warn('Vector index creation failed:', indexError.message);
            logger.warn('Vector search will work but may be slower without an optimized index.');
          }
        }
      } catch (error: any) {
        logger.warn('Could not set up vector column/index:', error.message);
        logger.warn('Will attempt again after schema synchronization.');
      }

      logger.log('Database connection established successfully.');

      // Run one final setup check after schema synchronization is done
      const config = await getDefaultConfig();
      if (config.synchronize) {
        try {
          logger.log('Running final vector configuration check...');

          // Try setup again with the same code from above
          const tableExists = await appDataSource.query(`
              SELECT EXISTS (
                SELECT FROM information_schema.tables 
                WHERE table_schema = 'public'
                AND table_name = 'vector_embeddings'
              );
            `);

          if (tableExists[0].exists) {
            logger.log('Vector embeddings table found, checking configuration...');

            try {
              await ensureEmbeddingColumnIsVector(appDataSource);
            } catch (alterError: any) {
              logger.warn(
                'Could not ensure embedding column type in final check:',
                alterError.message,
              );
            }

            // Get the dimension size first
            try {
              // Try to get dimensions from an existing record
              const records = await appDataSource.query(`
                  SELECT dimensions FROM vector_embeddings LIMIT 1;
                `);

              // Only proceed if we have existing data, otherwise let vector service handle it
              if (records && records.length > 0 && records[0].dimensions) {
                const dimensions = records[0].dimensions;
                logger.log(`Found vector dimension from database: ${dimensions}`);

                // Ensure column type is vector with explicit dimensions
                await appDataSource.query(`
                    ALTER TABLE vector_embeddings 
                    ALTER COLUMN embedding TYPE vector(${dimensions});
                  `);
                logger.log('Vector embedding column type updated in final check.');

                // Create appropriate vector index using the helper function
                const result = await createVectorIndex(appDataSource, dimensions);
                if (!result.success) {
                  logger.log('Continuing without optimized vector index...');
                }
              } else {
                logger.log(
                  'No existing vector data found, vector dimensions will be configured by vector service.',
                );
              }
            } catch (setupError: any) {
              logger.warn('Vector setup in final check failed:', setupError.message);
            }
          }
        } catch (error: any) {
          logger.warn('Post-initialization vector setup failed:', error.message);
        }
      }
    }
    return appDataSource;
  } catch (error) {
    logger.error('Error during database initialization:', error);
    throw error;
  }
};

// Get database connection status
export const isDatabaseConnected = (): boolean => {
  return appDataSource ? appDataSource.isInitialized : false;
};

// Get database health status
export const getDatabaseHealth = (): {
  connected: boolean;
  healthy: boolean;
  lastError: string | null;
  reconnecting: boolean;
} => {
  return {
    connected: isDatabaseConnected(),
    healthy: isHealthy,
    lastError: lastHealthCheckError?.message || null,
    reconnecting: reconnectionInProgress,
  };
};

// Perform a health check on the database connection
export const checkDatabaseHealth = async (): Promise<boolean> => {
  if (reconnectionInProgress) return false;
  if (!appDataSource) {
    isHealthy = false;
    lastHealthCheckError = new Error('Database not initialized');
    return false;
  }

  if (!appDataSource.isInitialized) {
    isHealthy = false;
    lastHealthCheckError = new Error('Database not initialized');
    logger.log('[DB Health] DataSource is disconnected, attempting reconnection...');

    try {
      await attemptReconnection();
      return true;
    } catch (error) {
      lastHealthCheckError = error instanceof Error ? error : new Error(String(error));
      logger.error('[DB Health] Reconnection attempt failed:', lastHealthCheckError.message);
      return false;
    }
  }

  try {
    // Simple query to check connection. Bounded by a short timeout so a DB
    // that stops accepting queries cannot stall the health probe for the full
    // pool connection timeout (#1205).
    await withTimeout(
      appDataSource.query('SELECT 1'),
      CONNECTION_CONFIG.healthCheckQueryTimeout,
      `DB health check failed: connection timeout after ${CONNECTION_CONFIG.healthCheckQueryTimeout}ms`,
    );
    isHealthy = true;
    lastHealthCheckError = null;
    return true;
  } catch (error) {
    isHealthy = false;
    lastHealthCheckError = error instanceof Error ? error : new Error(String(error));
    logger.warn('[DB Health] Health check failed:', lastHealthCheckError.message);

    // If it's a retryable error, attempt reconnection
    if (isRetryableDbError(error)) {
      logger.log('[DB Health] Detected connection issue, attempting reconnection...');
      try {
        await attemptReconnection();
        return true;
      } catch (reconnectError) {
        lastHealthCheckError =
          reconnectError instanceof Error ? reconnectError : new Error(String(reconnectError));
        logger.error('[DB Health] Reconnection attempt failed:', lastHealthCheckError.message);
      }
    }

    return false;
  }
};

// Start the health check interval
export const startHealthCheck = (): void => {
  if (!CONNECTION_CONFIG.enableHealthCheck || healthCheckInterval) {
    return;
  }

  logger.log(
    `[DB Health] Starting health check (interval: ${CONNECTION_CONFIG.healthCheckIntervalMs}ms)`,
  );

  healthCheckInterval = setInterval(async () => {
    await checkDatabaseHealth();
  }, CONNECTION_CONFIG.healthCheckIntervalMs);

  // Unref the interval so it doesn't prevent process exit
  healthCheckInterval.unref();
};

// Stop the health check interval
export const stopHealthCheck = (): void => {
  if (healthCheckInterval) {
    clearInterval(healthCheckInterval);
    healthCheckInterval = null;
    logger.log('[DB Health] Health check stopped');
  }
};

// Attempt to reconnect to the database with retries
const attemptReconnection = (): Promise<DataSource> => {
  if (reconnectionPromise) {
    logger.log('[DB Reconnect] Reconnection already in progress, waiting...');
    return reconnectionPromise;
  }

  const promise = (async () => {
    reconnectionInProgress = true;
    isHealthy = false;
    logger.log('[DB Reconnect] Starting reconnection attempt...');

    try {
      if (!appDataSource) {
        return await initializeDatabase();
      }

      let dataSource = appDataSource;

      if (dataSource.isInitialized) {
        try {
          logger.log('[DB Reconnect] Closing existing connection...');
          // pg-pool end() waits for every checked-out client. A client stuck
          // in an open transaction would make destroy() hang forever, wedging
          // the whole reconnection machinery — bound it and fall back to a
          // fresh pool instead (#1205).
          await withTimeout(
            dataSource.destroy(),
            CONNECTION_CONFIG.destroyTimeout,
            `[DB Reconnect] destroy() timed out after ${CONNECTION_CONFIG.destroyTimeout}ms`,
          );
        } catch (closeError: any) {
          logger.warn('[DB Reconnect] Error closing connection:', closeError.message);
          // The old destroy may still finish later and mutate its driver and
          // isInitialized flag. Never initialize that same instance again.
          dataSource = new DataSource({ ...dataSource.options });
          appDataSource = dataSource;
        }
      }

      let lastError: Error | null = null;
      for (let attempt = 1; attempt <= CONNECTION_CONFIG.maxConnectionRetries; attempt++) {
        const attemptSource = dataSource;
        const attemptOptions = { ...dataSource.options };
        let initialization: Promise<void> = Promise.resolve();
        try {
          logger.log(
            `[DB Reconnect] Connection attempt ${attempt}/${CONNECTION_CONFIG.maxConnectionRetries}...`,
          );

          // Reconnect with skipSynchronize: schema DDL runs inside a
          // transaction and can block on locks held by live traffic, leaving a
          // connection stuck in `idle in transaction` and blocking pool
          // teardown. The schema is already synchronized from startup (#1205).
          initialization = initializeWithGroupNameCheck(attemptSource, { skipSynchronize: true });
          await withTimeout(
            initialization,
            CONNECTION_CONFIG.connectionTimeout,
            `[DB Reconnect] initialization timed out after ${CONNECTION_CONFIG.connectionTimeout}ms`,
          );
          registerPostgresVectorType(dataSource);
          appDataSource = dataSource;

          logger.log('[DB Reconnect] Successfully reconnected to database');
          isHealthy = true;
          lastHealthCheckError = null;
          await runDatabaseOpenHooks();
          return dataSource;
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          logger.warn(`[DB Reconnect] Attempt ${attempt} failed: ${lastError.message}`);

          // A timed-out initialization still runs. Isolate it, preserve the original
          // options, and dispose it even if it only finishes after the next retry.
          dataSource = new DataSource(attemptOptions);
          appDataSource = dataSource;
          try {
            await withTimeout(
              initialization
                .catch(() => {})
                .then(async () => {
                  if (attemptSource.isInitialized) await attemptSource.destroy();
                }),
              CONNECTION_CONFIG.destroyTimeout,
              `[DB Reconnect] Cleanup timed out after ${CONNECTION_CONFIG.destroyTimeout}ms`,
            );
          } catch (destroyError: any) {
            logger.warn(
              '[DB Reconnect] Error cleaning up partially initialized connection:',
              destroyError.message,
            );
          }

          if (attempt < CONNECTION_CONFIG.maxConnectionRetries) {
            const delay = CONNECTION_CONFIG.connectionRetryDelayMs * Math.pow(2, attempt - 1);
            logger.log(`[DB Reconnect] Waiting ${delay}ms before next attempt...`);
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
      }

      logger.error(
        `[DB Reconnect] Failed to reconnect after ${CONNECTION_CONFIG.maxConnectionRetries} attempts`,
      );
      lastHealthCheckError = lastError;
      throw lastError || new Error('Database reconnection failed');
    } finally {
      reconnectionInProgress = false;
      reconnectionPromise = null;
      initializationPromise = null;
    }
  })();

  // Reuse the existing DataSource options. Resolving the URL through the
  // database-backed system config is impossible while that database is down.
  // Initialization callers must wait for the same reconnection attempt.
  reconnectionPromise = promise;
  initializationPromise = promise;

  return promise;
};

// Close database connection
export const closeDatabase = async (): Promise<void> => {
  // Stop health checks first
  stopHealthCheck();

  for (const hook of databaseCloseHooks) {
    try {
      await hook();
    } catch (error) {
      logger.warn('Database close hook failed:', error);
    }
  }

  if (appDataSource && appDataSource.isInitialized) {
    await appDataSource.destroy();
    logger.log('Database connection closed.');
  }
  isHealthy = false;
};

// Export AppDataSource for backward compatibility
export const AppDataSource = appDataSource;

export default getAppDataSource;
