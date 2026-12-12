import {
  Entity,
  Column,
  PrimaryColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { User } from './User.js';
import { UserGroup } from './UserGroup.js';

/**
 * User Group membership provenance record.
 * Composite primary key (user_id, group_id, source) keeps manual grants and
 * externally synchronized memberships isolated so neither overwrites the other.
 */
@Entity({ name: 'user_group_memberships' })
@Index('idx_user_group_memberships_group', ['groupId'])
export class UserGroupMembership {
  @PrimaryColumn({ name: 'user_id', type: 'uuid' })
  userId: string;

  @PrimaryColumn({ name: 'group_id', type: 'uuid' })
  groupId: string;

  @PrimaryColumn({ type: 'varchar', length: 64, default: 'manual' })
  source: string;

  @Column({ name: 'granted_by', type: 'varchar', length: 255, nullable: true })
  grantedBy: string | null;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user?: User;

  @ManyToOne(() => UserGroup, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'group_id' })
  group?: UserGroup;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
  updatedAt: Date;
}

export default UserGroupMembership;
