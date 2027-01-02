export const EE_OIDC_GROUP_MAPPING_TABLES = {
  config: 'ee_oidc_group_mapping_config',
  mappings: 'ee_oidc_group_mappings',
  diagnostics: 'ee_oidc_group_sync_diagnostics',
} as const;

export const EE_OIDC_GROUP_MAPPING_TABLE_LIST: readonly string[] = [
  EE_OIDC_GROUP_MAPPING_TABLES.config,
  EE_OIDC_GROUP_MAPPING_TABLES.mappings,
  EE_OIDC_GROUP_MAPPING_TABLES.diagnostics,
];

export const OIDC_GROUP_MAPPING_ENV_KILL_SWITCH = 'MCPHUB_OIDC_GROUP_MAPPING_DISABLED';
export const EE_OIDC_GROUP_MAPPING_ENV_KILL_SWITCH = 'MCPHUB_EE_OIDC_GROUP_MAPPING_DISABLED';
export const EE_OIDC_GROUP_MAPPING_STRATEGY_ID = 'ee-oidc-group-mapping';
export const DEFAULT_OIDC_PROVIDER_ID = 'oidc';
export const DEFAULT_GROUP_CLAIM_NAME = 'groups';

export const formatOidcMembershipSource = (providerId: string): string => `oidc:${providerId}`;

export interface EeOidcGroupMappingConfig {
  enabled: boolean;
  envKillSwitchActive: boolean;
  providerId: string;
  trustedIssuer: string | null;
  expectedTenantId: string | null;
  groupClaimName: string;
  updatedBy: string | null;
  updatedAt: string;
}

export interface EeOidcGroupMappingConfigUpdate {
  enabled?: boolean;
  providerId?: string;
  trustedIssuer?: string | null;
  expectedTenantId?: string | null;
  groupClaimName?: string;
}

export interface EeOidcGroupMappingRule {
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

export interface EeOidcGroupMappingCreateInput {
  providerId?: string;
  trustedIssuer?: string;
  expectedTenantId?: string | null;
  externalGroupId: string;
  externalGroupLabel?: string | null;
  localUserGroupId: string;
  enabled?: boolean;
}

export interface EeOidcGroupMappingUpdateInput {
  externalGroupLabel?: string | null;
  localUserGroupId?: string;
  enabled?: boolean;
}

export type EeOidcSyncStatus = 'success' | 'rejected';

export interface EeOidcGroupSyncDiagnostic {
  userId: string;
  username?: string;
  providerId: string;
  lastStatus: EeOidcSyncStatus;
  lastReasonCode: string | null;
  matchedMappingCount: number;
  grantedGroupCount: number;
  syncedAt: string;
}
