import { getAppDataSource } from '../db/connection.js';
import { BrandingAsset } from '../db/entities/BrandingAsset.js';
import type {
  BrandingAssetKind,
  BrandingAssetMetadata,
  BrandingAssetRecord,
} from '../types/index.js';
import type { BrandingAssetDao } from './BrandingAssetDao.js';

const toMetadata = (row: Pick<BrandingAsset, 'kind' | 'mimeType' | 'sha256' | 'sizeBytes' | 'width' | 'height' | 'updatedAt'>): BrandingAssetMetadata => ({
  kind: row.kind,
  mimeType: row.mimeType,
  sha256: row.sha256,
  sizeBytes: row.sizeBytes,
  ...(row.width !== null && row.width !== undefined ? { width: row.width } : {}),
  ...(row.height !== null && row.height !== undefined ? { height: row.height } : {}),
  updatedAt:
    row.updatedAt instanceof Date
      ? row.updatedAt.toISOString()
      : new Date(row.updatedAt).toISOString(),
});

/**
 * Database-backed branding asset DAO storing binary assets in `branding_assets`.
 */
export class BrandingAssetDaoDbImpl implements BrandingAssetDao {
  private get repository() {
    return getAppDataSource().getRepository(BrandingAsset);
  }

  async get(kind: BrandingAssetKind): Promise<BrandingAssetRecord | null> {
    const row = await this.repository.findOneBy({ kind });
    if (!row) {
      return null;
    }
    return {
      ...toMetadata(row),
      data: Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data),
    };
  }

  async getMetadata(kind: BrandingAssetKind): Promise<BrandingAssetMetadata | null> {
    const row = await this.repository.findOne({
      where: { kind },
      select: {
        kind: true,
        mimeType: true,
        sha256: true,
        sizeBytes: true,
        width: true,
        height: true,
        updatedAt: true,
      },
    });
    return row ? toMetadata(row) : null;
  }

  async listMetadata(): Promise<Partial<Record<BrandingAssetKind, BrandingAssetMetadata>>> {
    const rows = await this.repository.find({
      select: {
        kind: true,
        mimeType: true,
        sha256: true,
        sizeBytes: true,
        width: true,
        height: true,
        updatedAt: true,
      },
    });
    const result: Partial<Record<BrandingAssetKind, BrandingAssetMetadata>> = {};
    for (const row of rows) {
      result[row.kind] = toMetadata(row);
    }
    return result;
  }

  async upsert(record: BrandingAssetRecord): Promise<BrandingAssetMetadata> {
    const entity = this.repository.create({
      kind: record.kind,
      mimeType: record.mimeType,
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
      width: record.width ?? null,
      height: record.height ?? null,
      data: record.data,
      updatedAt: new Date(record.updatedAt),
    });
    const saved = await this.repository.save(entity);
    return toMetadata(saved);
  }

  async delete(kind: BrandingAssetKind): Promise<boolean> {
    const result = await this.repository.delete({ kind });
    return (result.affected ?? 0) > 0;
  }
}
