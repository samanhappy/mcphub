import { Entity, Column, PrimaryColumn, CreateDateColumn, UpdateDateColumn } from 'typeorm';

/**
 * System configuration entity for database storage
 * Using singleton pattern - only one record with id = 'default'
 */
@Entity({ name: 'system_config' })
export class SystemConfig {
  /**
   * @deprecated Since v1.4.0. Keep system_config.mcpRouter throughout v1.4.x.
   * Remove only after v1.3.x replicas and rollback targets are out of support
   * and no supported upgrade path needs the stored values.
   */
  @Column({
    name: 'mcpRouter',
    type: 'simple-json',
    nullable: true,
    select: false,
    insert: false,
    update: false,
  })
  private legacyMcpRouter?: unknown;

  @Column({ type: 'varchar', length: 100, nullable: true })
  dashboardName?: string;

  @Column({ type: 'simple-json', nullable: true })
  toolPolicies?: import('../../types/index.js').ToolPolicyRule[];

  @PrimaryColumn({ type: 'varchar', length: 50, default: 'default' })
  id: string;

  @Column({ type: 'simple-json', nullable: true })
  network?: import('../../types/index.js').SystemConfig['network'];

  @Column({ type: 'simple-json', nullable: true })
  routing?: Record<string, any>;

  @Column({ type: 'simple-json', nullable: true })
  install?: Record<string, any>;

  @Column({ type: 'simple-json', nullable: true })
  smartRouting?: Record<string, any>;

  @Column({ type: 'simple-json', nullable: true })
  toolResultCompression?: Record<string, any>;

  @Column({ type: 'boolean', nullable: true })
  normalizeToolNames?: boolean;

  @Column({ type: 'varchar', length: 10, nullable: true })
  nameSeparator?: string;

  @Column({ type: 'simple-json', nullable: true })
  oauth?: Record<string, any>;

  @Column({ type: 'simple-json', nullable: true })
  oauthServer?: Record<string, any>;

  @Column({ type: 'simple-json', nullable: true })
  auth?: Record<string, any>;

  @Column({ type: 'boolean', nullable: true })
  enableSessionRebuild?: boolean;

  @Column({ type: 'simple-json', nullable: true })
  discovery?: Record<string, any>;

  @Column({ type: 'simple-json', nullable: true })
  activityLog?: Record<string, any>;

  @Column({ type: 'simple-json', nullable: true })
  audit?: import('../../types/index.js').SystemConfig['audit'];

  @Column({ type: 'simple-json', nullable: true })
  fileStaging?: import('../../types/index.js').FileStagingSettings;

  @Column({ type: 'simple-json', nullable: true })
  adminMcp?: import('../../types/index.js').AdminMcpSettings;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
  updatedAt: Date;
}

export default SystemConfig;
