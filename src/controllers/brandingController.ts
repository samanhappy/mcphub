import type { NextFunction, Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import config from '../config/index.js';
import { getBrandingAssetDao } from '../dao/DaoFactory.js';
import { getAppDataSource } from '../db/connection.js';
import { runInDatabaseTransaction } from '../db/transactionContext.js';
import { recordAuditEvent } from '../services/auditService.js';
import { isDatabaseModeEnabled } from '../utils/systemConfigCache.js';
import {
  BRANDING_LIMITS,
  BrandingImageValidationError,
  buildBrandingAssetUrl,
  MAX_BRANDING_UPLOAD_BYTES,
  parseBrandingAssetKind,
  validateBrandingImage,
} from '../utils/brandingImage.js';
import { logger } from '../utils/logger.js';

const receiveBrandingUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    // Allow slightly more than the max so kind-specific size errors (256 KB vs 512 KB)
    // can be reported with precise messages while still bounding memory usage.
    fileSize: MAX_BRANDING_UPLOAD_BYTES + 1024,
    files: 1,
    fields: 0,
    parts: 1,
  },
}).single('file');

const withBrandingTransaction = async <T>(work: () => Promise<T>): Promise<T> => {
  if (!isDatabaseModeEnabled()) return work();
  return getAppDataSource().transaction(async (manager) => {
    if (!manager.queryRunner) throw new Error('Missing branding transaction runner');
    return runInDatabaseTransaction(manager.queryRunner, work).result;
  });
};

export const brandingUploadMiddleware: RequestHandler = (req, res, next) => {
  receiveBrandingUpload(req, res, (error) => {
    if (error) {
      if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
        const kind = parseBrandingAssetKind(req.params.kind);
        const limitBytes = kind
          ? BRANDING_LIMITS[kind].maxBytes
          : MAX_BRANDING_UPLOAD_BYTES;
        res.status(400).json({
          success: false,
          message: `Image file exceeds the maximum allowed size of ${Math.round(limitBytes / 1024)} KB`,
        });
        return;
      }
      res.status(400).json({
        success: false,
        message: 'Invalid branding image upload',
      });
      return;
    }
    next();
  });
};

const sendAssetResponse = (
  req: Request,
  res: Response,
  asset: { mimeType: string; sha256: string; data: Buffer },
  immutable: boolean,
): void => {
  const etag = `"${asset.sha256}"`;
  res.setHeader('Content-Type', asset.mimeType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('ETag', etag);
  res.setHeader(
    'Cache-Control',
    immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate',
  );

  if (req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return;
  }

  res.status(200).send(asset.data);
};

/**
 * GET /branding/:kind — public unauthenticated branding asset endpoint.
 */
export const getPublicBrandingAsset = async (req: Request, res: Response): Promise<void> => {
  const kind = parseBrandingAssetKind(req.params.kind);
  if (!kind) {
    res.status(404).end();
    return;
  }

  try {
    const asset = await getBrandingAssetDao().get(kind);
    if (!asset) {
      res.status(404).end();
      return;
    }

    const versionParam = typeof req.query.v === 'string' ? req.query.v : '';
    const immutable = versionParam.length > 0 && versionParam === asset.sha256.slice(0, 16);
    sendAssetResponse(req, res, asset, immutable);
  } catch (error) {
    logger.error('Failed to serve branding asset', { kind, error });
    res.status(500).end();
  }
};

/**
 * GET /favicon.ico — serves the custom favicon when configured, otherwise falls
 * through to the built-in static favicon.ico.
 */
export const serveCustomFavicon = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const asset = await getBrandingAssetDao().get('favicon');
    if (!asset) {
      next();
      return;
    }
    sendAssetResponse(req, res, asset, false);
  } catch (error) {
    logger.warn('Failed to load custom favicon; falling back to default', { error });
    next();
  }
};

/**
 * PUT /api/branding/:kind — upload and validate a custom logo or favicon.
 */
export const uploadBrandingAsset = async (req: Request, res: Response): Promise<void> => {
  const kind = parseBrandingAssetKind(req.params.kind);
  if (!kind) {
    res.status(400).json({
      success: false,
      message: 'Branding asset kind must be "logo" or "favicon"',
    });
    return;
  }

  if (!req.file || !req.file.buffer) {
    res.status(400).json({
      success: false,
      message: 'No image file provided',
    });
    return;
  }

  try {
    const validated = validateBrandingImage(kind, req.file.buffer);
    const metadata = await withBrandingTransaction(async () => {
      const saved = await getBrandingAssetDao().upsert({
        ...validated,
        updatedAt: new Date().toISOString(),
      });
      await recordAuditEvent(req, { action: 'branding.upload', targetType: 'system_config', targetId: kind });
      return saved;
    });

    res.status(200).json({
      success: true,
      data: {
        ...metadata,
        url: buildBrandingAssetUrl(config.basePath, kind, metadata.sha256),
      },
    });
  } catch (error) {
    if (error instanceof BrandingImageValidationError) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
      return;
    }

    logger.error('Failed to upload branding asset', { kind, error });
    res.status(500).json({
      success: false,
      message: 'Failed to save branding image',
    });
  }
};

/**
 * DELETE /api/branding/:kind — reset a custom logo or favicon back to default.
 */
export const deleteBrandingAsset = async (req: Request, res: Response): Promise<void> => {
  const kind = parseBrandingAssetKind(req.params.kind);
  if (!kind) {
    res.status(400).json({
      success: false,
      message: 'Branding asset kind must be "logo" or "favicon"',
    });
    return;
  }

  try {
    const deleted = await withBrandingTransaction(async () => {
      const removed = await getBrandingAssetDao().delete(kind);
      if (removed) await recordAuditEvent(req, { action: 'branding.reset', targetType: 'system_config', targetId: kind });
      return removed;
    });
    res.status(200).json({
      success: true,
      data: {
        kind,
        deleted,
      },
    });
  } catch (error) {
    logger.error('Failed to reset branding asset', { kind, error });
    res.status(500).json({
      success: false,
      message: 'Failed to reset branding image',
    });
  }
};
