import { AuditEventRepository } from '../db/repositories/AuditEventRepository.js';
import type {
  AuditActorVia,
  AuditOutcome,
  AuditTargetType,
  IAuditCursor,
  IAuditEvent,
  IAuditEventFilter,
} from '../types/index.js';

export type CreateAuditEventInput = Omit<IAuditEvent, 'id' | 'occurredAt'> & {
  occurredAt?: Date;
};

/**
 * Audit DAO interface - only available in PostgreSQL database mode.
 */
export interface AuditDao {
  create(event: CreateAuditEventInput): Promise<IAuditEvent>;
  findByCursor(
    limit: number,
    filter?: IAuditEventFilter,
    cursor?: IAuditCursor,
  ): Promise<{ data: IAuditEvent[]; hasMore: boolean }>;
  deleteOlderThan(cutoff: Date, batchSize?: number): Promise<number>;
}

/**
 * Database-backed AuditDao implementation.
 */
export class AuditDaoDbImpl implements AuditDao {
  private readonly repository: AuditEventRepository;

  constructor() {
    this.repository = new AuditEventRepository();
  }

  async create(event: CreateAuditEventInput): Promise<IAuditEvent> {
    const created = await this.repository.create({
      occurredAt: event.occurredAt,
      actorUsername: event.actorUsername,
      actorVia: event.actorVia,
      actorKeyId: event.actorKeyId ?? null,
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      outcome: event.outcome,
      changedFields: event.changedFields ?? null,
      detail: event.detail ?? null,
      ip: event.ip ?? null,
      requestId: event.requestId ?? null,
    });
    return this.mapToAuditEvent(created);
  }

  async findByCursor(
    limit: number,
    filter?: IAuditEventFilter,
    cursor?: IAuditCursor,
  ): Promise<{ data: IAuditEvent[]; hasMore: boolean }> {
    const { data, hasMore } = await this.repository.findByCursor(limit, filter, cursor);
    return {
      data: data.map((row) => this.mapToAuditEvent(row)),
      hasMore,
    };
  }

  async deleteOlderThan(cutoff: Date, batchSize?: number): Promise<number> {
    return await this.repository.deleteOlderThan(cutoff, batchSize);
  }

  private mapToAuditEvent(entity: any): IAuditEvent {
    return {
      id: String(entity.id),
      occurredAt:
        entity.occurredAt instanceof Date ? entity.occurredAt : new Date(entity.occurredAt),
      actorUsername: entity.actorUsername,
      actorVia: entity.actorVia as AuditActorVia,
      actorKeyId: entity.actorKeyId ?? null,
      action: entity.action,
      targetType: entity.targetType as AuditTargetType,
      targetId: entity.targetId,
      outcome: entity.outcome as AuditOutcome,
      changedFields: entity.changedFields ?? null,
      detail: entity.detail ?? null,
      ip: entity.ip ?? null,
      requestId: entity.requestId ?? null,
    };
  }
}
