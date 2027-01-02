import { validateToolPolicies } from '../utils/toolPolicy.js';
import { migrateLegacySmartRoutingConfig, SystemConfigDao } from './SystemConfigDao.js';
import { SystemConfig } from '../types/index.js';
import { SystemConfigRepository } from '../db/repositories/SystemConfigRepository.js';
import { isReadOnlyPreview } from '../services/requestContextService.js';

/**
 * Database-backed implementation of SystemConfigDao
 */
export class SystemConfigDaoDbImpl implements SystemConfigDao {
  private repository: SystemConfigRepository;

  constructor() {
    this.repository = new SystemConfigRepository();
  }

  async get(): Promise<SystemConfig> {
    let config = await this.repository.get();
    const { smartRouting, migrated } = migrateLegacySmartRoutingConfig(
      config.smartRouting as SystemConfig['smartRouting'],
    );
    if (migrated) {
      config = isReadOnlyPreview()
        ? { ...config, smartRouting }
        : await this.repository.update({ smartRouting: smartRouting as Record<string, any> });
    }

    return {
      dashboardName: config.dashboardName,
      toolPolicies: config.toolPolicies ?? [],
      network: config.network,
      routing: config.routing as any,
      install: config.install as any,
      smartRouting: config.smartRouting as any,
      toolResultCompression: config.toolResultCompression as any,
      nameSeparator: config.nameSeparator,
      normalizeToolNames: config.normalizeToolNames,
      oauth: config.oauth as any,
      oauthServer: config.oauthServer as any,
      auth: config.auth as any,
      enableSessionRebuild: config.enableSessionRebuild,
      discovery: config.discovery as any,
      activityLog: config.activityLog as any,
      audit: config.audit as any,
      fileStaging: config.fileStaging as any,
      adminMcp: config.adminMcp as any,
    };
  }

  async update(config: Partial<SystemConfig>): Promise<SystemConfig> {
    if (config.toolPolicies !== undefined) validateToolPolicies(config.toolPolicies);
    const updated = await this.repository.update(config as any);
    return {
      dashboardName: updated.dashboardName,
      toolPolicies: updated.toolPolicies ?? [],
      network: updated.network,
      routing: updated.routing as any,
      install: updated.install as any,
      smartRouting: updated.smartRouting as any,
      toolResultCompression: updated.toolResultCompression as any,
      nameSeparator: updated.nameSeparator,
      normalizeToolNames: updated.normalizeToolNames,
      oauth: updated.oauth as any,
      oauthServer: updated.oauthServer as any,
      auth: updated.auth as any,
      enableSessionRebuild: updated.enableSessionRebuild,
      discovery: updated.discovery as any,
      activityLog: updated.activityLog as any,
      audit: updated.audit as any,
      fileStaging: updated.fileStaging as any,
      adminMcp: updated.adminMcp as any,
    };
  }

  async reset(): Promise<SystemConfig> {
    const config = await this.repository.reset();
    return {
      dashboardName: config.dashboardName,
      toolPolicies: config.toolPolicies ?? [],
      network: config.network,
      routing: config.routing as any,
      install: config.install as any,
      smartRouting: config.smartRouting as any,
      toolResultCompression: config.toolResultCompression as any,
      nameSeparator: config.nameSeparator,
      normalizeToolNames: config.normalizeToolNames,
      oauth: config.oauth as any,
      oauthServer: config.oauthServer as any,
      auth: config.auth as any,
      enableSessionRebuild: config.enableSessionRebuild,
      discovery: config.discovery as any,
      activityLog: config.activityLog as any,
      audit: config.audit as any,
      fileStaging: config.fileStaging as any,
      adminMcp: config.adminMcp as any,
    };
  }

  async getSection<K extends keyof SystemConfig>(section: K): Promise<SystemConfig[K]> {
    return (await this.repository.getSection(section)) as any;
  }

  async updateSection<K extends keyof SystemConfig>(
    section: K,
    value: SystemConfig[K],
  ): Promise<boolean> {
    if (section === 'toolPolicies') validateToolPolicies(value);
    await this.repository.updateSection(section, value as any);
    return true;
  }
}
