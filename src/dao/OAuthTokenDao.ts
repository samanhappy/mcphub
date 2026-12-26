import { getSettingsPath } from '../config/index.js';
import { IOAuthToken } from '../types/index.js';
import { BaseDao } from './base/BaseDao.js';
import { JsonFileBaseDao } from './base/JsonFileBaseDao.js';
import type { ConsumeRefreshTokenResult } from '../db/repositories/OAuthTokenRepository.js';
import {
  hashOAuthCredential,
  oauthAccessTokenMatches,
  oauthRefreshTokenMatches,
  resolveAccessTokenHash,
  resolveRefreshTokenHash,
  toStoredOAuthCredential,
} from '../utils/oauthCredentialHash.js';

// Per-settings-path in-process mutex to serialize token rotations and revocations in file mode.
const fileOpQueues = new Map<string, Promise<void>>();

const withSerializedFileOp = async <T>(settingsPath: string, fn: () => Promise<T>): Promise<T> => {
  const prev = fileOpQueues.get(settingsPath) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  fileOpQueues.set(settingsPath, tail);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (fileOpQueues.get(settingsPath) === tail) {
      fileOpQueues.delete(settingsPath);
    }
  }
};

/**
 * OAuth Token DAO interface with OAuth token-specific operations
 */
export interface OAuthTokenDao extends BaseDao<IOAuthToken, string> {
  /**
   * Find token by access token
   */
  findByAccessToken(accessToken: string): Promise<IOAuthToken | null>;

  /**
   * Find token by refresh token
   */
  findByRefreshToken(refreshToken: string): Promise<IOAuthToken | null>;

  /**
   * Find tokens by client ID
   */
  findByClientId(clientId: string): Promise<IOAuthToken[]>;

  /**
   * Find tokens by username
   */
  findByUsername(username: string): Promise<IOAuthToken[]>;

  /**
   * Revoke token (delete by access token or refresh token)
   */
  revokeToken(token: string): Promise<boolean>;

  /**
   * Revoke all tokens for a user
   */
  revokeUserTokens(username: string): Promise<number>;

  /**
   * Revoke all tokens for a specific user and client
   */
  revokeUserClientTokens(username: string, clientId: string): Promise<number>;

  /**
   * Revoke all tokens for a client
   */
  revokeClientTokens(clientId: string): Promise<number>;

  /**
   * Atomically mark a live refresh token as rotated out so at most one
   * concurrent refresh request can mint a successor token.
   */
  consumeRefreshToken(
    refreshToken: string,
    rotatedAt: Date,
    fallbackFamilyId: string,
  ): Promise<ConsumeRefreshTokenResult>;

  /**
   * Revoke every token (active and rotated) belonging to a grant family.
   */
  revokeFamily(familyId: string): Promise<number>;

  /**
   * Check whether a grant family still holds at least one unrotated, unexpired refresh token.
   */
  hasActiveRefreshTokenInFamily(familyId: string, now?: Date): Promise<boolean>;

  /**
   * Replace any raw tokens still stored with their SHA-256 hashes.
   * Returns the number of tokens migrated.
   */
  hashLegacyTokens(): Promise<number>;

  /**
   * Clean up expired tokens
   */
  cleanupExpired(): Promise<number>;

  /**
   * Check if access token is valid (exists and not expired)
   */
  isAccessTokenValid(accessToken: string): Promise<boolean>;

  /**
   * Check if refresh token is valid (exists and not expired)
   */
  isRefreshTokenValid(refreshToken: string): Promise<boolean>;
}

/**
 * JSON file-based OAuth Token DAO implementation
 */
export class OAuthTokenDaoImpl extends JsonFileBaseDao implements OAuthTokenDao {
  protected async getAll(): Promise<IOAuthToken[]> {
    const settings = await this.loadSettings();
    // Convert stored dates back to Date objects
    return (settings.oauthTokens || []).map((token) => ({
      ...token,
      accessTokenExpiresAt: new Date(token.accessTokenExpiresAt),
      refreshTokenExpiresAt: token.refreshTokenExpiresAt
        ? new Date(token.refreshTokenExpiresAt)
        : undefined,
      rotatedAt: token.rotatedAt ? new Date(token.rotatedAt) : undefined,
    }));
  }

