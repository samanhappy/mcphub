import dotenv from 'dotenv';
import {
  getSmartRoutingPath,
  assertSmartRoutingSettingsAvailable,
} from '../utils/smartRoutingPath.js';
import fs from 'fs';
import { McpSettings, IUser } from '../types/index.js';
import { getConfigFilePath } from '../utils/path.js';
import { normalizeBasePath } from '../utils/basePath.js';
import { resolveListenHost } from '../utils/listenAddress.js';
import { getCachedSystemConfig, isDatabaseModeEnabled } from '../utils/systemConfigCache.js';
import { getPackageVersion } from '../utils/version.js';
import { getDataService } from '../services/services.js';
import { DataService } from '../services/dataService.js';
import { cloneDefaultOAuthServerConfig } from '../constants/oauthServerDefaults.js';

dotenv.config();

const defaultConfig = {
  port: process.env.PORT || 3000,
  host: resolveListenHost(process.env.MCPHUB_HOST),
  initTimeout: process.env.INIT_TIMEOUT || 300000,
  basePath: normalizeBasePath(process.env.BASE_PATH),
  smartRoutingPath: getSmartRoutingPath(),
  readonly: 'true' === process.env.READONLY || false,
  mcpHubName: 'mcphub',
  mcpHubVersion: getPackageVersion(),
};

const dataService: DataService = getDataService();

export const isWebDisabled = (): boolean => process.env.DISABLE_WEB === 'true';
import { logger } from '../utils/logger.js';

const ensureOAuthServerDefaults = (settings: McpSettings): boolean => {
  if (!settings.systemConfig) {
    settings.systemConfig = {
      oauthServer: cloneDefaultOAuthServerConfig(),
    };
    return true;
  }

  if (!settings.systemConfig.oauthServer) {
    settings.systemConfig.oauthServer = cloneDefaultOAuthServerConfig();
    return true;
  }

  return false;
};

// Settings cache
let settingsCache: McpSettings | null = null;
// mtime of the settings file our cache snapshot was read from. The file is
// re-read when it changes, mirroring JsonFileBaseDao so system settings do
// not behave differently from server definitions on external edits (#1081).
let lastModified = 0;
// In-process writes can share the same filesystem mtime.
let settingsGeneration = 0;
export const getSettingsGeneration = (): number => settingsGeneration;

export const getSettingsPath = (options?: { createDirectory?: boolean }): string => {
  return getConfigFilePath('mcp_settings.json', 'Settings', options);
};

export const loadOriginalSettings = (persistDefaults = true): McpSettings => {
  // If cache exists and the file hasn't changed, return cached data directly.
  if (settingsCache) {
    try {
      const stats = fs.statSync(getSettingsPath());
      if (lastModified === stats.mtimeMs) {
        return settingsCache;
      }
    } catch {
      // Missing/unreadable file — keep serving the cached snapshot.
      return settingsCache;
    }
  }

  const settingsPath = getSettingsPath();
  // check if file exists
  if (!fs.existsSync(settingsPath)) {
    logger.warn(`Settings file not found at ${settingsPath}, using default settings.`);
    const defaultSettings: McpSettings = { mcpServers: {}, users: [] };
    ensureOAuthServerDefaults(defaultSettings);
    // Cache default settings
    settingsCache = defaultSettings;
    lastModified = Date.now();
    return defaultSettings;
  }

  try {
    // Read and parse settings file
    const settingsData = fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '');
    const settings = JSON.parse(settingsData);
    const initialized = ensureOAuthServerDefaults(settings);
    if (initialized && persistDefaults) {
      try {
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
        clearSettingsCache();
      } catch (writeError) {
        logger.error('Failed to persist default OAuth server configuration', {
          writeError,
          settingsPath,
        });
      }
    }

    // Update cache
    settingsCache = settings;
    try {
      lastModified = fs.statSync(settingsPath).mtimeMs;
    } catch {
      lastModified = Date.now();
    }

    logger.log(`Loaded settings from ${settingsPath}`);
    return settings;
  } catch (error) {
    throw new Error(`Failed to load settings from ${settingsPath}: ${error}`, { cause: error });
  }
};

export const loadSettings = (user?: IUser): McpSettings => {
  return dataService.filterSettings!(loadOriginalSettings(), user);
};

export const saveSettings = (settings: McpSettings, user?: IUser): boolean => {
  const settingsPath = getSettingsPath();
  try {
    const mergedSettings = dataService.mergeSettings!(loadOriginalSettings(), settings, user);
    assertSmartRoutingSettingsAvailable(mergedSettings);
    fs.writeFileSync(settingsPath, JSON.stringify(mergedSettings, null, 2), 'utf8');

    // Invalidate every DAO snapshot, including writes in the same mtime tick.
    clearSettingsCache();
    settingsCache = mergedSettings;
    lastModified = fs.statSync(settingsPath).mtimeMs;

    return true;
  } catch (error) {
    logger.error('Failed to save settings', { settingsPath, error });
    return false;
  }
};

