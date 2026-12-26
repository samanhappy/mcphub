import crypto from 'node:crypto';
import { inflateSync } from 'node:zlib';
import type { BrandingAssetKind } from '../types/index.js';

export const BRANDING_LIMITS = {
  logo: {
    maxBytes: 512 * 1024, // 512 KB
    minDimension: 16,
    maxDimension: 1024,
    allowedMimeTypes: ['image/png'] as const,
  },
  favicon: {
    maxBytes: 256 * 1024, // 256 KB
    minDimension: 16,
    maxDimension: 512,
    allowedMimeTypes: ['image/png', 'image/x-icon'] as const,
  },
} as const;

export const MAX_BRANDING_UPLOAD_BYTES = Math.max(
  BRANDING_LIMITS.logo.maxBytes,
  BRANDING_LIMITS.favicon.maxBytes,
);

export interface ValidatedBrandingImage {
  kind: BrandingAssetKind;
  mimeType: 'image/png' | 'image/x-icon';
  sha256: string;
  sizeBytes: number;
  width: number;
  height: number;
  data: Buffer;
}

export class BrandingImageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrandingImageValidationError';
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const isBrandingAssetKind = (value: unknown): value is BrandingAssetKind =>
  value === 'logo' || value === 'favicon';

export const parseBrandingAssetKind = (value: unknown): BrandingAssetKind | null => {
  if (value === 'logo') return 'logo';
  if (value === 'favicon') return 'favicon';
  return null;
};

const isPngBuffer = (buffer: Buffer): boolean =>
  buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_SIGNATURE);

const isIcoBuffer = (buffer: Buffer): boolean =>
  buffer.length >= 22 && buffer.readUInt16LE(0) === 0 && buffer.readUInt16LE(2) === 1;

const crcTable = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});

const crc32 = (data: Buffer): number => {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

const parsePngDimensions = (
  buffer: Buffer,
  kind?: BrandingAssetKind,
): { width: number; height: number } => {
  const invalid = (): never => {
    throw new BrandingImageValidationError('Invalid PNG file: malformed image');
  };
  let offset = 8,
    width = 0,
    height = 0,
    depth = 0,
    color = -1,
    interlace = 0;
  let palette = false,
    idat = false,
    endedIdat = false,
    end = false;
  const chunks: Buffer[] = [];
  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) invalid();
    const length = buffer.readUInt32BE(offset);
    const next = offset + 12 + length;
    if (next > buffer.length) invalid();
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (
      !/^[A-Za-z]{4}$/.test(type) ||
      (buffer[offset + 6] & 32) !== 0 ||
      crc32(buffer.subarray(offset + 4, next - 4)) !== buffer.readUInt32BE(next - 4)
    )
      invalid();
    const data = buffer.subarray(offset + 8, next - 4);
    if (offset === 8 && type !== 'IHDR') invalid();
    if (type === 'IHDR') {
      if (offset !== 8 || length !== 13) invalid();
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      color = data[9];
      interlace = data[12];
      const depths: Record<number, number[]> = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      };
      if (
        !width ||
        !height ||
        !depths[color]?.includes(depth) ||
        data[10] !== 0 ||
        data[11] !== 0 ||
        interlace > 1
      )
        invalid();
      if (kind) validateDimensions(kind, width, height);
    } else if (type === 'PLTE') {
      if (
        palette ||
        idat ||
        color === 0 ||
        color === 4 ||
        !length ||
        length % 3 ||
        length > 768 ||
        (color === 3 && length / 3 > 2 ** depth)
      )
        invalid();
      palette = true;
    } else if (type === 'IDAT') {
      if (endedIdat || (color === 3 && !palette)) invalid();
      idat = true;
      chunks.push(data);
    } else if (type === 'IEND') {
      if (!idat || length !== 0 || next !== buffer.length) invalid();
      end = true;
    } else {
      if ((buffer[offset + 4] & 32) === 0) invalid();
      if (idat) endedIdat = true;
    }
    offset = next;
  }
  if (!end) invalid();
  const channels: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const passes = interlace
    ? [
        [0, 0, 8, 8],
        [4, 0, 8, 8],
        [0, 4, 4, 8],
        [2, 0, 4, 4],
        [0, 2, 2, 4],
        [1, 0, 2, 2],
        [0, 1, 1, 2],
      ]
    : [[0, 0, 1, 1]];
  const rows: Array<[number, number]> = [];
  let expected = 0;
  for (const [x, y, dx, dy] of passes) {
    const w = Math.max(0, Math.ceil((width - x) / dx));
    const h = Math.max(0, Math.ceil((height - y) / dy));
    if (!w || !h) continue;
    const row = Math.ceil((w * channels[color] * depth) / 8) + 1;
    rows.push([row, h]);
    expected += row * h;
  }
  try {
    const result = inflateSync(Buffer.concat(chunks), { maxOutputLength: expected });
    if (result.length !== expected) invalid();
    let pos = 0;
    for (const [row, count] of rows) {
      for (let i = 0; i < count; i++, pos += row) if (result[pos] > 4) invalid();
    }
  } catch {
    invalid();
  }
  return { width, height };
};

