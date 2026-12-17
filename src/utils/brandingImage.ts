import crypto from 'node:crypto';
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
  buffer.length >= 22 &&
  buffer.readUInt16LE(0) === 0 &&
  buffer.readUInt16LE(2) === 1;

const parsePngDimensions = (buffer: Buffer): { width: number; height: number } => {
  if (buffer.length < 24) {
    throw new BrandingImageValidationError('Invalid PNG file: header is truncated');
  }

  const ihdrLength = buffer.readUInt32BE(8);
  const ihdrType = buffer.subarray(12, 16).toString('ascii');
  if (ihdrType !== 'IHDR' || ihdrLength !== 13) {
    throw new BrandingImageValidationError('Invalid PNG file: missing or malformed IHDR chunk');
  }

  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width === 0 || height === 0) {
    throw new BrandingImageValidationError('Invalid PNG file: dimensions must be greater than zero');
  }

  return { width, height };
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

  for (let i = 0; i < count; i += 1) {
    const entryOffset = 6 + i * 16;
    const rawWidth = buffer.readUInt8(entryOffset);
    const rawHeight = buffer.readUInt8(entryOffset + 1);
    const bytesInRes = buffer.readUInt32LE(entryOffset + 8);
    const imageOffset = buffer.readUInt32LE(entryOffset + 12);

    if (bytesInRes === 0 || imageOffset < directoryEnd || imageOffset + bytesInRes > buffer.length) {
      throw new BrandingImageValidationError('Invalid ICO file: icon entry data is out of bounds');
    }

    let width = rawWidth === 0 ? 256 : rawWidth;
    let height = rawHeight === 0 ? 256 : rawHeight;

    // Embedded PNG entries inside ICO may declare exact dimensions in IHDR.
    const entrySlice = buffer.subarray(imageOffset, imageOffset + bytesInRes);
    if (isPngBuffer(entrySlice)) {
      const pngDims = parsePngDimensions(entrySlice);
      width = pngDims.width;
      height = pngDims.height;
    }

    if (width > maxWidth) maxWidth = width;
    if (height > maxHeight) maxHeight = height;
  }

  if (maxWidth === 0 || maxHeight === 0) {
    throw new BrandingImageValidationError('Invalid ICO file: unable to determine icon dimensions');
  }

  return { width: maxWidth, height: maxHeight };
};

const validateDimensions = (
  kind: BrandingAssetKind,
  width: number,
  height: number,
): void => {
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
    dimensions = parsePngDimensions(buffer);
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
