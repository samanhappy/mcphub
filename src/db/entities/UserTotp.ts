import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { UserTotp as IUserTotp } from '../../types/index.js';

const nullableStepTransformer = {
  to: (value: number | null | undefined) => value ?? null,
  from: (value: string | number | null) => (value === null || value === undefined ? null : Number(value)),
};

@Entity({ name: 'user_totp' })
export class UserTotp implements IUserTotp {
  @PrimaryColumn({ type: 'varchar', length: 255 })
  username: string;

  @Column({ type: 'text' })
  secret: string;

  @Column({ type: 'simple-json' })
  recoveryCodeHashes: string[];

  @Column({ type: 'bigint', nullable: true, transformer: nullableStepTransformer })
  lastUsedStep?: number | null;

  @Column({ type: 'int', default: 0 })
  failedAttempts: number;

  @Column({ type: 'varchar', length: 30, nullable: true })
  lockedUntil?: string | null;

  @Column({ type: 'varchar', length: 64 })
  sessionVersion: string;

  @Column({ type: 'varchar', length: 30 })
  createdAt: string;

  @Column({ type: 'varchar', length: 30, nullable: true })
  lastUsedAt?: string | null;
}
