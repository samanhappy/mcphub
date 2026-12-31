export interface OidcGroupMappingConfig {
  enabled: boolean;
  envKillSwitchActive: boolean;
  providerId: string;
  trustedIssuer: string | null;
  expectedTenantId: string | null;
  groupClaimName: string;
  updatedBy: string | null;
  updatedAt: string;
}

export interface OidcGroupMappingRule {
  id: string;
  providerId: string;
  trustedIssuer: string;
  expectedTenantId: string | null;
  externalGroupId: string;
  externalGroupLabel: string | null;
  localUserGroupId: string;
  localUserGroupName?: string;
  enabled: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OidcGroupSyncDiagnostic {
  userId: string;
  username?: string;
  providerId: string;
  lastStatus: 'success' | 'rejected';
  lastReasonCode: string | null;
  matchedMappingCount: number;
  grantedGroupCount: number;
  syncedAt: string;
}

export interface LocalUserGroupOption {
  id: string;
  name: string;
  description?: string;
  memberCount: number;
}
