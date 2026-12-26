import { IsNull, MoreThan, Repository } from 'typeorm';
import { OAuthToken } from '../entities/OAuthToken.js';
import { getAppDataSource } from '../connection.js';
import { withDbRetry, RetryOptions } from '../../utils/dbRetry.js';
import { hashOAuthCredential, toStoredOAuthCredential } from '../../utils/oauthCredentialHash.js';

export interface ConsumeRefreshTokenResult {
  consumed: boolean;
  familyId?: string;
  rotatedAt?: Date;
  expired?: boolean;
}

// Default retry options
const DEFAULT_RETRY_OPTIONS: RetryOptions = {
  maxRetries: 3,
  initialDelayMs: 500,
  maxDelayMs: 10000,
  backoffMultiplier: 2,
  jitter: true,
};

/**
 * Repository for OAuthToken entity with automatic retry logic
 */
export class OAuthTokenRepository {
  private get repository(): Repository<OAuthToken> {
    return getAppDataSource().getRepository(OAuthToken);
  }
  private retryOptions: RetryOptions;

  constructor(retryOptions?: RetryOptions) {
    this.retryOptions = { ...DEFAULT_RETRY_OPTIONS, ...retryOptions };
  }

  /**
   * Execute an operation with retry logic
   */
  private async withRetry<T>(operation: () => Promise<T>, operationName: string): Promise<T> {
    return withDbRetry(operation, {
      ...this.retryOptions,
      operationName: `OAuthTokenRepository.${operationName}`,
    });
  }

  /**
   * Find all OAuth tokens
   */
  async findAll(): Promise<OAuthToken[]> {
    return this.withRetry(() => this.repository.find(), 'findAll');
  }

  /**
   * Find OAuth token by access token (looked up by SHA-256 hash, with legacy plaintext fallback)
   */
  async findByAccessToken(accessToken: string): Promise<OAuthToken | null> {
    return this.withRetry(
      () =>
        this.repository.findOne({
          where: [
            { accessTokenHash: hashOAuthCredential(accessToken) },
            { accessToken, accessTokenHash: IsNull() },
          ],
        }),
      'findByAccessToken',
    );
  }

  /**
   * Find OAuth token by refresh token (active hash, rotated hash, or legacy plaintext fallback)
   */
  async findByRefreshToken(refreshToken: string): Promise<OAuthToken | null> {
    const hash = hashOAuthCredential(refreshToken);
    return this.withRetry(
      () =>
        this.repository.findOne({
          where: [
            { refreshTokenHash: hash },
            { rotatedRefreshTokenHash: hash },
            { refreshToken, refreshTokenHash: IsNull() },
          ],
        }),
      'findByRefreshToken',
    );
  }

  /**
   * Find OAuth tokens by client ID
   */
  async findByClientId(clientId: string): Promise<OAuthToken[]> {
    return this.withRetry(() => this.repository.find({ where: { clientId } }), 'findByClientId');
  }

  /**
   * Find OAuth tokens by username
   */
  async findByUsername(username: string): Promise<OAuthToken[]> {
    return this.withRetry(() => this.repository.find({ where: { username } }), 'findByUsername');
  }

  /**
   * Create a new OAuth token (see toStoredOAuthCredential for the stored token format)
   */
  async create(token: Omit<OAuthToken, 'id' | 'createdAt' | 'updatedAt'>): Promise<OAuthToken> {
    return this.withRetry(async () => {
      const accessTokenHash =
        token.accessTokenHash ?? (token.accessToken ? hashOAuthCredential(token.accessToken) : null);
      const refreshTokenHash =
        token.refreshTokenHash ??
        (token.refreshToken ? hashOAuthCredential(token.refreshToken) : null);

      // Remove any existing tokens with the same access token or refresh token
      if (accessTokenHash) {
        await this.repository.delete({ accessTokenHash });
      }
      if (token.accessToken) {
        await this.repository.delete({ accessToken: token.accessToken });
      }
      if (refreshTokenHash) {
        await this.repository.delete({ refreshTokenHash });
      }
      if (token.refreshToken) {
        await this.repository.delete({ refreshToken: token.refreshToken });
      }

      const { accessToken: _rawAccess, refreshToken: _rawRefresh, ...rest } = token;
      const access = toStoredOAuthCredential(token.accessToken, token.accessTokenHash);
      const refresh = toStoredOAuthCredential(token.refreshToken, token.refreshTokenHash);
      const newToken = this.repository.create({
        ...rest,
        accessToken: access.value,
        accessTokenHash: access.hash,
        refreshToken: refresh.value,
        refreshTokenHash: refresh.hash,
      });
      return await this.repository.save(newToken);
    }, 'create');
  }