const validateDib = (data: Buffer, width: number, height: number): void => {
  const invalid = (): never => {
    throw new BrandingImageValidationError('Invalid ICO file: malformed bitmap');
  };
  if (data.length < 40) invalid();
  const header = data.readUInt32LE(0);
  if (
    ![40, 52, 56, 108, 124].includes(header) ||
    data.length < header ||
    data.readInt32LE(4) !== width ||
    data.readInt32LE(8) !== height * 2 ||
    data.readUInt16LE(12) !== 1
  )
    invalid();
  const bpp = data.readUInt16LE(14),
    compression = data.readUInt32LE(16);
  if (
    ![1, 4, 8, 16, 24, 32].includes(bpp) ||
    (compression !== 0 && !(compression === 3 && (bpp === 16 || bpp === 32)))
  )
    invalid();
  const colors = data.readUInt32LE(32);
  if (bpp <= 8 && colors > 2 ** bpp) invalid();
  const palette = bpp <= 8 ? (colors || 2 ** bpp) * 4 : colors * 4;
  const masks = compression === 3 && header === 40 ? 12 : 0;
  const xor = Math.ceil((width * bpp) / 32) * 4 * height;
  const and = Math.ceil(width / 32) * 4 * height;
  const minimum = header + masks + palette + xor;
  if (
    data.length < minimum ||
    (bpp !== 32 && data.length < minimum + and) ||
    (bpp === 32 && data.length !== minimum && data.length < minimum + and)
  )
    invalid();
};

