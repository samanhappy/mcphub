import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getSettingsPath } from '../config/index.js';
import type { UserTotp } from '../types/index.js';
import { safeCompare } from '../utils/safeCompare.js';

export interface TotpDao {
  findByUsername(username: string): Promise<UserTotp | null>;
  save(record: UserTotp): Promise<void>;
  /**
   * Atomically records a valid TOTP time-step if it is strictly greater than
   * `lastUsedStep`, preventing same-step replay and clearing failure counters.
   */
  consumeTotpStep(username: string, timeStep: number, usedAt: string): Promise<boolean>;
  /**
   * Atomically consumes a single-use recovery code hash, clearing failure
   * counters and returning the remaining recovery code count.
   */
  consumeRecoveryCode(
    username: string,
    codeHash: string,
    usedAt: string,
  ): Promise<{ consumed: boolean; remaining: number }>;
  /**
   * Increments consecutive failed 2FA attempts and applies a temporary lockout
   * when `maxAttempts` is reached.
   */
  recordFailedAttempt(
    username: string,
    maxAttempts: number,
    lockoutMs: number,
    nowMs: number,
  ): Promise<{ failedAttempts: number; lockedUntil: string | null }>;
  replaceRecoveryCodes(username: string, hashes: string[]): Promise<boolean>;
  deleteByUsername(username: string): Promise<void>;
}

export const getTotpStorePath = (): string => `${getSettingsPath()}.totp.json`;

// TOTP secrets and recovery hashes are runtime state, never part of declarative
// settings or configuration exports.
export class TotpDaoImpl implements TotpDao {
  private read(): UserTotp[] {
    try {
      const rows = JSON.parse(fs.readFileSync(getTotpStorePath(), 'utf8'));
      if (!Array.isArray(rows)) throw new Error('Invalid TOTP store');
      return rows;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private write(rows: UserTotp[]): void {
    const file = getTotpStorePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(rows), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  async findByUsername(username: string): Promise<UserTotp | null> {
    return this.read().find((row) => row.username === username) ?? null;
  }

  async save(record: UserTotp): Promise<void> {
    const rows = this.read();
    this.write([...rows.filter((row) => row.username !== record.username), record]);
  }

  async consumeTotpStep(username: string, timeStep: number, usedAt: string): Promise<boolean> {
    const rows = this.read();
    const index = rows.findIndex((row) => row.username === username);
    if (index === -1) return false;
    const current = rows[index];
    if (
      current.lastUsedStep !== null &&
      current.lastUsedStep !== undefined &&
      timeStep <= current.lastUsedStep
    ) {
      return false;
    }
    rows[index] = {
      ...current,
      lastUsedStep: timeStep,
      lastUsedAt: usedAt,
      failedAttempts: 0,
      lockedUntil: null,
    };
    this.write(rows);
    return true;
  }

  async consumeRecoveryCode(
    username: string,
    codeHash: string,
    usedAt: string,
  ): Promise<{ consumed: boolean; remaining: number }> {
    const rows = this.read();
    const index = rows.findIndex((row) => row.username === username);
    if (index === -1) return { consumed: false, remaining: 0 };
    const current = rows[index];
    const matchIndex = current.recoveryCodeHashes.findIndex((hash) => safeCompare(hash, codeHash));
    if (matchIndex === -1) {
      return { consumed: false, remaining: current.recoveryCodeHashes.length };
    }
    const nextHashes = current.recoveryCodeHashes.filter((_, i) => i !== matchIndex);
    rows[index] = {
      ...current,
      recoveryCodeHashes: nextHashes,
      lastUsedAt: usedAt,
      failedAttempts: 0,
      lockedUntil: null,
    };
    this.write(rows);
    return { consumed: true, remaining: nextHashes.length };
  }

  async recordFailedAttempt(
    username: string,
    maxAttempts: number,
    lockoutMs: number,
    nowMs: number,
  ): Promise<{ failedAttempts: number; lockedUntil: string | null }> {
    const rows = this.read();
    const index = rows.findIndex((row) => row.username === username);
    if (index === -1) return { failedAttempts: 0, lockedUntil: null };
    const current = rows[index];
    const previousLockMs = current.lockedUntil ? Date.parse(current.lockedUntil) : 0;
    const baseAttempts =
      previousLockMs && Number.isFinite(previousLockMs) && previousLockMs <= nowMs
        ? 0
        : current.failedAttempts || 0;
    const nextAttempts = baseAttempts + 1;
    const lockedUntil =
      nextAttempts >= maxAttempts ? new Date(nowMs + lockoutMs).toISOString() : null;
    rows[index] = {
      ...current,
      failedAttempts: nextAttempts,
      lockedUntil,
    };
    this.write(rows);
    return { failedAttempts: nextAttempts, lockedUntil };
  }

  async replaceRecoveryCodes(username: string, hashes: string[]): Promise<boolean> {
    const rows = this.read();
    const index = rows.findIndex((row) => row.username === username);
    if (index === -1) return false;
    rows[index] = {
      ...rows[index],
      recoveryCodeHashes: [...hashes],
    };
    this.write(rows);
    return true;
  }

  async deleteByUsername(username: string): Promise<void> {
    this.write(this.read().filter((row) => row.username !== username));
  }
}
