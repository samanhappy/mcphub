import { Repository } from 'typeorm';
import { getAppDataSource } from '../connection.js';
import { AuditEvent } from '../entities/AuditEvent.js';
import type { IAuditCursor, IAuditEventFilter } from '../../types/index.js';

const escapeLikePrefix = (value: string): string => value.replace(/[\\%_]/g, '\\$&');

/**
 * PostgreSQL repository for append-only configuration audit events.
 */
export class AuditEventRepository {
  private get repository(): Repository<AuditEvent> {
    return getAppDataSource().getRepository(AuditEvent);
  }

  /**
   * Persist a single audit event using the active request transaction when present.
   */
  async create(event: Omit<AuditEvent, 'id' | 'occurredAt'> & { occurredAt?: Date }): Promise<AuditEvent> {
    const entity = this.repository.create(event);
    return await this.repository.save(entity);
  }

  /**
   * Fetch one cursor-paginated slice ordered newest-first by (occurred_at, id).
   */
  async findByCursor(
    limit: number,
    filter?: IAuditEventFilter,
    cursor?: IAuditCursor,
  ): Promise<{ data: AuditEvent[]; hasMore: boolean }> {
    const qb = this.repository
      .createQueryBuilder('audit')
      .orderBy('audit.occurredAt', 'DESC')
      .addOrderBy('audit.id', 'DESC')
      .take(limit + 1);

    if (filter?.actor) {
      qb.andWhere('audit.actorUsername = :actor', { actor: filter.actor });
    }
    if (filter?.actionPrefix) {
      qb.andWhere("audit.action LIKE :actionPrefix ESCAPE '\\'", {
        actionPrefix: `${escapeLikePrefix(filter.actionPrefix)}%`,
      });
    }
    if (filter?.targetType) {
      qb.andWhere('audit.targetType = :targetType', { targetType: filter.targetType });
    }
    if (filter?.targetId) {
      qb.andWhere('audit.targetId = :targetId', { targetId: filter.targetId });
    }
    if (filter?.startDate) {
      qb.andWhere('audit.occurredAt >= :startDate', { startDate: filter.startDate });
    }
    if (filter?.endDate) {
      qb.andWhere('audit.occurredAt <= :endDate', { endDate: filter.endDate });
    }
    if (cursor) {
      qb.andWhere(
        '(audit.occurredAt < :cursorTs OR (audit.occurredAt = :cursorTs AND audit.id < :cursorId))',
        {
          cursorTs: cursor.occurredAt,
          cursorId: cursor.id,
        },
      );
    }

    const rows = await qb.getMany();
    return {
      data: rows.slice(0, limit),
      hasMore: rows.length > limit,
    };
  }

  /**
   * Delete expired audit events in bounded batches using PostgreSQL tuple IDs.
   */
  async deleteOlderThan(cutoff: Date, batchSize = 1000): Promise<number> {
    let totalDeleted = 0;
    const boundedBatch = Math.max(1, Math.min(batchSize, 10000));

    while (true) {
      const result = await this.repository.query(
        `WITH deleted AS (
          DELETE FROM audit_events
          WHERE ctid IN (
            SELECT ctid
            FROM audit_events
            WHERE occurred_at < $1
            LIMIT $2
          )
          RETURNING 1
        )
        SELECT COUNT(*)::int AS count FROM deleted`,
        [cutoff, boundedBatch],
      );
      const deleted = Number(result?.[0]?.count ?? 0);
      totalDeleted += deleted;
      if (deleted < boundedBatch) {
        break;
      }
    }

    return totalDeleted;
  }
}
