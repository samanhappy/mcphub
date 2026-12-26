import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrandingAssetDaoImpl, getBrandingDir } from '../../src/dao/BrandingAssetDao.js';
import type { BrandingAssetRecord } from '../../src/types/index.js';

describe('BrandingAssetDaoImpl (file mode)', () => {
  const originalSettingsPath = process.env.MCPHUB_SETTING_PATH;
  let tempDir: string;
  let dao: BrandingAssetDaoImpl;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-branding-dao-'));
    const settingsPath = path.join(tempDir, 'mcp_settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ mcpServers: {} }), 'utf8');
    process.env.MCPHUB_SETTING_PATH = settingsPath;
    dao = new BrandingAssetDaoImpl();
  });

  afterEach(() => {
    if (originalSettingsPath === undefined) {
      delete process.env.MCPHUB_SETTING_PATH;
    } else {
      process.env.MCPHUB_SETTING_PATH = originalSettingsPath;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns null/empty when no branding assets exist', async () => {
    expect(await dao.get('logo')).toBeNull();
    expect(await dao.getMetadata('favicon')).toBeNull();
    expect(await dao.listMetadata()).toEqual({});
  });

  it('stores, reads, replaces, and deletes logo and favicon independently', async () => {
    const logoRecord: BrandingAssetRecord = {
      kind: 'logo',
      mimeType: 'image/png',
      sha256: 'a'.repeat(64),
      sizeBytes: 4,
      width: 64,
      height: 64,
      updatedAt: '2026-12-16T00:00:00.000Z',
      data: Buffer.from([1, 2, 3, 4]),
    };

    const faviconRecord: BrandingAssetRecord = {
      kind: 'favicon',
      mimeType: 'image/x-icon',
      sha256: 'b'.repeat(64),
      sizeBytes: 3,
      width: 32,
      height: 32,
      updatedAt: '2026-12-16T00:00:01.000Z',
      data: Buffer.from([9, 8, 7]),
    };

    await dao.upsert(logoRecord);
    await dao.upsert(faviconRecord);

    expect(getBrandingDir()).toBe(path.join(tempDir, 'branding'));

    const loadedLogo = await dao.get('logo');
    expect(loadedLogo).toEqual(logoRecord);

    const list = await dao.listMetadata();
    expect(list.logo?.sha256).toBe('a'.repeat(64));
    expect(list.favicon?.sha256).toBe('b'.repeat(64));

    // Delete only logo; favicon remains untouched.
    expect(await dao.delete('logo')).toBe(true);
    expect(await dao.delete('logo')).toBe(false);
    expect(await dao.get('logo')).toBeNull();
    expect((await dao.get('favicon'))?.data).toEqual(faviconRecord.data);
  });

  it('treats orphaned or corrupt metadata as missing instead of throwing', async () => {
    const dir = getBrandingDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'logo.meta.json'), '{not-json', 'utf8');
    fs.writeFileSync(path.join(dir, 'logo.bin'), Buffer.from([1, 2, 3]));

    expect(await dao.getMetadata('logo')).toBeNull();
    expect(await dao.get('logo')).toBeNull();

    // Metadata without binary payload is also treated as missing.
    fs.writeFileSync(
      path.join(dir, 'favicon.meta.json'),
      JSON.stringify({
        kind: 'favicon',
        mimeType: 'image/png',
        sha256: 'c'.repeat(64),
        sizeBytes: 3,
        updatedAt: '2026-12-16T00:00:00.000Z',
      }),
      'utf8',
    );
    expect(await dao.getMetadata('favicon')).toBeNull();
  });
});
