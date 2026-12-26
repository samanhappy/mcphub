import { OAuthTokenDao } from './OAuthTokenDao.js';
import {
  ConsumeRefreshTokenResult,
  OAuthTokenRepository,
} from '../db/repositories/OAuthTokenRepository.js';
import { IOAuthToken } from '../types/index.js';

/**
 * Database-backed implementation of OAuthTokenDao
 */
export class OAuthTokenDaoDbImpl implements OAuthTokenDao {
  private repository: OAuthTokenRepository;

  constructor() {
    this.repository = new OAuthTokenRepository();
  }

  async findAll(): Promise<IOAuthToken[]> {
    const tokens = await this.repository.findAll();
    return tokens.map((t) => this.mapToOAuthToken(t));
  }

  async findById(accessToken: string): Promise<IOAuthToken | null> {
    const token = await this.repository.findByAccessToken(accessToken);
    return token ? this.mapToOAuthToken(token) : null;
  }

  async findByAccessToken(accessToken: string): Promise<IOAuthToken | null> {
    return this.findById(accessToken);
  }

  async findByRefreshToken(refreshToken: string): Promise<IOAuthToken | null> {
    const token = await this.repository.findByRefreshToken(refreshToken);
    return token ? this.mapToOAuthToken(token) : null;
  }

  async findByClientId(clientId: string): Promise<IOAuthToken[]> {
    const tokens = await this.repository.findByClientId(clientId);
    return tokens.map((t) => this.mapToOAuthToken(t));
  }

  async findByUsername(username: string): Promise<IOAuthToken[]> {
    const tokens = await this.repository.findByUsername(username);
    return tokens.map((t) => this.mapToOAuthToken(t));
  }

  async create(entity: IOAuthToken): Promise<IOAuthToken> {
    const token = await this.repository.create({
      accessToken: entity.accessToken,
      accessTokenHash: entity.accessTokenHash,
      accessTokenExpiresAt: entity.accessTokenExpiresAt,
      refreshToken: entity.refreshToken,
      refreshTokenHash: entity.refreshTokenHash,
      rotatedRefreshTokenHash: entity.rotatedRefreshTokenHash,
      refreshTokenExpiresAt: entity.refreshTokenExpiresAt,
      scope: entity.scope,
      resource: entity.resource,
      clientId: entity.clientId,
      username: entity.username,
      sessionVersion: entity.sessionVersion,
      approvalId: entity.approvalId,
      familyId: entity.familyId,
      rotatedAt: entity.rotatedAt,
    });
    const mapped = this.mapToOAuthToken(token);
    return {
      ...mapped,
      ...(entity.accessToken ? { accessToken: entity.accessToken } : {}),
      ...(entity.refreshToken ? { refreshToken: entity.refreshToken } : {}),
    };
  }

  async update(accessToken: string, entity: Partial<IOAuthToken>): Promise<IOAuthToken | null> {
    const token = await this.repository.update(accessToken, {
      accessTokenExpiresAt: entity.accessTokenExpiresAt,
      refreshToken: entity.refreshToken,
      refreshTokenHash: entity.refreshTokenHash,
      rotatedRefreshTokenHash: entity.rotatedRefreshTokenHash,
      refreshTokenExpiresAt: entity.refreshTokenExpiresAt,
      scope: entity.scope,
    });
    return token ? this.mapToOAuthToken(token) : null;
  }

  async delete(accessToken: string): Promise<boolean> {
    return await this.repository.delete(accessToken);
  }

  async exists(accessToken: string): Promise<boolean> {
    return await this.repository.exists(accessToken);
  }

  async count(): Promise<number> {
    return await this.repository.count();
  }

  async revokeToken(token: string): Promise<boolean> {
    return await this.repository.revokeToken(token);
  }

  async revokeUserTokens(username: string): Promise<number> {
    return await this.repository.revokeUserTokens(username);
  }

  async revokeUserClientTokens(username: string, clientId: string): Promise<number> {
    return await this.repository.revokeUserClientTokens(username, clientId);
  }

  async revokeClientTokens(clientId: string): Promise<number> {
    return await this.repository.revokeClientTokens(clientId);
  }

  async consumeRefreshToken(
    refreshToken: string,
    rotatedAt: Date,
    fallbackFamilyId: string,
  ): Promise<ConsumeRefreshTokenResult> {
    return await this.repository.consumeRefreshToken(refreshToken, rotatedAt, fallbackFamilyId);
  }

  async revokeFamily(familyId: string): Promise<number> {
    return await this.repository.revokeFamily(familyId);
  }

  async hasActiveRefreshTokenInFamily(familyId: string, now?: Date): Promise<boolean> {
    return await this.repository.hasActiveRefreshTokenInFamily(familyId, now);
  }

  async hashLegacyTokens(): Promise<number> {
    return await this.repository.hashLegacyTokens();
  }

  async cleanupExpired(): Promise<number> {
    return await this.repository.cleanupExpired();
  }

  async isAccessTokenValid(accessToken: string): Promise<boolean> {
    return await this.repository.isAccessTokenValid(accessToken);
  }

  async isRefreshTokenValid(refreshToken: string): Promise<boolean> {
    return await this.repository.isRefreshTokenValid(refreshToken);
  }

  private mapToOAuthToken(token: {
    accessToken?: string | null;
    accessTokenHash?: string | null;
    accessTokenExpiresAt: Date;
    refreshToken?: string | null;
    refreshTokenHash?: string | null;
    rotatedRefreshTokenHash?: string | null;
    refreshTokenExpiresAt?: Date;
    scope?: string;
    resource?: string;
    clientId: string;
    username: string;
    sessionVersion?: string;
    approvalId?: string;
    familyId?: string | null;
    rotatedAt?: Date | null;
  }): IOAuthToken {
    return {
      ...(token.accessToken ? { accessToken: token.accessToken } : {}),
      ...(token.accessTokenHash ? { accessTokenHash: token.accessTokenHash } : {}),
      accessTokenExpiresAt: token.accessTokenExpiresAt,
      ...(token.refreshToken ? { refreshToken: token.refreshToken } : {}),
      ...(token.refreshTokenHash ? { refreshTokenHash: token.refreshTokenHash } : {}),
      ...(token.rotatedRefreshTokenHash
        ? { rotatedRefreshTokenHash: token.rotatedRefreshTokenHash }
        : {}),
      refreshTokenExpiresAt: token.refreshTokenExpiresAt,
      scope: token.scope,
      resource: token.resource,
      clientId: token.clientId,
      username: token.username,
      sessionVersion: token.sessionVersion,
      approvalId: token.approvalId,
      ...(token.familyId ? { familyId: token.familyId } : {}),
      ...(token.rotatedAt ? { rotatedAt: token.rotatedAt } : {}),
    };
  }
}
