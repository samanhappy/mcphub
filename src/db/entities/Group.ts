import type { SkillsDeliveryMode } from '../../types/hostedSkill.js';
import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Group entity for database storage
 */
@Entity({ name: 'groups' })
export class Group {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 255, unique: true })
  name: string;

  @Column({ type: 'text', nullable: true })
  description?: string;

  @Column({ type: 'text', nullable: true })
  instructions?: string;

  @Column({ type: 'varchar', length: 20, nullable: true })
  skillsDelivery?: SkillsDeliveryMode;

  @Column({ type: 'varchar', length: 48, nullable: true })
  pluginName?: string;

  @Column({ type: 'simple-json' })
  servers: Array<
    | string
    | {
        name: string;
        alias?: string;
        preserveToolNames?: boolean;
        tools?: string[] | 'all';
        prompts?: string[] | 'all';
        resources?: string[] | 'all';
        skills?: string[] | 'all';
        pinnedTools?: string[];
      }
  >;

  @Column({ type: 'varchar', length: 255, nullable: true })
  owner?: string;

  @Column({ type: 'varchar', length: 20, nullable: true })
  visibility?: 'private' | 'group' | 'public';

  @Column({ type: 'simple-json', nullable: true })
  sharedWithUserGroups?: string[];

  @Column({ type: 'simple-json', nullable: true })
  sharedWithUsers?: string[];

  // Internal sync ownership; retained when configuration is edited through the dashboard.
  @Column({ type: 'boolean', default: false })
  settingsSyncManaged?: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
  updatedAt: Date;
}

export default Group;