  /**
   * Update an existing OAuth token
   */
  async update(accessToken: string, tokenData: Partial<OAuthToken>): Promise<OAuthToken | null> {
    return this.withRetry(async () => {
      const token = await this.findByAccessToken(accessToken);
      if (!token) {
        return null;
      }
      const { accessToken: _rawAccess, accessTokenHash: _accessHash, refreshToken, ...rest } =
        tokenData;
      const patch: Partial<OAuthToken> = { ...rest };
      if (refreshToken) {
        const stored = toStoredOAuthCredential(refreshToken);
        patch.refreshToken = stored.value;
        patch.refreshTokenHash = stored.hash;
      } else if (refreshToken === null) {
        patch.refreshToken = null;
        patch.refreshTokenHash = null;
      }
      const updated = this.repository.merge(token, patch);
      return await this.repository.save(updated);
    }, 'update');
  }

  /**
   * Delete an OAuth token by access token
   */
  async delete(accessToken: string): Promise<boolean> {
    return this.withRetry(async () => {
      const token = await this.findByAccessToken(accessToken);
      if (!token) {
        return false;
      }
      const result = await this.repository.delete({ id: token.id });
      return (result.affected ?? 0) > 0;
    }, 'delete');
  }

  /**
   * Check if OAuth token exists by access token
   */
  async exists(accessToken: string): Promise<boolean> {
    return this.withRetry(async () => {
      const token = await this.findByAccessToken(accessToken);
      return token !== null;
    }, 'exists');
  }

  /**
   * Count total OAuth tokens
   */
  async count(): Promise<number> {
    return this.withRetry(() => this.repository.count(), 'count');
  }

  /**
   * Revoke token by access token or refresh token
   */
  async revokeToken(token: string): Promise<boolean> {
    return this.withRetry(async () => {
      // Try to find by access token first
      let tokenEntity = await this.findByAccessToken(token);
      if (!tokenEntity) {
        // Try to find by refresh token
        tokenEntity = await this.findByRefreshToken(token);
      }

      if (!tokenEntity) {
        return false;
      }

      const result = await this.repository.delete({ id: tokenEntity.id });
      return (result.affected ?? 0) > 0;
    }, 'revokeToken');
  }

  /**
   * Revoke all tokens for a user
   */
  async revokeUserTokens(username: string): Promise<number> {
    return this.withRetry(async () => {
      const result = await this.repository.delete({ username });
      return result.affected ?? 0;
    }, 'revokeUserTokens');
  }

  /**
   * Revoke all tokens for a specific user and client
   */
  async revokeUserClientTokens(username: string, clientId: string): Promise<number> {
    return this.withRetry(async () => {
      const result = await this.repository.delete({ username, clientId });
      return result.affected ?? 0;
    }, 'revokeUserClientTokens');
  }

  /**
   * Revoke all tokens for a client
   */
  async revokeClientTokens(clientId: string): Promise<number> {
    return this.withRetry(async () => {
      const result = await this.repository.delete({ clientId });
      return result.affected ?? 0;
    }, 'revokeClientTokens');
  }

  /**
   * Atomically mark a live refresh token as rotated out so at most one
   * concurrent refresh request can mint a successor token.
   */
  async consumeRefreshToken(
    refreshToken: string,
    rotatedAt: Date,
    fallbackFamilyId: string,
  ): Promise<ConsumeRefreshTokenResult> {
    return this.withRetry(async () => {
      const refreshTokenHash = hashOAuthCredential(refreshToken);
      // TypeORM's Postgres driver returns `[rows, rowCount]` for UPDATE ... RETURNING.
      // Moving the digest into `rotated_refresh_token_hash` and clearing `refresh_token`
      // and `refresh_token_hash` ensures older readers (mixed-version rollout or rollback)
      // cannot redeem a rotated refresh token.
      const rawResult = (await this.repository.manager.query(
        `
        UPDATE "oauth_tokens"
        SET "rotated_at" = $1,
            "rotated_refresh_token_hash" = COALESCE("refresh_token_hash", $3),
            "refresh_token" = NULL,
            "refresh_token_hash" = NULL,
            "family_id" = COALESCE("family_id", $2)
        WHERE (
          "refresh_token_hash" = $3
          OR ("refresh_token" = $4 AND "refresh_token_hash" IS NULL)
        )
          AND "rotated_at" IS NULL
          AND ("refresh_token_expires_at" IS NULL OR "refresh_token_expires_at" > $1)
        RETURNING "family_id"
        `,
        [rotatedAt, fallbackFamilyId, refreshTokenHash, refreshToken],
      )) as unknown;
      const rows = (
        Array.isArray(rawResult) && Array.isArray(rawResult[0])
          ? rawResult[0]
          : Array.isArray(rawResult)
            ? rawResult
            : []
      ) as Array<{ family_id: string | null }>;

      if (rows.length > 0) {
        return {
          consumed: true,
          familyId: rows[0].family_id ?? fallbackFamilyId,
        };
      }

      const existing = await this.findByRefreshToken(refreshToken);
      if (!existing) {
        return { consumed: false };
      }

      return {
        consumed: false,
        familyId: existing.familyId ?? undefined,
        rotatedAt: existing.rotatedAt ?? undefined,
        expired: Boolean(
          existing.refreshTokenExpiresAt && existing.refreshTokenExpiresAt <= rotatedAt,
        ),
      };
    }, 'consumeRefreshToken');
  }

