import { getAppDataSource } from '../db/connection.js';
import { UserTotp as UserTotpEntity } from '../db/entities/UserTotp.js';
import type { UserTotp } from '../types/index.js';
import { safeCompare } from '../utils/safeCompare.js';
import type { TotpDao } from './TotpDao.js';

export class TotpDaoDbImpl implements TotpDao {
  private get repository() {
    return getAppDataSource().getRepository(UserTotpEntity);
  }

  async findByUsername(username: string): Promise<UserTotp | null> {
    return this.repository.findOneBy({ username });
  }

  async save(record: UserTotp): Promise<void> {
    await this.repository.save(record);
  }

  async consumeTotpStep(username: string, timeStep: number, usedAt: string): Promise<boolean> {
    const result = await this.repository
      .createQueryBuilder()
      .update(UserTotpEntity)
      .set({
        lastUsedStep: timeStep,
        lastUsedAt: usedAt,
        failedAttempts: 0,
        lockedUntil: null,
      })
      .where('username = :username', { username })
      .andWhere('(lastUsedStep IS NULL OR lastUsedStep < :timeStep)', { timeStep })
      .execute();
    return (result.affected ?? 0) > 0;
  }

  async consumeRecoveryCode(
    username: string,
    codeHash: string,
    usedAt: string,
  ): Promise<{ consumed: boolean; remaining: number }> {
    return getAppDataSource().transaction(async (manager) => {
      const repo = manager.getRepository(UserTotpEntity);
      const driverType = getAppDataSource().options.type;
      const qb = repo.createQueryBuilder('totp').where('totp.username = :username', { username });
      if (driverType === 'postgres') {
        qb.setLock('pessimistic_write');
      }
      const record = await qb.getOne();
      if (!record) return { consumed: false, remaining: 0 };
      const matchIndex = record.recoveryCodeHashes.findIndex((hash) => safeCompare(hash, codeHash));
      if (matchIndex === -1) {
        return { consumed: false, remaining: record.recoveryCodeHashes.length };
      }
      const nextHashes = record.recoveryCodeHashes.filter((_, i) => i !== matchIndex);
      await repo.update(
        { username },
        {
          recoveryCodeHashes: nextHashes,
          lastUsedAt: usedAt,
          failedAttempts: 0,
          lockedUntil: null,
        },
      );
      return { consumed: true, remaining: nextHashes.length };
    });
  }

  async recordFailedAttempt(
    username: string,
    maxAttempts: number,
    lockoutMs: number,
    nowMs: number,
  ): Promise<{ failedAttempts: number; lockedUntil: string | null }> {
    return getAppDataSource().transaction(async (manager) => {
      const repo = manager.getRepository(UserTotpEntity);
      const driverType = getAppDataSource().options.type;
      const qb = repo.createQueryBuilder('totp').where('totp.username = :username', { username });
      if (driverType === 'postgres') {
        qb.setLock('pessimistic_write');
      }
      const record = await qb.getOne();
      if (!record) return { failedAttempts: 0, lockedUntil: null };
      const previousLockMs = record.lockedUntil ? Date.parse(record.lockedUntil) : 0;
      const baseAttempts =
        previousLockMs && Number.isFinite(previousLockMs) && previousLockMs <= nowMs
          ? 0
          : record.failedAttempts || 0;
      const nextAttempts = baseAttempts + 1;
      const lockedUntil =
        nextAttempts >= maxAttempts ? new Date(nowMs + lockoutMs).toISOString() : null;
      await repo.update({ username }, { failedAttempts: nextAttempts, lockedUntil });
      return { failedAttempts: nextAttempts, lockedUntil };
    });
  }

  async replaceRecoveryCodes(username: string, hashes: string[]): Promise<boolean> {
    const result = await this.repository.update({ username }, { recoveryCodeHashes: [...hashes] });
    return (result.affected ?? 0) > 0;
  }

  async deleteByUsername(username: string): Promise<void> {
    await this.repository.delete({ username });
  }
}