const parseIcoDimensions = (buffer: Buffer): { width: number; height: number } => {
  const count = buffer.readUInt16LE(4);
  if (count === 0) {
    throw new BrandingImageValidationError('Invalid ICO file: contains no icon entries');
  }

  const directoryEnd = 6 + count * 16;
  if (directoryEnd > buffer.length) {
    throw new BrandingImageValidationError('Invalid ICO file: icon directory is truncated');
  }

  let maxWidth = 0;
  let maxHeight = 0;
  const validated = new Map<string, { width: number; height: number }>();
  let work = 0;
  let pixels = 0;

  for (let i = 0; i < count; i += 1) {
    const entryOffset = 6 + i * 16;
    const rawWidth = buffer.readUInt8(entryOffset);
    const rawHeight = buffer.readUInt8(entryOffset + 1);
    const bytesInRes = buffer.readUInt32LE(entryOffset + 8);
    const imageOffset = buffer.readUInt32LE(entryOffset + 12);

    if (
      bytesInRes === 0 ||
      imageOffset < directoryEnd ||
      imageOffset + bytesInRes > buffer.length
    ) {
      throw new BrandingImageValidationError('Invalid ICO file: icon entry data is out of bounds');
    }

    const width = rawWidth === 0 ? 256 : rawWidth;
    const height = rawHeight === 0 ? 256 : rawHeight;

    const entrySlice = buffer.subarray(imageOffset, imageOffset + bytesInRes);
    const key = `${imageOffset}:${bytesInRes}`;
    let dims = validated.get(key);
    if (!dims) {
      work += bytesInRes;
      if (work > buffer.length * 4)
        throw new BrandingImageValidationError('Invalid ICO file: excessive image data');
      pixels += width * height;
      if (pixels > 16 * 1024 * 1024)
        throw new BrandingImageValidationError('Invalid ICO file: excessive image data');
      if (isPngBuffer(entrySlice)) {
        if (entrySlice.readUInt32BE(16) !== width || entrySlice.readUInt32BE(20) !== height) {
          throw new BrandingImageValidationError('Invalid ICO file: inconsistent dimensions');
        }
        dims = parsePngDimensions(entrySlice);
      } else {
        validateDib(entrySlice, width, height);
        dims = { width, height };
      }
      validated.set(key, dims);
    }
    if (dims.width !== width || dims.height !== height)
      throw new BrandingImageValidationError('Invalid ICO file: inconsistent dimensions');

    if (width > maxWidth) maxWidth = width;
    if (height > maxHeight) maxHeight = height;
  }

  if (maxWidth === 0 || maxHeight === 0) {
    throw new BrandingImageValidationError('Invalid ICO file: unable to determine icon dimensions');
  }

  return { width: maxWidth, height: maxHeight };
};

const validateDimensions = (kind: BrandingAssetKind, width: number, height: number): void => {
  const { minDimension, maxDimension } = BRANDING_LIMITS[kind];
  if (
    width < minDimension ||
    height < minDimension ||
    width > maxDimension ||
    height > maxDimension
  ) {
    throw new BrandingImageValidationError(
      `${kind === 'logo' ? 'Logo' : 'Favicon'} dimensions must be between ${minDimension}x${minDimension} and ${maxDimension}x${maxDimension} pixels (received ${width}x${height})`,
    );
  }
};

/**
 * Validates an uploaded branding image buffer without transcoding or resizing.
 */
export const validateBrandingImage = (
  kind: BrandingAssetKind,
  buffer: Buffer,
): ValidatedBrandingImage => {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new BrandingImageValidationError('Uploaded image file is empty');
  }

  const limits = BRANDING_LIMITS[kind];
  if (buffer.length > limits.maxBytes) {
    const maxKb = Math.round(limits.maxBytes / 1024);
    throw new BrandingImageValidationError(
      `${kind === 'logo' ? 'Logo' : 'Favicon'} file size exceeds the ${maxKb} KB limit`,
    );
  }

  let mimeType: 'image/png' | 'image/x-icon';
  let dimensions: { width: number; height: number };

  if (isPngBuffer(buffer)) {
    mimeType = 'image/png';
    dimensions = parsePngDimensions(buffer, kind);
  } else if (kind === 'favicon' && isIcoBuffer(buffer)) {
    mimeType = 'image/x-icon';
    dimensions = parseIcoDimensions(buffer);
  } else {
    const expected = kind === 'logo' ? 'PNG' : 'PNG or ICO';
    throw new BrandingImageValidationError(
      `Unsupported ${kind} format. Only ${expected} images are allowed`,
    );
  }

  validateDimensions(kind, dimensions.width, dimensions.height);

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  return {
    kind,
    mimeType,
    sha256,
    sizeBytes: buffer.length,
    width: dimensions.width,
    height: dimensions.height,
    data: buffer,
  };
};

export const buildBrandingAssetUrl = (
  basePath: string,
  kind: BrandingAssetKind,
  sha256: string,
): string => `${basePath}/branding/${kind}?v=${sha256.slice(0, 16)}`;