  protected async saveAll(tokens: IOAuthToken[]): Promise<void> {
    const settings = await this.loadSettings();
    settings.oauthTokens = tokens;
    await this.saveSettings(settings);
  }

  protected getEntityId(token: IOAuthToken): string {
    return token.accessTokenHash || token.accessToken || '';
  }

  protected createEntity(_data: Omit<IOAuthToken, 'accessToken'>): IOAuthToken {
    throw new Error('accessToken must be provided');
  }

  protected updateEntity(existing: IOAuthToken, updates: Partial<IOAuthToken>): IOAuthToken {
    const {
      accessToken: _rawAccess,
      accessTokenHash: _accessHash,
      refreshToken,
      ...rest
    } = updates;
    const updated: IOAuthToken = {
      ...existing,
      ...rest,
    };
    if (refreshToken) {
      const stored = toStoredOAuthCredential(refreshToken);
      delete updated.refreshToken;
      delete updated.refreshTokenHash;
      if (stored.value) updated.refreshToken = stored.value;
      if (stored.hash) updated.refreshTokenHash = stored.hash;
    }
    return updated;
  }

  async findAll(): Promise<IOAuthToken[]> {
    return this.getAll();
  }

  async findById(accessToken: string): Promise<IOAuthToken | null> {
    return this.findByAccessToken(accessToken);
  }

  async findByAccessToken(accessToken: string): Promise<IOAuthToken | null> {
    const tokens = await this.getAll();
    return tokens.find((token) => oauthAccessTokenMatches(token, accessToken)) || null;
  }

  async findByRefreshToken(refreshToken: string): Promise<IOAuthToken | null> {
    const tokens = await this.getAll();
    return tokens.find((token) => oauthRefreshTokenMatches(token, refreshToken)) || null;
  }

  async findByClientId(clientId: string): Promise<IOAuthToken[]> {
    const tokens = await this.getAll();
    return tokens.filter((token) => token.clientId === clientId);
  }

  async findByUsername(username: string): Promise<IOAuthToken[]> {
    const tokens = await this.getAll();
    return tokens.filter((token) => token.username === username);
  }

  async create(data: IOAuthToken): Promise<IOAuthToken> {
    return withSerializedFileOp(getSettingsPath(), async () => {
      const tokens = await this.getAll();
      const {
        accessToken,
        accessTokenHash: _accessHash,
        refreshToken,
        refreshTokenHash: _refreshHash,
        ...rest
      } = data;
      const accessTokenHash = resolveAccessTokenHash(data);
      const refreshTokenHash = resolveRefreshTokenHash(data);
      const access = toStoredOAuthCredential(accessToken, accessTokenHash);
      const refresh = toStoredOAuthCredential(refreshToken, refreshTokenHash);

      // Remove any existing tokens with the same access token or refresh token
      const filteredTokens = tokens.filter((t) => {
        const existingAccessHash = resolveAccessTokenHash(t);
        const existingRefreshHash = resolveRefreshTokenHash(t);
        if (accessTokenHash && existingAccessHash === accessTokenHash) return false;
        if (refreshTokenHash && existingRefreshHash === refreshTokenHash) return false;
        return true;
      });

      const storedToken: IOAuthToken = {
        ...rest,
        ...(access.value ? { accessToken: access.value } : {}),
        ...(access.hash ? { accessTokenHash: access.hash } : {}),
        ...(refresh.value ? { refreshToken: refresh.value } : {}),
        ...(refresh.hash ? { refreshTokenHash: refresh.hash } : {}),
      };

      filteredTokens.push(storedToken);
      await this.saveAll(filteredTokens);

      // Return plaintext values once to the caller so issuance responses work.
      return {
        ...storedToken,
        ...(accessToken ? { accessToken } : {}),
        ...(refreshToken ? { refreshToken } : {}),
      };
    });
  }

