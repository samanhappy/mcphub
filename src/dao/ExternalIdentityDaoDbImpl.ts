import { getAppDataSource } from '../db/connection.js';
import { ExternalIdentity } from '../db/entities/ExternalIdentity.js';
import type { ExternalIdentityBinding } from '../types/index.js';
import type { ExternalIdentityDao } from './ExternalIdentityDao.js';

export class ExternalIdentityDaoDbImpl implements ExternalIdentityDao {
  private get repository() {
    return getAppDataSource().getRepository(ExternalIdentity);
  }

  async findByIssuerSubject(
    issuer: string,
    subjectHash: string,
  ): Promise<ExternalIdentityBinding | null> {
    return this.repository.findOneBy({ issuer, subjectHash });
  }

  async findByIssuerUsername(
    issuer: string,
    username: string,
  ): Promise<ExternalIdentityBinding | null> {
    return this.repository.findOneBy({ issuer, username });
  }

  async findByUsername(username: string): Promise<ExternalIdentityBinding[]> {
    return this.repository.findBy({ username });
  }

  async create(binding: ExternalIdentityBinding): Promise<boolean> {
    try {
      // INSERT, never upsert: the unique indexes make a concurrent first link fail.
      await this.repository.insert(binding);
      return true;
    } catch {
      return false;
    }
  }

  async recordUse(id: string, lastUsedAt: string): Promise<void> {
    await this.repository.update({ id }, { lastUsedAt });
  }

  async deleteByUsername(username: string): Promise<void> {
    await this.repository.delete({ username });
  }
}
