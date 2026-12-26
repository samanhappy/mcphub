import { Repository } from 'typeorm';
import { OAuthClient } from '../entities/OAuthClient.js';
import { getAppDataSource } from '../connection.js';
import { hashOAuthCredential, toStoredOAuthCredential } from '../../utils/oauthCredentialHash.js';

/**
 * Repository for OAuthClient entity
 */
export class OAuthClientRepository {
  private get repository(): Repository<OAuthClient> {
    return getAppDataSource().getRepository(OAuthClient);
  }

  /**
   * Find all OAuth clients
   */
  async findAll(): Promise<OAuthClient[]> {
    return await this.repository.find();
  }

  /**
   * Find OAuth client by client ID
   */
  async findByClientId(clientId: string): Promise<OAuthClient | null> {
    return await this.repository.findOne({ where: { clientId } });
  }

  /**
   * Find OAuth clients by owner
   */
  async findByOwner(owner: string): Promise<OAuthClient[]> {
    return await this.repository.find({ where: { owner } });
  }

  /**
   * Create a new OAuth client (see toStoredOAuthCredential for the stored secret format)
   */
  async create(client: Omit<OAuthClient, 'id' | 'createdAt' | 'updatedAt'>): Promise<OAuthClient> {
    const { clientSecret, clientSecretHash, ...rest } = client;
    const stored = toStoredOAuthCredential(clientSecret, clientSecretHash);
    const newClient = this.repository.create({
      ...rest,
      clientSecret: stored.value,
      clientSecretHash: stored.hash,
    });
    return await this.repository.save(newClient);
  }

  /**
   * Update an existing OAuth client
   */
  async update(clientId: string, clientData: Partial<OAuthClient>): Promise<OAuthClient | null> {
    const client = await this.findByClientId(clientId);
    if (!client) {
      return null;
    }
    const { clientSecret, clientSecretHash, ...rest } = clientData;
    const patch: Partial<OAuthClient> = { ...rest };
    if (clientSecret) {
      const stored = toStoredOAuthCredential(clientSecret);
      patch.clientSecret = stored.value;
      patch.clientSecretHash = stored.hash;
    } else if (clientSecret === null) {
      patch.clientSecret = null;
      patch.clientSecretHash = null;
    } else if (clientSecretHash !== undefined) {
      patch.clientSecret = null;
      patch.clientSecretHash = clientSecretHash;
    }
    const updated = this.repository.merge(client, patch);
    return await this.repository.save(updated);
  }

  /**
   * Replace any raw client secrets still stored with their SHA-256 hashes.
   * Returns the number of clients migrated.
   */
  async hashLegacySecrets(): Promise<number> {
    const legacy = (await this.findAll()).filter((client) => Boolean(client.clientSecret));
    let count = 0;
    for (const client of legacy) {
      const clientSecret = client.clientSecret as string;
      // Match the secret that was read, so a concurrent rotation is not overwritten
      const result = await this.repository.update(
        { id: client.id, clientSecret },
        { clientSecret: null, clientSecretHash: hashOAuthCredential(clientSecret) },
      );
      count += result.affected ?? 0;
    }
    return count;
  }

  /**
   * Delete an OAuth client
   */
  async delete(clientId: string): Promise<boolean> {
    const result = await this.repository.delete({ clientId });
    return (result.affected ?? 0) > 0;
  }

  /**
   * Check if OAuth client exists
   */
  async exists(clientId: string): Promise<boolean> {
    const count = await this.repository.count({ where: { clientId } });
    return count > 0;
  }

  /**
   * Count total OAuth clients
   */
  async count(): Promise<number> {
    return await this.repository.count();
  }
}

export default OAuthClientRepository;