  async update(accessToken: string, updates: Partial<IOAuthToken>): Promise<IOAuthToken | null> {
    return withSerializedFileOp(getSettingsPath(), async () => {
      const tokens = await this.getAll();
      const index = tokens.findIndex((token) => oauthAccessTokenMatches(token, accessToken));

      if (index === -1) {
        return null;
      }

      const updatedToken = this.updateEntity(tokens[index], updates);
      tokens[index] = updatedToken;

      await this.saveAll(tokens);
      return updatedToken;
    });
  }

  async delete(accessToken: string): Promise<boolean> {
    return withSerializedFileOp(getSettingsPath(), async () => {
      const tokens = await this.getAll();
      const index = tokens.findIndex((token) => oauthAccessTokenMatches(token, accessToken));
      if (index === -1) {
        return false;
      }

      tokens.splice(index, 1);
      await this.saveAll(tokens);
      return true;
    });
  }

  async exists(accessToken: string): Promise<boolean> {
    const token = await this.findByAccessToken(accessToken);
    return token !== null;
  }

  async count(): Promise<number> {
    const tokens = await this.getAll();
    return tokens.length;
  }

  async revokeToken(token: string): Promise<boolean> {
    return withSerializedFileOp(getSettingsPath(), async () => {
      const tokens = await this.getAll();
      const index = tokens.findIndex(
        (t) => oauthAccessTokenMatches(t, token) || oauthRefreshTokenMatches(t, token),
      );

      if (index === -1) {
        return false;
      }

      const target = tokens[index];
      const targetAccessHash = resolveAccessTokenHash(target);
      const targetRefreshHash = resolveRefreshTokenHash(target);
      const filteredTokens = tokens.filter((t, i) => {
        if (i === index) return false;
        if (targetAccessHash && resolveAccessTokenHash(t) === targetAccessHash) return false;
        if (targetRefreshHash && resolveRefreshTokenHash(t) === targetRefreshHash) return false;
        return true;
      });

      await this.saveAll(filteredTokens);
      return true;
    });
  }

  async consumeRefreshToken(
    refreshToken: string,
    rotatedAt: Date,
    fallbackFamilyId: string,
  ): Promise<ConsumeRefreshTokenResult> {
    return withSerializedFileOp(getSettingsPath(), async () => {
      const tokens = await this.getAll();
      const index = tokens.findIndex((t) => oauthRefreshTokenMatches(t, refreshToken));
      if (index === -1) {
        return { consumed: false };
      }

      const target = tokens[index];
      if (target.rotatedAt) {
        return {
          consumed: false,
          familyId: target.familyId,
          rotatedAt: target.rotatedAt,
          expired: Boolean(
            target.refreshTokenExpiresAt && target.refreshTokenExpiresAt <= rotatedAt,
          ),
        };
      }
      if (target.refreshTokenExpiresAt && target.refreshTokenExpiresAt <= rotatedAt) {
        return {
          consumed: false,
          familyId: target.familyId,
          expired: true,
        };
      }

      const familyId = target.familyId ?? fallbackFamilyId;
      const rotatedRefreshTokenHash =
        resolveRefreshTokenHash(target) ?? hashOAuthCredential(refreshToken);
      const { refreshToken: _rawRefresh, refreshTokenHash: _activeHash, ...restTarget } = target;
      tokens[index] = {
        ...restTarget,
        familyId,
        rotatedAt,
        rotatedRefreshTokenHash,
      };
      await this.saveAll(tokens);
      return { consumed: true, familyId };
    });
  }

  async revokeFamily(familyId: string): Promise<number> {
    return withSerializedFileOp(getSettingsPath(), async () => {
      const tokens = await this.getAll();
      const remaining = tokens.filter((token) => token.familyId !== familyId);
      const deletedCount = tokens.length - remaining.length;
      if (deletedCount > 0) {
        await this.saveAll(remaining);
      }
      return deletedCount;
    });
  }