  /**
   * Revoke every token (active and rotated) belonging to a grant family.
   */
  async revokeFamily(familyId: string): Promise<number> {
    return this.withRetry(async () => {
      const result = await this.repository.delete({ familyId });
      return result.affected ?? 0;
    }, 'revokeFamily');
  }

  /**
   * Check whether a grant family still holds at least one unrotated, unexpired
   * refresh token (used to allow concurrent refreshes within the grace window).
   */
  async hasActiveRefreshTokenInFamily(familyId: string, now: Date = new Date()): Promise<boolean> {
    return this.withRetry(async () => {
      const count = await this.repository
        .createQueryBuilder('token')
        .where('token.family_id = :familyId', { familyId })
        .andWhere('token.rotated_at IS NULL')
        .andWhere('(token.refresh_token_hash IS NOT NULL OR token.refresh_token IS NOT NULL)')
        .andWhere(
          '(token.refresh_token_expires_at IS NULL OR token.refresh_token_expires_at > :now)',
          { now },
        )
        .getCount();
      return count > 0;
    }, 'hasActiveRefreshTokenInFamily');
  }

  /**
   * Replace any raw access/refresh tokens still stored with their SHA-256 hashes.
   * Returns the number of token rows migrated.
   */
  async hashLegacyTokens(): Promise<number> {
    const legacy = (await this.findAll()).filter(
      (token) => Boolean(token.accessToken) || Boolean(token.refreshToken),
    );
    for (const token of legacy) {
      const accessTokenHash =
        token.accessTokenHash ?? (token.accessToken ? hashOAuthCredential(token.accessToken) : null);
      const refreshTokenHash =
        token.refreshTokenHash ??
        (token.refreshToken ? hashOAuthCredential(token.refreshToken) : null);
      await this.withRetry(
        () =>
          this.repository.update(
            { id: token.id },
            {
              accessToken: null,
              accessTokenHash,
              refreshToken: null,
              refreshTokenHash,
            },
          ),
        'hashLegacyTokens',
      );
    }
    return legacy.length;
  }

  /**
   * Clean up expired tokens
   */
  async cleanupExpired(): Promise<number> {
    return this.withRetry(async () => {
      const now = new Date();

      // Delete tokens where both access token and refresh token are expired
      // (or refresh token doesn't exist)
      const result = await this.repository
        .createQueryBuilder()
        .delete()
        .from(OAuthToken)
        .where('access_token_expires_at < :now', { now })
        .andWhere('(refresh_token_expires_at IS NULL OR refresh_token_expires_at < :now)', { now })
        .execute();

      return result.affected ?? 0;
    }, 'cleanupExpired');
  }

  /**
   * Check if access token is valid (exists and not expired)
   */
  async isAccessTokenValid(accessToken: string): Promise<boolean> {
    return this.withRetry(async () => {
      const now = new Date();
      const count = await this.repository.count({
        where: [
          { accessTokenHash: hashOAuthCredential(accessToken), accessTokenExpiresAt: MoreThan(now) },
          { accessToken, accessTokenHash: IsNull(), accessTokenExpiresAt: MoreThan(now) },
        ],
      });
      return count > 0;
    }, 'isAccessTokenValid');
  }

  /**
   * Check if refresh token is valid (exists, not rotated, and not expired)
   */
  async isRefreshTokenValid(refreshToken: string): Promise<boolean> {
    return this.withRetry(async () => {
      const token = await this.findByRefreshToken(refreshToken);
      if (!token || token.rotatedAt) {
        return false;
      }
      if (!token.refreshTokenExpiresAt) {
        return true; // No expiration means always valid
      }
      return token.refreshTokenExpiresAt > new Date();
    }, 'isRefreshTokenValid');
  }
}

export default OAuthTokenRepository;
