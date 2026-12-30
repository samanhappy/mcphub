import { OAuthApprovalDao, OAuthApprovalDaoImpl } from './OAuthApprovalDao.js';
import { PasskeyDao, PasskeyDaoImpl } from './PasskeyDao.js';
import { TotpDao, TotpDaoImpl } from './TotpDao.js';
import { ExternalIdentityDao, ExternalIdentityDaoImpl } from './ExternalIdentityDao.js';
import { CapabilitySnapshotDao, CapabilitySnapshotDaoImpl } from './CapabilitySnapshotDao.js';
import { CredentialBindingDao, CredentialBindingDaoImpl } from './CredentialBindingDao.js';
import { UserDao, UserDaoImpl } from './UserDao.js';
import { UserGroupDao, UserGroupDaoImpl } from './UserGroupDao.js';
import { ServerDao, ServerDaoImpl } from './ServerDao.js';
import { GroupDao, GroupDaoImpl } from './GroupDao.js';
import { SystemConfigDao, SystemConfigDaoImpl } from './SystemConfigDao.js';
import { UserConfigDao, UserConfigDaoImpl } from './UserConfigDao.js';
import { OAuthClientDao, OAuthClientDaoImpl } from './OAuthClientDao.js';
import { OAuthTokenDao, OAuthTokenDaoImpl } from './OAuthTokenDao.js';
import { BearerKeyDao, BearerKeyDaoImpl } from './BearerKeyDao.js';
import { ActivityDao } from './ActivityDao.js';
import { AuditDao } from './AuditDao.js';
import { BuiltinPromptDao, BuiltinPromptDaoImpl } from './BuiltinPromptDao.js';
import { BuiltinResourceDao, BuiltinResourceDaoImpl } from './BuiltinResourceDao.js';
import { BrandingAssetDao, BrandingAssetDaoImpl } from './BrandingAssetDao.js';
import { logger } from '../utils/logger.js';

/**
 * DAO Factory interface for creating DAO instances
 */
export interface DaoFactory {
  getOAuthApprovalDao(): OAuthApprovalDao;
  getPasskeyDao(): PasskeyDao;
  getTotpDao(): TotpDao;
  getExternalIdentityDao(): ExternalIdentityDao;
  getCapabilitySnapshotDao(): CapabilitySnapshotDao;
  getCredentialBindingDao(): CredentialBindingDao;
  getUserDao(): UserDao;
  getUserGroupDao(): UserGroupDao;
  getServerDao(): ServerDao;
  getGroupDao(): GroupDao;
  getSystemConfigDao(): SystemConfigDao;
  getUserConfigDao(): UserConfigDao;
  getOAuthClientDao(): OAuthClientDao;
  getOAuthTokenDao(): OAuthTokenDao;
  getBearerKeyDao(): BearerKeyDao;
  getBuiltinPromptDao(): BuiltinPromptDao;
  getBuiltinResourceDao(): BuiltinResourceDao;
  getBrandingAssetDao(): BrandingAssetDao;
  getActivityDao?(): ActivityDao; // Optional - only available in database mode
  getAuditDao?(): AuditDao; // Optional - only available in database mode
}

/**
 * Default DAO factory implementation using JSON file-based DAOs
 */
export class JsonFileDaoFactory implements DaoFactory {
  private static instance: JsonFileDaoFactory;

  private userDao: UserDao | null = null;
  private userGroupDao: UserGroupDao | null = null;
  private serverDao: ServerDao | null = null;
  private groupDao: GroupDao | null = null;
  private systemConfigDao: SystemConfigDao | null = null;
  private userConfigDao: UserConfigDao | null = null;
  private oauthClientDao: OAuthClientDao | null = null;
  private oauthTokenDao: OAuthTokenDao | null = null;
  private bearerKeyDao: BearerKeyDao | null = null;
  private builtinPromptDao: BuiltinPromptDao | null = null;
  private builtinResourceDao: BuiltinResourceDao | null = null;

