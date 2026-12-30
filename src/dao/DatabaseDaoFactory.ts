import { OAuthApprovalDaoDbImpl } from './OAuthApprovalDaoDbImpl.js';
import { PasskeyDaoDbImpl } from './PasskeyDaoDbImpl.js';
import { TotpDaoDbImpl } from './TotpDaoDbImpl.js';
import { BrandingAssetDaoDbImpl } from './BrandingAssetDaoDbImpl.js';
import { ExternalIdentityDaoDbImpl } from './ExternalIdentityDaoDbImpl.js';
import { CapabilitySnapshotDaoDbImpl } from './CapabilitySnapshotDaoDbImpl.js';
import { CredentialBindingDaoDbImpl } from './CredentialBindingDaoDbImpl.js';
import {
  DaoFactory,
  UserDao,
  UserGroupDao,
  ServerDao,
  GroupDao,
  SystemConfigDao,
  UserConfigDao,
  OAuthClientDao,
  OAuthTokenDao,
  BearerKeyDao,
  BuiltinPromptDao,
  BuiltinResourceDao,
} from './index.js';
import { UserDaoDbImpl } from './UserDaoDbImpl.js';
import { UserGroupDaoDbImpl } from './UserGroupDaoDbImpl.js';
import { ServerDaoDbImpl } from './ServerDaoDbImpl.js';
import { GroupDaoDbImpl } from './GroupDaoDbImpl.js';
import { SystemConfigDaoDbImpl } from './SystemConfigDaoDbImpl.js';
import { UserConfigDaoDbImpl } from './UserConfigDaoDbImpl.js';
import { OAuthClientDaoDbImpl } from './OAuthClientDaoDbImpl.js';
import { OAuthTokenDaoDbImpl } from './OAuthTokenDaoDbImpl.js';
import { BearerKeyDaoDbImpl } from './BearerKeyDaoDbImpl.js';
import { BuiltinPromptDaoDbImpl } from './BuiltinPromptDaoDbImpl.js';
import { BuiltinResourceDaoDbImpl } from './BuiltinResourceDaoDbImpl.js';
import { ActivityDao, ActivityDaoDbImpl } from './ActivityDao.js';
import { AuditDao, AuditDaoDbImpl } from './AuditDao.js';

/**
 * Database-backed DAO factory implementation
 */
export class DatabaseDaoFactory implements DaoFactory {
  private static instance: DatabaseDaoFactory;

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
  private activityDao: ActivityDao | null = null;
  private auditDao: AuditDao | null = null;

  /**
   * Get singleton instance
   */
  public static getInstance(): DatabaseDaoFactory {
    if (!DatabaseDaoFactory.instance) {
      DatabaseDaoFactory.instance = new DatabaseDaoFactory();
    }
    return DatabaseDaoFactory.instance;
  }

  private constructor() {
    // Private constructor for singleton
  }

  getOAuthApprovalDao(): OAuthApprovalDaoDbImpl {
    return new OAuthApprovalDaoDbImpl();
  }

  getPasskeyDao(): PasskeyDaoDbImpl {
    return new PasskeyDaoDbImpl();
  }

  getTotpDao(): TotpDaoDbImpl {
    return new TotpDaoDbImpl();
  }

  getBrandingAssetDao(): BrandingAssetDaoDbImpl {
    return new BrandingAssetDaoDbImpl();
  }

  getExternalIdentityDao(): ExternalIdentityDaoDbImpl {
    return new ExternalIdentityDaoDbImpl();
  }

  getCapabilitySnapshotDao(): CapabilitySnapshotDaoDbImpl {
    return new CapabilitySnapshotDaoDbImpl();
  }

  getCredentialBindingDao(): CredentialBindingDaoDbImpl {
    return new CredentialBindingDaoDbImpl();
  }

  getUserDao(): UserDao {
    if (!this.userDao) {
      this.userDao = new UserDaoDbImpl();
    }
    return this.userDao!;
  }

  getUserGroupDao(): UserGroupDao {
    if (!this.userGroupDao) {
      this.userGroupDao = new UserGroupDaoDbImpl();
    }
    return this.userGroupDao!;
  }

  getServerDao(): ServerDao {
    if (!this.serverDao) {
      this.serverDao = new ServerDaoDbImpl();
    }
    return this.serverDao!;
  }

  getGroupDao(): GroupDao {
    if (!this.groupDao) {
      this.groupDao = new GroupDaoDbImpl();
    }
    return this.groupDao!;
  }

  getSystemConfigDao(): SystemConfigDao {
    if (!this.systemConfigDao) {
      this.systemConfigDao = new SystemConfigDaoDbImpl();
    }
    return this.systemConfigDao!;
  }

  getUserConfigDao(): UserConfigDao {
    if (!this.userConfigDao) {
      this.userConfigDao = new UserConfigDaoDbImpl();
    }
    return this.userConfigDao!;
  }

  getOAuthClientDao(): OAuthClientDao {
    if (!this.oauthClientDao) {
      this.oauthClientDao = new OAuthClientDaoDbImpl();
    }
    return this.oauthClientDao!;
  }

  getOAuthTokenDao(): OAuthTokenDao {
    if (!this.oauthTokenDao) {
      this.oauthTokenDao = new OAuthTokenDaoDbImpl();
    }
    return this.oauthTokenDao!;
  }

  getBearerKeyDao(): BearerKeyDao {
    if (!this.bearerKeyDao) {
      this.bearerKeyDao = new BearerKeyDaoDbImpl();
    }
    return this.bearerKeyDao!;
  }

  getBuiltinPromptDao(): BuiltinPromptDao {
    if (!this.builtinPromptDao) {
      this.builtinPromptDao = new BuiltinPromptDaoDbImpl();
    }
    return this.builtinPromptDao!;
  }

  getBuiltinResourceDao(): BuiltinResourceDao {
    if (!this.builtinResourceDao) {
      this.builtinResourceDao = new BuiltinResourceDaoDbImpl();
    }
    return this.builtinResourceDao!;
  }

  getActivityDao(): ActivityDao {
    if (!this.activityDao) {
      this.activityDao = new ActivityDaoDbImpl();
    }
    return this.activityDao!;
  }

  getAuditDao(): AuditDao {
    if (!this.auditDao) {
      this.auditDao = new AuditDaoDbImpl();
    }
    return this.auditDao!;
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
    this.activityDao = null;
    this.auditDao = null;
  }
}
