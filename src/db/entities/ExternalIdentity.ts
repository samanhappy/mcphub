import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { ExternalIdentityBinding } from '../../types/index.js';

/** Link between an external identity (issuer + subject hash) and a local user. */
@Entity({ name: 'oauth_external_identities' })
@Index('IDX_oauth_external_identities_subject', ['issuer', 'subjectHash'], { unique: true })
@Index('IDX_oauth_external_identities_user', ['issuer', 'username'], { unique: true })
export class ExternalIdentity implements ExternalIdentityBinding {
  @PrimaryColumn({ type: 'uuid' })
  id: string;

  @Column({ type: 'text' })
  issuer: string;

  @Column({ type: 'varchar', length: 64 })
  subjectHash: string;

  @Index('IDX_oauth_external_identities_username')
  @Column({ type: 'varchar', length: 255 })
  username: string;

  @Column({ type: 'varchar', length: 30 })
  createdAt: string;

  @Column({ type: 'varchar', length: 30, nullable: true })
  lastUsedAt?: string | null;
}
