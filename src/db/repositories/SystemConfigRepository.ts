import { Repository } from 'typeorm';
import { SystemConfig } from '../entities/SystemConfig.js';
import { getAppDataSource, reconnectDatabase } from '../connection.js';
import { isInDatabaseTransaction } from '../transactionContext.js';
import { cloneDefaultOAuthServerConfig } from '../../constants/oauthServerDefaults.js';
import { isRetryableDbError } from '../../utils/dbRetry.js';
import { isReadOnlyPreview } from '../../services/requestContextService.js';
import { logger } from '../../utils/logger.js';

/** Primary key of the singleton `system_config` row. */
export const SYSTEM_CONFIG_ROW_ID = 'default';

/**
 * Field values of a newly created `system_config` row. Shared with declarative
 * settings sync, which may have to create the row inside its own transaction.
 */
export const createDefaultSystemConfigFields = (): Partial<SystemConfig> => ({
  id: SYSTEM_CONFIG_ROW_ID,
  routing: {},
  install: {},
  smartRouting: {},
  toolResultCompression: {},
  nameSeparator: '-',
  oauth: {},
  oauthServer: cloneDefaultOAuthServerConfig(),
  auth: {},
  enableSessionRebuild: false,
  discovery: {},
});

/**
 * Repository for SystemConfig entity
 * Uses singleton pattern with id = 'default'
 */
export class SystemConfigRepository {
  private readonly DEFAULT_ID = SYSTEM_CONFIG_ROW_ID;

  private getRepository(): Repository<SystemConfig> {
    return getAppDataSource().getRepository(SystemConfig);
  }

  private async withConnectionRecovery<T>(
    operation: (repository: Repository<SystemConfig>) => Promise<T>,
  ): Promise<T> {
    try {
      return await operation(this.getRepository());
    } catch (error) {
      if (isInDatabaseTransaction() || !isRetryableDbError(error)) {
        throw error;
      }

      logger.warn('[DB Recovery] System config operation failed, reconnecting...');
      await reconnectDatabase();
      return await operation(this.getRepository());
    }
  }

  private async getConfig(
    repository: Repository<SystemConfig>,
    createMissing = true,
  ): Promise<SystemConfig> {
    let config = await repository.findOne({ where: { id: this.DEFAULT_ID } });

    if (!config) {
      config = repository.create(createDefaultSystemConfigFields());
      if (createMissing) config = await repository.save(config);
    }

    return config;
  }

  /**
   * Get system configuration (singleton)
   */
  async get(): Promise<SystemConfig> {
    return this.withConnectionRecovery((repository) =>
      this.getConfig(repository, !isReadOnlyPreview()),
    );
  }

  /**
   * Update system configuration
   */
  async update(configData: Partial<SystemConfig>): Promise<SystemConfig> {
    return this.withConnectionRecovery(async (repository) => {
      const config = await this.getConfig(repository);
      const updated = repository.merge(config, configData);
      return await repository.save(updated);
    });
  }

  /**
   * Reset system configuration to defaults
   */
  async reset(): Promise<SystemConfig> {
    return this.withConnectionRecovery(async (repository) => {
      await repository.delete({ id: this.DEFAULT_ID });
      return await this.getConfig(repository);
    });
  }

  /**
   * Get a specific configuration section
   */
  async getSection<K extends keyof SystemConfig>(section: K): Promise<SystemConfig[K]> {
    const config = await this.get();
    return config[section];
  }

  /**
   * Update a specific configuration section
   */
  async updateSection<K extends keyof SystemConfig>(
    section: K,
    value: SystemConfig[K],
  ): Promise<SystemConfig> {
    return await this.update({ [section]: value } as Partial<SystemConfig>);
  }
}

export default SystemConfigRepository;
