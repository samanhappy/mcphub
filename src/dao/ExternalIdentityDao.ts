import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getSettingsPath } from '../config/index.js';
import type { ExternalIdentityBinding } from '../types/index.js';

/**
 * Links between external identities (issuer + subject) and local users, used by
 * the JWT bearer grant. Each issuer and subject maps to one user, and each user
 * has at most one subject per issuer.
 */
export interface ExternalIdentityDao {
  findByIssuerSubject(issuer: string, subjectHash: string): Promise<ExternalIdentityBinding | null>;
  findByIssuerUsername(issuer: string, username: string): Promise<ExternalIdentityBinding | null>;
  findByUsername(username: string): Promise<ExternalIdentityBinding[]>;
  /**
   * Stores a new link. Returns false, and stores nothing, when the issuer and
   * subject or the issuer and user are already linked (for example by a
   * concurrent first sign-in).
   */
  create(binding: ExternalIdentityBinding): Promise<boolean>;
  recordUse(id: string, lastUsedAt: string): Promise<void>;
  deleteByUsername(username: string): Promise<void>;
}

export const getExternalIdentityStorePath = (): string =>
  `${getSettingsPath()}.external-identities.json`;

const conflicts = (rows: ExternalIdentityBinding[], binding: ExternalIdentityBinding): boolean =>
  rows.some(
    (row) =>
      row.issuer === binding.issuer &&
      (row.subjectHash === binding.subjectHash || row.username === binding.username),
  );

// Runtime state like passkeys: never part of declarative settings or exports.
// Synchronous read-modify-rename operations cannot interleave within the file-mode process.
export class ExternalIdentityDaoImpl implements ExternalIdentityDao {
  private read(): ExternalIdentityBinding[] {
    try {
      const rows = JSON.parse(fs.readFileSync(getExternalIdentityStorePath(), 'utf8'));
      if (!Array.isArray(rows)) throw new Error('Invalid external identity store');
      return rows;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private write(rows: ExternalIdentityBinding[]): void {
    const file = getExternalIdentityStorePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(rows), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  async findByIssuerSubject(
    issuer: string,
    subjectHash: string,
  ): Promise<ExternalIdentityBinding | null> {
    return (
      this.read().find((row) => row.issuer === issuer && row.subjectHash === subjectHash) ?? null
    );
  }

  async findByIssuerUsername(
    issuer: string,
    username: string,
  ): Promise<ExternalIdentityBinding | null> {
    return this.read().find((row) => row.issuer === issuer && row.username === username) ?? null;
  }

  async findByUsername(username: string): Promise<ExternalIdentityBinding[]> {
    return this.read().filter((row) => row.username === username);
  }

  async create(binding: ExternalIdentityBinding): Promise<boolean> {
    const rows = this.read();
    // Mirror the unique constraints the database enforces.
    if (conflicts(rows, binding)) return false;
    this.write([...rows, binding]);
    return true;
  }

  async recordUse(id: string, lastUsedAt: string): Promise<void> {
    const rows = this.read();
    const index = rows.findIndex((row) => row.id === id);
    if (index === -1) return;
    rows[index] = { ...rows[index], lastUsedAt };
    this.write(rows);
  }

  async deleteByUsername(username: string): Promise<void> {
    const rows = this.read();
    const remaining = rows.filter((row) => row.username !== username);
    if (remaining.length !== rows.length) this.write(remaining);
  }
}
