import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  brandingUploadMiddleware,
  deleteBrandingAsset,
  getPublicBrandingAsset,
  serveCustomFavicon,
  uploadBrandingAsset,
} from '../../src/controllers/brandingController.js';
import { getPublicConfig } from '../../src/controllers/configController.js';

const createPngBuffer = (width: number, height: number): Buffer => {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
};

const createIcoBuffer = (width: number, height: number): Buffer => {
  const payload = Buffer.from([1, 2, 3, 4]);
  const buf = Buffer.alloc(6 + 16 + payload.length);
  buf.writeUInt16LE(0, 0);
  buf.writeUInt16LE(1, 2);
  buf.writeUInt16LE(1, 4);
  buf.writeUInt8(width, 6);
  buf.writeUInt8(height, 7);
  buf.writeUInt32LE(payload.length, 6 + 8);
  buf.writeUInt32LE(22, 6 + 12);
  payload.copy(buf, 22);
  return buf;
};

describe('brandingController', () => {
  const originalSettingsPath = process.env.MCPHUB_SETTING_PATH;
  let tempDir: string;
  let app: express.Express;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-branding-ctrl-'));
    const settingsPath = path.join(tempDir, 'mcp_settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ mcpServers: {}, systemConfig: {} }), 'utf8');
    process.env.MCPHUB_SETTING_PATH = settingsPath;

    app = express();
    app.get('/public-config', getPublicConfig);
    app.get('/branding/:kind', getPublicBrandingAsset);
    app.get('/favicon.ico', serveCustomFavicon, (_req, res) => {
      res.status(200).type('text/plain').send('default-favicon');
    });
    app.put('/api/branding/:kind', brandingUploadMiddleware, uploadBrandingAsset);
    app.delete('/api/branding/:kind', deleteBrandingAsset);
  });

  afterEach(() => {
    if (originalSettingsPath === undefined) {
      delete process.env.MCPHUB_SETTING_PATH;
    } else {
      process.env.MCPHUB_SETTING_PATH = originalSettingsPath;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('serves default favicon fallback and null branding metadata initially', async () => {
    const publicConfig = await request(app).get('/public-config').expect(200);
    expect(publicConfig.body.data.branding).toEqual({ logo: null, favicon: null });

    await request(app).get('/branding/logo').expect(404);
    const fav = await request(app).get('/favicon.ico').expect(200);
    expect(fav.text).toBe('default-favicon');
  });

  it('uploads, serves with cache/security headers, exposes in public-config, and resets independently', async () => {
    const logoPng = createPngBuffer(64, 64);
    const faviconIco = createIcoBuffer(32, 32);

    const uploadLogoRes = await request(app)
      .put('/api/branding/logo')
      .attach('file', logoPng, { filename: 'logo.png', contentType: 'image/png' })
      .expect(200);

    expect(uploadLogoRes.body.success).toBe(true);
    expect(uploadLogoRes.body.data.mimeType).toBe('image/png');
    expect(uploadLogoRes.body.data.url).toMatch(/^\/branding\/logo\?v=[0-9a-f]{16}$/);

    const uploadFaviconRes = await request(app)
      .put('/api/branding/favicon')
      .attach('file', faviconIco, { filename: 'favicon.ico', contentType: 'image/x-icon' })
      .expect(200);

    expect(uploadFaviconRes.body.success).toBe(true);
    expect(uploadFaviconRes.body.data.mimeType).toBe('image/x-icon');

    // Public config exposes both custom assets.
    const configRes = await request(app).get('/public-config').expect(200);
    expect(configRes.body.data.branding.logo.url).toBe(uploadLogoRes.body.data.url);
    expect(configRes.body.data.branding.favicon.url).toBe(uploadFaviconRes.body.data.url);

    // Versioned URL gets immutable caching and security headers.
    const logoRes = await request(app).get(uploadLogoRes.body.data.url).expect(200);
    expect(logoRes.headers['content-type']).toMatch(/^image\/png/);
    expect(logoRes.headers['x-content-type-options']).toBe('nosniff');
    expect(logoRes.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(logoRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(Buffer.from(logoRes.body)).toEqual(logoPng);

    // Matching ETag returns 304 Not Modified.
    await request(app)
      .get(uploadLogoRes.body.data.url)
      .set('If-None-Match', logoRes.headers.etag)
      .expect(304);

    // Unversioned URL uses must-revalidate.
    const unversionedRes = await request(app).get('/branding/logo').expect(200);
    expect(unversionedRes.headers['cache-control']).toBe('public, max-age=0, must-revalidate');

    // Direct /favicon.ico serves the custom favicon.
    const customFavRes = await request(app).get('/favicon.ico').expect(200);
    expect(customFavRes.headers['content-type']).toMatch(/^image\/x-icon/);
    expect(Buffer.from(customFavRes.body)).toEqual(faviconIco);

    // Resetting logo leaves favicon intact.
    const deleteLogoRes = await request(app).delete('/api/branding/logo').expect(200);
    expect(deleteLogoRes.body.data).toEqual({ kind: 'logo', deleted: true });
    await request(app).get('/branding/logo').expect(404);
    await request(app).get(uploadFaviconRes.body.data.url).expect(200);

    // Resetting favicon restores default /favicon.ico fallback.
    await request(app).delete('/api/branding/favicon').expect(200);
    const restoredFav = await request(app).get('/favicon.ico').expect(200);
    expect(restoredFav.text).toBe('default-favicon');
  });

  it('rejects invalid kinds, missing files, and unsupported image formats', async () => {
    await request(app)
      .put('/api/branding/other')
      .attach('file', createPngBuffer(32, 32), 'logo.png')
      .expect(400);

    await request(app).put('/api/branding/logo').expect(400);

    const svgRes = await request(app)
      .put('/api/branding/logo')
      .attach('file', Buffer.from('<svg></svg>'), 'logo.svg')
      .expect(400);
    expect(svgRes.body.success).toBe(false);
    expect(svgRes.body.message).toMatch(/PNG/);

    const oversizedFavicon = Buffer.alloc(600 * 1024);
    const oversizedRes = await request(app)
      .put('/api/branding/favicon')
      .attach('file', oversizedFavicon, 'favicon.png')
      .expect(400);
    expect(oversizedRes.body.success).toBe(false);
    expect(oversizedRes.body.message).toMatch(/256 KB/);
  });
});