/**
 * Clear settings cache, force next loadSettings call to re-read from file
 */
export const clearSettingsCache = (): void => {
  settingsGeneration += 1;
  settingsCache = null;
  lastModified = 0;
};

/**
 * Get current cache status (for debugging)
 */
export const getSettingsCacheInfo = (): { hasCache: boolean } => {
  return {
    hasCache: settingsCache !== null,
  };
};

export function replaceEnvVars(
  input: Record<string, any>,
  envSource?: Record<string, string | undefined>,
): Record<string, any>;
export function replaceEnvVars(
  input: string[] | undefined,
  envSource?: Record<string, string | undefined>,
): string[];
export function replaceEnvVars(
  input: string,
  envSource?: Record<string, string | undefined>,
): string;
export function replaceEnvVars(
  input: Record<string, any> | string[] | string | undefined,
  envSource: Record<string, string | undefined> = process.env,
): Record<string, any> | string[] | string {
  // Handle object input - recursively expand all nested values
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const res: Record<string, any> = {};
    for (const [key, value] of Object.entries(input)) {
      if (typeof value === 'string') {
        res[key] = expandEnvVars(value, envSource);
      } else if (typeof value === 'object' && value !== null) {
        // Recursively handle nested objects and arrays
        res[key] = replaceEnvVars(value as any, envSource);
      } else {
        // Preserve non-string, non-object values (numbers, booleans, etc.)
        res[key] = value;
      }
    }
    return res;
  }

  // Handle array input - recursively expand all elements
  if (Array.isArray(input)) {
    return input.map((item) => {
      if (typeof item === 'string') {
        return expandEnvVars(item, envSource);
      } else if (typeof item === 'object' && item !== null) {
        return replaceEnvVars(item as any, envSource);
      }
      return item;
    });
  }

  // Handle string input
  if (typeof input === 'string') {
    return expandEnvVars(input, envSource);
  }

  // Handle undefined/null array input
  if (input === undefined || input === null) {
    return [];
  }

  return input;
}

const isVarNameStart = (char: string | undefined): boolean =>
  char !== undefined && ((char >= 'A' && char <= 'Z') || char === '_');

const isVarNameChar = (char: string | undefined): boolean =>
  isVarNameStart(char) || (char !== undefined && char >= '0' && char <= '9');

/**
 * Expand `${VAR}` and `$VAR` references in a single linear scan. Substituted
 * values are copied as-is and never scanned again, so a secret containing
 * `$` (e.g. `Pa$SWORD`) is not expanded a second time. A manual scan is used
 * instead of a regular expression so that adversarial input (many '${'
 * sequences) cannot trigger catastrophic backtracking.
 */
const expandVarReferences = (
  value: string,
  envSource: Record<string, string | undefined>,
): string => {
  let result = '';
  let i = 0;
  while (i < value.length) {
    if (value[i] === '$' && value[i + 1] === '{') {
      const closeIndex = value.indexOf('}', i + 2);
      if (closeIndex > i + 2) {
        const key = value.slice(i + 2, closeIndex);
        result += envSource[key] || '';
        i = closeIndex + 1;
        continue;
      }
    } else if (value[i] === '$' && isVarNameStart(value[i + 1])) {
      // $VAR format (common on Unix-like systems)
      let end = i + 2;
      while (isVarNameChar(value[end])) {
        end += 1;
      }
      result += envSource[value.slice(i + 1, end)] || '';
      i = end;
      continue;
    }
    result += value[i];
    i += 1;
  }
  return result;
};

/**
 * Expand environment variable references and trim leading/trailing whitespace.
 * Trimming here prevents hard-to-diagnose API failures caused by accidental
 * whitespace in values at the beginning or end of strings.
 */
export const expandEnvVars = (
  value: string,
  envSource: Record<string, string | undefined> = process.env,
): string => {
  if (typeof value !== 'string') {
    return String(value);
  }
  return expandVarReferences(value, envSource).trim();
};

export default defaultConfig;

export function getNameSeparator(): string {
  const cachedSystemConfig = getCachedSystemConfig();
  if (cachedSystemConfig?.nameSeparator) {
    return cachedSystemConfig.nameSeparator;
  }

  if (isDatabaseModeEnabled()) {
    return '-';
  }

  const settings = loadSettings();
  return settings.systemConfig?.nameSeparator || '-';
}