  /**
   * Get singleton instance
   */
  public static getInstance(): JsonFileDaoFactory {
    if (!JsonFileDaoFactory.instance) {
      JsonFileDaoFactory.instance = new JsonFileDaoFactory();
    }
    return JsonFileDaoFactory.instance;
  }

  private constructor() {
    // Private constructor for singleton
  }

  getOAuthApprovalDao(): OAuthApprovalDao {
    return new OAuthApprovalDaoImpl();
  }

  getPasskeyDao(): PasskeyDao {
    return new PasskeyDaoImpl();
  }

  getTotpDao(): TotpDao {
    return new TotpDaoImpl();
  }

  getBrandingAssetDao(): BrandingAssetDao {
    return new BrandingAssetDaoImpl();
  }

  getExternalIdentityDao(): ExternalIdentityDao {
    return new ExternalIdentityDaoImpl();
  }

  getCapabilitySnapshotDao(): CapabilitySnapshotDao {
    return new CapabilitySnapshotDaoImpl();
  }

  getCredentialBindingDao(): CredentialBindingDao {
    return new CredentialBindingDaoImpl();
  }

  getUserDao(): UserDao {
    if (!this.userDao) {
      this.userDao = new UserDaoImpl();
    }
    return this.userDao;
  }

  getUserGroupDao(): UserGroupDao {
    if (!this.userGroupDao) {
      this.userGroupDao = new UserGroupDaoImpl();
    }
    return this.userGroupDao;
  }

  getServerDao(): ServerDao {
    if (!this.serverDao) {
      this.serverDao = new ServerDaoImpl();
    }
    return this.serverDao;
  }

  getGroupDao(): GroupDao {
    if (!this.groupDao) {
      this.groupDao = new GroupDaoImpl();
    }
    return this.groupDao;
  }

  getSystemConfigDao(): SystemConfigDao {
    if (!this.systemConfigDao) {
      this.systemConfigDao = new SystemConfigDaoImpl();
    }
    return this.systemConfigDao;
  }

  getUserConfigDao(): UserConfigDao {
    if (!this.userConfigDao) {
      this.userConfigDao = new UserConfigDaoImpl();
    }
    return this.userConfigDao;
  }

  getOAuthClientDao(): OAuthClientDao {
    if (!this.oauthClientDao) {
      this.oauthClientDao = new OAuthClientDaoImpl();
    }
    return this.oauthClientDao;
  }

  getOAuthTokenDao(): OAuthTokenDao {
    if (!this.oauthTokenDao) {
      this.oauthTokenDao = new OAuthTokenDaoImpl();
    }
    return this.oauthTokenDao;
  }

  getBearerKeyDao(): BearerKeyDao {
    if (!this.bearerKeyDao) {
      this.bearerKeyDao = new BearerKeyDaoImpl();
    }
    return this.bearerKeyDao;
  }

  getBuiltinPromptDao(): BuiltinPromptDao {
    if (!this.builtinPromptDao) {
      this.builtinPromptDao = new BuiltinPromptDaoImpl();
    }
    return this.builtinPromptDao;
  }

  getBuiltinResourceDao(): BuiltinResourceDao {
    if (!this.builtinResourceDao) {
      this.builtinResourceDao = new BuiltinResourceDaoImpl();
    }
    return this.builtinResourceDao;
  }

  /**
   * Reset all cached DAO instances (useful for testing)
   */
  public resetInstances(): void {
    this.userDao = null;
    this.userGroupDao = null;
    this.serverDao = null;
    this.groupDao = null;
    this.systemConfigDao = null;
    this.userConfigDao = null;
    this.oauthClientDao = null;
    this.oauthTokenDao = null;
    this.bearerKeyDao = null;
    this.builtinPromptDao = null;
    this.builtinResourceDao = null;
  }
}

/**
 * Global DAO factory instance
 */