  async hasActiveRefreshTokenInFamily(familyId: string, now: Date = new Date()): Promise<boolean> {
    const tokens = await this.getAll();
    return tokens.some(
      (token) =>
        token.familyId === familyId &&
        !token.rotatedAt &&
        Boolean(token.refreshTokenHash || token.refreshToken) &&
        (!token.refreshTokenExpiresAt || token.refreshTokenExpiresAt > now),
    );
  }

  async revokeUserTokens(username: string): Promise<number> {
    return withSerializedFileOp(getSettingsPath(), async () => {
      const tokens = await this.getAll();
      const userTokens = tokens.filter((token) => token.username === username);
      const remainingTokens = tokens.filter((token) => token.username !== username);

      await this.saveAll(remainingTokens);
      return userTokens.length;
    });
  }

  async revokeUserClientTokens(username: string, clientId: string): Promise<number> {
    return withSerializedFileOp(getSettingsPath(), async () => {
      const tokens = await this.getAll();
      const remainingTokens = tokens.filter(
        (token) => token.username !== username || token.clientId !== clientId,
      );
      const deletedCount = tokens.length - remainingTokens.length;
      if (deletedCount > 0) {
        await this.saveAll(remainingTokens);
      }
      return deletedCount;
    });
  }

  async revokeClientTokens(clientId: string): Promise<number> {
    return withSerializedFileOp(getSettingsPath(), async () => {
      const tokens = await this.getAll();
      const clientTokens = tokens.filter((token) => token.clientId === clientId);
      const remainingTokens = tokens.filter((token) => token.clientId !== clientId);

      await this.saveAll(remainingTokens);
      return clientTokens.length;
    });
  }

  async hashLegacyTokens(): Promise<number> {
    return withSerializedFileOp(getSettingsPath(), async () => {
      const tokens = await this.getAll();
      let count = 0;
      for (const token of tokens) {
        if (token.accessToken || token.refreshToken) {
          if (token.accessToken) {
            token.accessTokenHash = token.accessTokenHash ?? hashOAuthCredential(token.accessToken);
            delete token.accessToken;
          }
          if (token.refreshToken) {
            token.refreshTokenHash =
              token.refreshTokenHash ?? hashOAuthCredential(token.refreshToken);
            delete token.refreshToken;
          }
          count++;
        }
      }
      if (count > 0) {
        await this.saveAll(tokens);
      }
      return count;
    });
  }

  async cleanupExpired(): Promise<number> {
    return withSerializedFileOp(getSettingsPath(), async () => {
      const tokens = await this.getAll();
      const now = new Date();

      const validTokens = tokens.filter((token) => {
        // Keep if access token is still valid
        if (token.accessTokenExpiresAt > now) {
          return true;
        }
        // Or if refresh token (active or rotated for reuse detection) is still unexpired
        if (
          (token.refreshTokenHash || token.rotatedRefreshTokenHash || token.refreshToken) &&
          token.refreshTokenExpiresAt &&
          token.refreshTokenExpiresAt > now
        ) {
          return true;
        }
        return false;
      });

      const expiredCount = tokens.length - validTokens.length;
      if (expiredCount > 0) {
        await this.saveAll(validTokens);
      }

      return expiredCount;
    });
  }

  async isAccessTokenValid(accessToken: string): Promise<boolean> {
    const token = await this.findByAccessToken(accessToken);
    if (!token) {
      return false;
    }
    return token.accessTokenExpiresAt > new Date();
  }

  async isRefreshTokenValid(refreshToken: string): Promise<boolean> {
    const token = await this.findByRefreshToken(refreshToken);
    if (!token || token.rotatedAt) {
      return false;
    }
    if (!token.refreshTokenExpiresAt) {
      return true; // No expiration means always valid
    }
    return token.refreshTokenExpiresAt > new Date();
  }
}
