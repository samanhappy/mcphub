import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Append-only audit event for administrative configuration and access changes.
 * Only persisted in PostgreSQL mode, inside the same transaction as the mutation.
 */
@Entity({ name: 'audit_events' })
@Index('idx_audit_events_occurred_id', ['occurredAt', 'id'])
@Index('idx_audit_events_actor', ['actorUsername'])
@Index('idx_audit_events_action', ['action'])
@Index('idx_audit_events_target', ['targetType', 'targetId'])
export class AuditEvent {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id: string;

  @Column({
    name: 'occurred_at',
    type: 'timestamptz',
    precision: 3,
    default: () => 'CURRENT_TIMESTAMP(3)',
  })
  occurredAt: Date;

  @Column({ name: 'actor_username', type: 'varchar', length: 255 })
  actorUsername: string;

  @Column({ name: 'actor_via', type: 'varchar', length: 32 })
  actorVia: string;

  @Column({ name: 'actor_key_id', type: 'varchar', length: 255, nullable: true })
  actorKeyId?: string | null;

  @Column({ type: 'varchar', length: 128 })
  action: string;

  @Column({ name: 'target_type', type: 'varchar', length: 64 })
  targetType: string;

  @Column({ name: 'target_id', type: 'varchar', length: 255 })
  targetId: string;

  @Column({ type: 'varchar', length: 32, default: 'success' })
  outcome: string;

  @Column({ name: 'changed_fields', type: 'simple-json', nullable: true })
  changedFields?: string[] | null;

  @Column({ type: 'simple-json', nullable: true })
  detail?: Record<string, string | number | boolean | string[]> | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  ip?: string | null;

  @Column({ name: 'request_id', type: 'varchar', length: 128, nullable: true })
  requestId?: string | null;
}

export default AuditEvent;
