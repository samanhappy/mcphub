import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

/**
 * OAuth Token entity for database storage
 * Represents OAuth tokens issued by MCPHub's authorization server
 */
@Entity({ name: 'oauth_tokens' })
export class OAuthToken {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // Raw value: empty once hashed storage is enabled (shouldStoreHashedOAuthCredentials)
  @Index()
  @Column({ name: 'access_token', type: 'varchar', length: 512, nullable: true, unique: true })
  accessToken?: string | null;

  @Index()
  @Column({ name: 'access_token_hash', type: 'varchar', length: 64, nullable: true, unique: true })
  accessTokenHash?: string | null;

  @Column({ name: 'access_token_expires_at', type: 'timestamp' })
  accessTokenExpiresAt: Date;

  // Raw value: empty once hashed storage is enabled (shouldStoreHashedOAuthCredentials)
  @Index()
  @Column({ name: 'refresh_token', type: 'varchar', length: 512, nullable: true, unique: true })
  refreshToken?: string | null;

  @Index()
  @Column({ name: 'refresh_token_hash', type: 'varchar', length: 64, nullable: true, unique: true })
  refreshTokenHash?: string | null;

  // Stores the SHA-256 hash of a rotated-out refresh token while clearing
  // refresh_token / refresh_token_hash so older readers cannot redeem it.
  @Index()
  @Column({
    name: 'rotated_refresh_token_hash',
    type: 'varchar',
    length: 64,
    nullable: true,
    unique: true,
  })
  rotatedRefreshTokenHash?: string | null;

  @Column({ name: 'refresh_token_expires_at', type: 'timestamp', nullable: true })
  refreshTokenExpiresAt?: Date;

  @Column({ type: 'varchar', length: 512, nullable: true })
  scope?: string;

  @Column({ type: 'text', nullable: true })
  resource?: string;

  @Index()
  @Column({ name: 'client_id', type: 'varchar', length: 255 })
  clientId: string;

  @Index()
  @Column({ type: 'varchar', length: 255 })
  username: string;

  @Column({ name: 'approval_id', type: 'uuid', nullable: true })
  approvalId?: string;

  @Column({ name: 'session_version', type: 'varchar', length: 64, nullable: true })
  sessionVersion?: string;

  @Index()
  @Column({ name: 'family_id', type: 'varchar', length: 64, nullable: true })
  familyId?: string | null;

  @Column({ name: 'rotated_at', type: 'timestamp', nullable: true })
  rotatedAt?: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
  updatedAt: Date;
}

export default OAuthToken;
