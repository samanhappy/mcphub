import { Entity, Column, PrimaryColumn } from 'typeorm';
import type { BrandingAssetKind } from '../../types/index.js';

@Entity({ name: 'branding_assets' })
export class BrandingAsset {
  @PrimaryColumn({ type: 'varchar', length: 32 })
  kind!: BrandingAssetKind;

  @Column({ name: 'mime_type', type: 'varchar', length: 64 })
  mimeType!: string;

  @Column({ type: 'varchar', length: 64 })
  sha256!: string;

  @Column({ name: 'size_bytes', type: 'integer' })
  sizeBytes!: number;

  @Column({ type: 'integer', nullable: true })
  width?: number | null;

  @Column({ type: 'integer', nullable: true })
  height?: number | null;

  @Column({ type: 'bytea' })
  data!: Buffer;

  @Column({ name: 'updated_at', type: 'timestamp' })
  updatedAt!: Date;
}

export default BrandingAsset;
