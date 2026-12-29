import { presentServerValues } from '../utils/serverValueVisibility.js';
import { isHostedModeEnabled } from '../services/hostedMode.js';
import { Request, Response } from 'express';
import config from '../config/index.js';
import { getDataService } from '../services/services.js';
import { DataService } from '../services/dataService.js';
import { IUser } from '../types/index.js';
import {
  getGroupDao,
  getOAuthClientDao,
  getOAuthTokenDao,
  getServerDao,
  getSystemConfigDao,
  getUserConfigDao,
  getUserDao,
  getBearerKeyDao,
  getBrandingAssetDao,
} from '../dao/DaoFactory.js';
import { buildBrandingAssetUrl } from '../utils/brandingImage.js';
import { getBetterAuthRuntimeConfig } from '../services/betterAuthConfig.js';
import { logger } from '../utils/logger.js';

const dataService: DataService = getDataService();

const requireAdmin = (req: Request, res: Response): boolean => {
  const user = (req as any).user;
  if (!user || !user.isAdmin) {
    res.status(403).json({
      success: false,
      message: 'Admin privileges required',
    });
    return false;
  }
  return true;
};

/**
 * Get runtime configuration for frontend
 */
export const getRuntimeConfig = (req: Request, res: Response): void => {
  try {
    const runtimeConfig = {
      basePath: config.basePath,
      isHosted: isHostedModeEnabled(),
      smartRoutingPath: config.smartRoutingPath,
      version: config.mcpHubVersion,
      name: config.mcpHubName,
    };

    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    res.json({
      success: true,
      data: runtimeConfig,
    });
  } catch (error) {
    logger.error('Error getting runtime config:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get runtime configuration',
    });
  }
};

/**
 * Get public system configuration (only skipAuth setting)
 * This endpoint doesn't require authentication to allow checking if dashboard login should be skipped
 */
export const getPublicConfig = async (req: Request, res: Response): Promise<void> => {
  try {
    const systemConfig = await getSystemConfigDao().get();
    const skipAuth = systemConfig?.routing?.skipAuth || false;
    const betterAuth = await getBetterAuthRuntimeConfig(systemConfig);
    let branding: {
      logo: { url: string; sha256: string; mimeType: string } | null;
      favicon: { url: string; sha256: string; mimeType: string } | null;
    } = { logo: null, favicon: null };
    try {
      const assets = await getBrandingAssetDao().listMetadata();
      branding = {
        logo: assets.logo
          ? {
              url: buildBrandingAssetUrl(config.basePath, 'logo', assets.logo.sha256),
              sha256: assets.logo.sha256,
              mimeType: assets.logo.mimeType,
            }
          : null,
        favicon: assets.favicon
          ? {
              url: buildBrandingAssetUrl(config.basePath, 'favicon', assets.favicon.sha256),
              sha256: assets.favicon.sha256,
              mimeType: assets.favicon.mimeType,
            }
          : null,
      };
    } catch (brandingError) {
      logger.warn('Failed to load branding asset metadata for public config', {
        error: brandingError,
      });
    }
    let permissions = {};
    if (skipAuth) {
      const user: IUser = {
        username: 'guest',
        password: '',
        isAdmin: true,
      };
      permissions = dataService.getPermissions(user);
    }

    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    res.json({
      success: true,
      data: {
        dashboardName: systemConfig?.dashboardName || '',
        branding,
        skipAuth,
        allowRegistration:
          systemConfig?.auth?.allowRegistration === true &&
          !betterAuth.disablePasswordLogin,
        permissions,
        betterAuth,
      },
    });
  } catch (error) {
    logger.error('Error getting public config:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get public configuration',
    });
  }
};

/**
 * Recursively remove null values from an object
 */
const omitSensitiveFields = <T extends Record<string, any>, K extends keyof T & string>(
  items: T[],
  fields: readonly K[],
): Omit<T, K>[] =>
  items.map((item) => {
    const sanitized = { ...item };
    for (const field of fields) {
      delete sanitized[field];
    }
    return sanitized;
  });

const removeNullValues = <T>(obj: T): T => {
  if (obj === null || obj === undefined) {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => removeNullValues(item)) as T;
  }
  if (typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (value !== null) {
        result[key] = removeNullValues(value);
      }
    }
    return result as T;
  }
  return obj;
};

/**
 * Get MCP settings in JSON format for export/copy
 * Supports both full settings and individual server configuration
 */
export const getMcpSettingsJson = async (req: Request, res: Response): Promise<void> => {
  if (!requireAdmin(req, res)) return;

  try {
    const { serverName } = req.query;
    if (serverName && typeof serverName === 'string') {
      // Return individual server configuration using DAO
      const serverDao = getServerDao();
      const serverConfig = await serverDao.findById(serverName);
      if (!serverConfig) {
        res.status(404).json({
          success: false,
          message: `Server '${serverName}' not found`,
        });
        return;
      }

      // Remove the 'name' field from config as it's used as the key
      const { name, ...configWithoutName } = serverConfig;
      // Remove null values from the config
      const cleanedConfig = removeNullValues(presentServerValues(configWithoutName));
      res.json({
        success: true,
        data: {
          mcpServers: {
            [name]: cleanedConfig,
          },
        },
      });
    } else {
      // Return full settings via DAO layer (supports both file and database modes)
      const [
        servers,
        users,
        groups,
        systemConfig,
        userConfigs,
        oauthClients,
        oauthTokens,
        bearerKeys,
      ] = await Promise.all([
        getServerDao().findAll(),
        getUserDao().findAll(),
        getGroupDao().findAll(),
        getSystemConfigDao().get(),
        getUserConfigDao().getAll(),
        getOAuthClientDao().findAll(),
        getOAuthTokenDao().findAll(),
        getBearerKeyDao().findAll(),
      ]);

      const mcpServers: Record<string, any> = {};
      for (const { name: serverConfigName, ...config } of servers) {
        mcpServers[serverConfigName] = removeNullValues(presentServerValues(config));
      }

      const settings = {
        mcpServers,
        users: omitSensitiveFields(users, ['password']),
        groups,
        systemConfig,
        userConfigs,
        oauthClients: omitSensitiveFields(oauthClients, ['clientSecret', 'clientSecretHash']),
        oauthTokens: omitSensitiveFields(oauthTokens, [
          'accessToken',
          'accessTokenHash',
          'refreshToken',
          'refreshTokenHash',
          'rotatedRefreshTokenHash',
        ]),
        bearerKeys: omitSensitiveFields(bearerKeys, ['token', 'tokenHash', 'lastUsedAt']),
      };

      res.json({
        success: true,
        data: settings,
      });
    }
  } catch (error) {
    logger.error('Error getting MCP settings JSON:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get MCP settings',
    });
  }
};
