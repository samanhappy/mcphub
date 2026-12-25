import { Repository } from 'typeorm';
import { OAuthClient } from '../entities/OAuthClient.js';
import { getAppDataSource } from '../connection.js';
import { hashOAuthCredential } from '../../utils/oauthCredentialHash.js';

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
   * Create a new OAuth client (persisting only SHA-256 hash of clientSecret)
   */
  async create(client: Omit<OAuthClient, 'id' | 'createdAt' | 'updatedAt'>): Promise<OAuthClient> {
    const { clientSecret, clientSecretHash, ...rest } = client;
    const storedHash = clientSecret
      ? hashOAuthCredential(clientSecret)
      : (clientSecretHash ?? null);
    const newClient = this.repository.create({
      ...rest,
      clientSecret: null,
      clientSecretHash: storedHash,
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
      patch.clientSecret = null;
      patch.clientSecretHash = hashOAuthCredential(clientSecret);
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
    for (const client of legacy) {
      const clientSecretHash =
        client.clientSecretHash ?? hashOAuthCredential(client.clientSecret as string);
      await this.repository.update(
        { id: client.id },
        { clientSecret: null, clientSecretHash },
      );
    }
    return legacy.length;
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
