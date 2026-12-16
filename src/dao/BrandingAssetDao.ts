import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getSettingsPath } from '../config/index.js';
import type {
  BrandingAssetKind,
  BrandingAssetMetadata,
  BrandingAssetRecord,
} from '../types/index.js';

export interface BrandingAssetDao {
  get(kind: BrandingAssetKind): Promise<BrandingAssetRecord | null>;
  getMetadata(kind: BrandingAssetKind): Promise<BrandingAssetMetadata | null>;
  listMetadata(): Promise<Partial<Record<BrandingAssetKind, BrandingAssetMetadata>>>;
  upsert(record: BrandingAssetRecord): Promise<BrandingAssetMetadata>;
  delete(kind: BrandingAssetKind): Promise<boolean>;
}

const BRANDING_KINDS: readonly BrandingAssetKind[] = ['logo', 'favicon'];

export const getBrandingDir = (): string =>
  path.join(path.dirname(getSettingsPath()), 'branding');

const getDataFilePath = (kind: BrandingAssetKind): string => {
  if (kind === 'logo') {
    return path.join(getBrandingDir(), 'logo.bin');
  }
  if (kind === 'favicon') {
    return path.join(getBrandingDir(), 'favicon.bin');
  }
  throw new Error('Unsupported branding asset kind');
};

const getMetaFilePath = (kind: BrandingAssetKind): string => {
  if (kind === 'logo') {
    return path.join(getBrandingDir(), 'logo.meta.json');
  }
  if (kind === 'favicon') {
    return path.join(getBrandingDir(), 'favicon.meta.json');
  }
  throw new Error('Unsupported branding asset kind');
};

const atomicWriteFile = (targetPath: string, content: Buffer | string): void => {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { mode: 0o644, flag: 'wx' });
    fs.renameSync(tempPath, targetPath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
};

const isValidMetadata = (value: unknown, kind: BrandingAssetKind): value is BrandingAssetMetadata => {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate.kind === kind &&
    typeof candidate.mimeType === 'string' &&
    candidate.mimeType.length > 0 &&
    typeof candidate.sha256 === 'string' &&
    candidate.sha256.length > 0 &&
    typeof candidate.sizeBytes === 'number' &&
    typeof candidate.updatedAt === 'string'
  );
};

/**
 * File-backed branding asset DAO storing binary files and metadata sidecars
 * under `<settingsDir>/branding/`.
 */
export class BrandingAssetDaoImpl implements BrandingAssetDao {
  private readMetadataSync(kind: BrandingAssetKind): BrandingAssetMetadata | null {
    const metaPath = getMetaFilePath(kind);
    const dataPath = getDataFilePath(kind);
    if (!fs.existsSync(metaPath) || !fs.existsSync(dataPath)) {
      return null;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      return isValidMetadata(parsed, kind) ? parsed : null;
    } catch {
      return null;
    }
  }

  async get(kind: BrandingAssetKind): Promise<BrandingAssetRecord | null> {
    const metadata = this.readMetadataSync(kind);
    if (!metadata) {
      return null;
    }

    try {
      const data = fs.readFileSync(getDataFilePath(kind));
      return { ...metadata, data };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  async getMetadata(kind: BrandingAssetKind): Promise<BrandingAssetMetadata | null> {
    return this.readMetadataSync(kind);
  }

  async listMetadata(): Promise<Partial<Record<BrandingAssetKind, BrandingAssetMetadata>>> {
    const result: Partial<Record<BrandingAssetKind, BrandingAssetMetadata>> = {};
    for (const kind of BRANDING_KINDS) {
      const metadata = this.readMetadataSync(kind);
      if (metadata) {
        result[kind] = metadata;
      }
    }
    return result;
  }

  async upsert(record: BrandingAssetRecord): Promise<BrandingAssetMetadata> {
    const metadata: BrandingAssetMetadata = {
      kind: record.kind,
      mimeType: record.mimeType,
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
      ...(record.width !== undefined ? { width: record.width } : {}),
      ...(record.height !== undefined ? { height: record.height } : {}),
      updatedAt: record.updatedAt,
    };

    // Write binary payload before metadata so readers never observe metadata without bytes.
    atomicWriteFile(getDataFilePath(record.kind), record.data);
    atomicWriteFile(getMetaFilePath(record.kind), JSON.stringify(metadata, null, 2));
    return metadata;
  }

  async delete(kind: BrandingAssetKind): Promise<boolean> {
    const metaPath = getMetaFilePath(kind);
    const dataPath = getDataFilePath(kind);
    const existed = fs.existsSync(metaPath) || fs.existsSync(dataPath);

    fs.rmSync(metaPath, { force: true });
    fs.rmSync(dataPath, { force: true });

    return existed;
  }
}
