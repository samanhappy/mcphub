import {
  BRANDING_LIMITS,
  BrandingImageValidationError,
  buildBrandingAssetUrl,
  isBrandingAssetKind,
  validateBrandingImage,
} from '../../src/utils/brandingImage.js';

import fs from 'node:fs';
import { deflateSync } from 'node:zlib';
import { chunk, createIcoBuffer, createPngBuffer } from '../fixtures/branding/images.js';

describe('brandingImage', () => {
  it('validates asset kind helper', () => {
    expect(isBrandingAssetKind('logo')).toBe(true);
    expect(isBrandingAssetKind('favicon')).toBe(true);
    expect(isBrandingAssetKind('banner')).toBe(false);
    expect(isBrandingAssetKind(undefined)).toBe(false);
  });

  it('builds content-hashed asset URLs with base path', () => {
    const hash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    expect(buildBrandingAssetUrl('', 'logo', hash)).toBe('/branding/logo?v=0123456789abcdef');
    expect(buildBrandingAssetUrl('/hub', 'favicon', hash)).toBe(
      '/hub/branding/favicon?v=0123456789abcdef',
    );
  });

  it('accepts valid PNG images for logo and favicon', () => {
    const logoPng = createPngBuffer(128, 128);
    const logoResult = validateBrandingImage('logo', logoPng);
    expect(logoResult.mimeType).toBe('image/png');
    expect(logoResult.width).toBe(128);
    expect(logoResult.height).toBe(128);
    expect(logoResult.sizeBytes).toBe(logoPng.length);
    expect(logoResult.sha256).toHaveLength(64);

    const faviconPng = createPngBuffer(32, 32);
    const faviconResult = validateBrandingImage('favicon', faviconPng);
    expect(faviconResult.mimeType).toBe('image/png');
    expect(faviconResult.width).toBe(32);
    expect(faviconResult.height).toBe(32);
  });

  it('accepts valid ICO images for favicon including 256px and embedded PNG entries', () => {
    const ico = createIcoBuffer([
      { width: 32, height: 32, payload: createPngBuffer(32, 32) },
      { width: 256, height: 256, payload: createPngBuffer(256, 256) },
    ]);
    const result = validateBrandingImage('favicon', ico);
    expect(result.mimeType).toBe('image/x-icon');
    expect(result.width).toBe(256);
    expect(result.height).toBe(256);
  });

  it('rejects ICO images for logo', () => {
    const ico = createIcoBuffer([{ width: 32, height: 32, payload: createPngBuffer(32, 32) }]);
    expect(() => validateBrandingImage('logo', ico)).toThrow(BrandingImageValidationError);
    expect(() => validateBrandingImage('logo', ico)).toThrow(/Only PNG images are allowed/);
  });

  it('rejects SVG, JPEG, and non-image payloads', () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

    expect(() => validateBrandingImage('logo', svg)).toThrow(BrandingImageValidationError);
    expect(() => validateBrandingImage('favicon', svg)).toThrow(BrandingImageValidationError);
    expect(() => validateBrandingImage('logo', jpeg)).toThrow(BrandingImageValidationError);
    expect(() => validateBrandingImage('favicon', Buffer.alloc(0))).toThrow(/empty/i);
  });

  it('enforces file size limits per asset kind', () => {
    const oversizedLogo = Buffer.alloc(BRANDING_LIMITS.logo.maxBytes + 1);
    expect(() => validateBrandingImage('logo', oversizedLogo)).toThrow(/512 KB/);

    const oversizedFavicon = Buffer.alloc(BRANDING_LIMITS.favicon.maxBytes + 1);
    expect(() => validateBrandingImage('favicon', oversizedFavicon)).toThrow(/256 KB/);
  });

  it('enforces dimension bounds per asset kind', () => {
    expect(() => validateBrandingImage('logo', createPngBuffer(8, 8))).toThrow(/16x16/);
    expect(() => validateBrandingImage('logo', createPngBuffer(1025, 16))).toThrow(/1024x1024/);
    expect(() => validateBrandingImage('favicon', createPngBuffer(600, 600))).toThrow(/512x512/);
    const oversizedHeader = createPngBuffer(513, 16).subarray(0, 33);
    const invalidRaster = Buffer.concat([
      oversizedHeader,
      chunk('IDAT', Buffer.from('bad')),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    expect(() => validateBrandingImage('favicon', invalidRaster)).toThrow(/512x512/);
    const ico = createIcoBuffer([
      { width: 8, height: 8, payload: createPngBuffer(8, 8) },
      { width: 32, height: 32, payload: createPngBuffer(32, 32) },
    ]);
    expect(validateBrandingImage('favicon', ico).width).toBe(32);
  });

  it('rejects malformed PNG and out-of-bounds ICO files', () => {
    const badPng = createPngBuffer(64, 64);
    badPng.write('NOPE', 12, 'ascii');
    expect(() => validateBrandingImage('logo', badPng)).toThrow(BrandingImageValidationError);

    const badIco = createIcoBuffer([{ width: 32, height: 32, payload: createPngBuffer(32, 32) }]);
    // Corrupt bytesInRes to point past end of buffer
    badIco.writeUInt32LE(99999, 6 + 8);
    expect(() => validateBrandingImage('favicon', badIco)).toThrow(/out of bounds/i);
  });

  it('accepts Adam7 and the shipped DIB favicon', () => {
    // magick -size 31x29 gradient:'#f34-#25c' -strip -interlace PNG adam7-gradient.png
    const adam7 = fs.readFileSync('tests/fixtures/branding/adam7-gradient.png');
    expect(validateBrandingImage('logo', adam7)).toMatchObject({ width: 31, height: 29 });
    expect(validateBrandingImage('favicon', fs.readFileSync('frontend/favicon.ico')).mimeType).toBe(
      'image/x-icon',
    );
  });

  it('rejects damaged chunks, invalid compressed data and a bad later ICO entry', () => {
    const png = createPngBuffer(32, 32);
    const corrupt = Buffer.from(png);
    corrupt[29] ^= 1;
    expect(() => validateBrandingImage('logo', corrupt)).toThrow(BrandingImageValidationError);
    const invalidData = Buffer.concat([
      png.subarray(0, 33),
      chunk('IDAT', Buffer.from('not zlib')),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    expect(() => validateBrandingImage('logo', invalidData)).toThrow(BrandingImageValidationError);
    const ico = createIcoBuffer([
      { width: 32, height: 32, payload: png },
      { width: 32, height: 32, payload: Buffer.alloc(40) },
    ]);
    expect(() => validateBrandingImage('favicon', ico)).toThrow(BrandingImageValidationError);
  });

  it('rejects invalid PNG ordering, palettes and raster lengths', () => {
    const png = createPngBuffer(32, 32);
    const sig = png.subarray(0, 8);
    const header = png.subarray(8, 33);
    const end = chunk('IEND', Buffer.alloc(0));
    const ihdr = Buffer.from(header.subarray(8, 21));
    ihdr[9] = 3;
    const indexed = chunk('IHDR', ihdr);
    const idat = chunk('IDAT', deflateSync(Buffer.alloc(32 * 33)));
    const palette = chunk('PLTE', Buffer.from([0, 0, 0]));
    expect(
      validateBrandingImage('logo', Buffer.concat([sig, indexed, palette, idat, end])).width,
    ).toBe(32);
    const cases = [
      Buffer.concat([sig, indexed, idat, end]),
      Buffer.concat([sig, indexed, palette, palette, idat, end]),
      Buffer.concat([sig, header, chunk('IDAT', deflateSync(Buffer.alloc(1))), end]),
      Buffer.concat([sig, header, chunk('IDAT', deflateSync(Buffer.alloc(32 * 129 + 1))), end]),
      Buffer.concat([
        sig,
        header,
        chunk('IDAT', deflateSync(Buffer.alloc(32 * 129))),
        chunk('tEXt', Buffer.alloc(0)),
        chunk('IDAT', Buffer.alloc(0)),
        end,
      ]),
      Buffer.concat([png, Buffer.from([0])]),
    ];
    for (const bad of cases)
      expect(() => validateBrandingImage('logo', bad)).toThrow(BrandingImageValidationError);
  });

  it('accepts unused trailing bytes in the final IDAT', () => {
    const png = createPngBuffer(32, 32);
    const compressed = deflateSync(Buffer.alloc(32 * 129));
    const split = Math.floor(compressed.length / 2);
    const padded = Buffer.concat([
      png.subarray(0, 33),
      chunk('IDAT', compressed.subarray(0, split)),
      chunk('IDAT', Buffer.concat([compressed.subarray(split), Buffer.from([1, 2, 3])])),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    expect(validateBrandingImage('logo', padded).width).toBe(32);
  });

  it('accepts 4-bit palette DIBs with an AND mask and rejects a truncated mask', () => {
    const dib = Buffer.alloc(40 + 16 * 4 + 16 * 8 + 16 * 4);
    dib.writeUInt32LE(40, 0);
    dib.writeInt32LE(16, 4);
    dib.writeInt32LE(32, 8);
    dib.writeUInt16LE(1, 12);
    dib.writeUInt16LE(4, 14);
    const ico = (payload: Buffer) => createIcoBuffer([{ width: 16, height: 16, payload }]);
    expect(validateBrandingImage('favicon', ico(dib)).width).toBe(16);
    expect(() => validateBrandingImage('favicon', ico(dib.subarray(0, -1)))).toThrow(
      BrandingImageValidationError,
    );
  });

  it('accepts 32-bit DIBs with or without a complete AND mask', () => {
    const dib = Buffer.alloc(40 + 16 * 16 * 4);
    dib.writeUInt32LE(40, 0);
    dib.writeInt32LE(16, 4);
    dib.writeInt32LE(32, 8);
    dib.writeUInt16LE(1, 12);
    dib.writeUInt16LE(32, 14);
    dib.fill(0xff, 40);
    const withMask = Buffer.concat([dib, Buffer.alloc(16 * 4)]);
    const ico = (payload: Buffer) => createIcoBuffer([{ width: 16, height: 16, payload }]);
    expect(validateBrandingImage('favicon', ico(dib)).width).toBe(16);
    expect(validateBrandingImage('favicon', ico(withMask)).width).toBe(16);
    expect(() => validateBrandingImage('favicon', ico(withMask.subarray(0, -1)))).toThrow(
      BrandingImageValidationError,
    );
  });
});
