import {
  BRANDING_LIMITS,
  BrandingImageValidationError,
  buildBrandingAssetUrl,
  isBrandingAssetKind,
  validateBrandingImage,
} from '../../src/utils/brandingImage.js';

const createPngBuffer = (width: number, height: number, extraBytes = 0): Buffer => {
  const buf = Buffer.alloc(33 + extraBytes);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR length = 13
  buf.writeUInt32BE(13, 8);
  // IHDR chunk type
  buf.write('IHDR', 12, 'ascii');
  // Width and height
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
};

const createIcoBuffer = (entries: Array<{ width: number; height: number; payload?: Buffer }>): Buffer => {
  const headerSize = 6;
  const dirSize = entries.length * 16;
  const payloads = entries.map((entry) => entry.payload ?? Buffer.from([1, 2, 3, 4]));
  const totalSize = headerSize + dirSize + payloads.reduce((sum, p) => sum + p.length, 0);
  const buf = Buffer.alloc(totalSize);

  // ICONDIR header: reserved=0, type=1 (ICO), count=entries.length
  buf.writeUInt16LE(0, 0);
  buf.writeUInt16LE(1, 2);
  buf.writeUInt16LE(entries.length, 4);

  let dataOffset = headerSize + dirSize;
  entries.forEach((entry, index) => {
    const dirOffset = headerSize + index * 16;
    buf.writeUInt8(entry.width === 256 ? 0 : entry.width, dirOffset);
    buf.writeUInt8(entry.height === 256 ? 0 : entry.height, dirOffset + 1);
    buf.writeUInt32LE(payloads[index].length, dirOffset + 8);
    buf.writeUInt32LE(dataOffset, dirOffset + 12);
    payloads[index].copy(buf, dataOffset);
    dataOffset += payloads[index].length;
  });

  return buf;
};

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
      { width: 32, height: 32 },
      { width: 256, height: 256, payload: createPngBuffer(256, 256) },
    ]);
    const result = validateBrandingImage('favicon', ico);
    expect(result.mimeType).toBe('image/x-icon');
    expect(result.width).toBe(256);
    expect(result.height).toBe(256);
  });

  it('rejects ICO images for logo', () => {
    const ico = createIcoBuffer([{ width: 32, height: 32 }]);
    expect(() => validateBrandingImage('logo', ico)).toThrow(BrandingImageValidationError);
    expect(() => validateBrandingImage('logo', ico)).toThrow(/Only PNG images are allowed/);
  });

  it('rejects SVG, JPEG, and non-image payloads', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

    expect(() => validateBrandingImage('logo', svg)).toThrow(BrandingImageValidationError);
    expect(() => validateBrandingImage('favicon', svg)).toThrow(BrandingImageValidationError);
    expect(() => validateBrandingImage('logo', jpeg)).toThrow(BrandingImageValidationError);
    expect(() => validateBrandingImage('favicon', Buffer.alloc(0))).toThrow(/empty/i);
  });

  it('enforces file size limits per asset kind', () => {
    const oversizedLogo = createPngBuffer(64, 64, BRANDING_LIMITS.logo.maxBytes);
    expect(() => validateBrandingImage('logo', oversizedLogo)).toThrow(/512 KB/);

    const oversizedFavicon = createPngBuffer(32, 32, BRANDING_LIMITS.favicon.maxBytes);
    expect(() => validateBrandingImage('favicon', oversizedFavicon)).toThrow(/256 KB/);
  });

  it('enforces dimension bounds per asset kind', () => {
    expect(() => validateBrandingImage('logo', createPngBuffer(8, 8))).toThrow(/16x16/);
    expect(() => validateBrandingImage('logo', createPngBuffer(2048, 2048))).toThrow(/1024x1024/);
    expect(() => validateBrandingImage('favicon', createPngBuffer(600, 600))).toThrow(/512x512/);
  });

  it('rejects malformed PNG and out-of-bounds ICO files', () => {
    const badPng = createPngBuffer(64, 64);
    badPng.write('NOPE', 12, 'ascii');
    expect(() => validateBrandingImage('logo', badPng)).toThrow(/IHDR/);

    const badIco = createIcoBuffer([{ width: 32, height: 32 }]);
    // Corrupt bytesInRes to point past end of buffer
    badIco.writeUInt32LE(99999, 6 + 8);
    expect(() => validateBrandingImage('favicon', badIco)).toThrow(/out of bounds/i);
  });
});