let daoFactory: DaoFactory = JsonFileDaoFactory.getInstance();

/**
 * Set the global DAO factory (useful for dependency injection)
 */
export function setDaoFactory(factory: DaoFactory): void {
  daoFactory = factory;
}

/**
 * Get the global DAO factory
 */
export function getDaoFactory(): DaoFactory {
  return daoFactory;
}

/**
 * Switch to database-backed DAOs based on environment variable
 * This is synchronous and should be called during app initialization
 */
export async function initializeDaoFactory(): Promise<void> {
  // If USE_DB is explicitly set, use its value; otherwise, auto-detect based on DB_URL presence
  const useDatabase =
    process.env.USE_DB !== undefined ? process.env.USE_DB === 'true' : !!process.env.DB_URL;
  if (useDatabase) {
    logger.log('Using database-backed DAO implementations');
    // Dynamic import to avoid circular dependencies
    const { DatabaseDaoFactory } = await import('./DatabaseDaoFactory.js');
    setDaoFactory(DatabaseDaoFactory.getInstance());
  } else {
    logger.log('Using file-based DAO implementations');
    setDaoFactory(JsonFileDaoFactory.getInstance());
  }
}

/**
 * Convenience functions to get specific DAOs
 */
export function getUserDao(): UserDao {
  return getDaoFactory().getUserDao();
}

export function getUserGroupDao(): UserGroupDao {
  return getDaoFactory().getUserGroupDao();
}

export function getServerDao(): ServerDao {
  return getDaoFactory().getServerDao();
}

export function getGroupDao(): GroupDao {
  return getDaoFactory().getGroupDao();
}

export function getSystemConfigDao(): SystemConfigDao {
  return getDaoFactory().getSystemConfigDao();
}

export function getUserConfigDao(): UserConfigDao {
  return getDaoFactory().getUserConfigDao();
}

export function getOAuthClientDao(): OAuthClientDao {
  return getDaoFactory().getOAuthClientDao();
}

export function getOAuthTokenDao(): OAuthTokenDao {
  return getDaoFactory().getOAuthTokenDao();
}

export function getBearerKeyDao(): BearerKeyDao {
  return getDaoFactory().getBearerKeyDao();
}

export function getBuiltinPromptDao(): BuiltinPromptDao {
  return getDaoFactory().getBuiltinPromptDao();
}

export function getBuiltinResourceDao(): BuiltinResourceDao {
  return getDaoFactory().getBuiltinResourceDao();
}

export function getActivityDao(): ActivityDao | undefined {
  return getDaoFactory().getActivityDao?.();
}

/**
 * Check if activity logging is available (database mode only)
 */
export function isActivityLoggingEnabled(): boolean {
  return typeof getDaoFactory().getActivityDao === 'function';
}

export function getAuditDao(): AuditDao | undefined {
  return getDaoFactory().getAuditDao?.();
}

/**
 * Check if configuration audit logging is available (database mode only)
 */
export function isAuditLoggingEnabled(): boolean {
  return typeof getDaoFactory().getAuditDao === 'function';
}

export function getCapabilitySnapshotDao(): CapabilitySnapshotDao {
  return getDaoFactory().getCapabilitySnapshotDao();
}

export function getCredentialBindingDao(): CredentialBindingDao {
  return getDaoFactory().getCredentialBindingDao();
}

export function getOAuthApprovalDao(): OAuthApprovalDao {
  return getDaoFactory().getOAuthApprovalDao();
}

export function getPasskeyDao(): PasskeyDao {
  return getDaoFactory().getPasskeyDao();
}

export function getTotpDao(): TotpDao {
  return getDaoFactory().getTotpDao();
}

export function getExternalIdentityDao(): ExternalIdentityDao {
  return getDaoFactory().getExternalIdentityDao();
}

export function getBrandingAssetDao(): BrandingAssetDao {
  return getDaoFactory().getBrandingAssetDao();
}
