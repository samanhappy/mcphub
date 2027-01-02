import { apiDelete, apiGet, apiPost, apiPut } from '@/utils/fetchInterceptor';
import type { ApiResponse } from '@/types';
import type {
  LocalUserGroupOption,
  OidcGroupMappingConfig,
  OidcGroupMappingRule,
  OidcGroupSyncDiagnostic,
} from './types';

export const fetchOidcGroupMappingConfig = () =>
  apiGet<ApiResponse<OidcGroupMappingConfig>>('/oidc-group-mapping/config');

export const saveOidcGroupMappingConfig = (payload: {
  enabled: boolean;
  providerId: string;
  trustedIssuer: string | null;
  expectedTenantId: string | null;
  groupClaimName: string;
}) => apiPut<ApiResponse<OidcGroupMappingConfig>>('/oidc-group-mapping/config', payload);

export const fetchOidcGroupMappings = () =>
  apiGet<ApiResponse<OidcGroupMappingRule[]>>('/oidc-group-mapping/mappings');

export const createOidcGroupMapping = (payload: {
  externalGroupId: string;
  externalGroupLabel?: string | null;
  localUserGroupId: string;
  enabled?: boolean;
}) => apiPost<ApiResponse<OidcGroupMappingRule>>('/oidc-group-mapping/mappings', payload);

export const updateOidcGroupMapping = (
  id: string,
  payload: {
    externalGroupLabel?: string | null;
    localUserGroupId?: string;
    enabled?: boolean;
  },
) =>
  apiPut<ApiResponse<OidcGroupMappingRule>>(
    `/oidc-group-mapping/mappings/${encodeURIComponent(id)}`,
    payload,
  );

export const deleteOidcGroupMapping = (id: string) =>
  apiDelete<ApiResponse>(`/oidc-group-mapping/mappings/${encodeURIComponent(id)}`);

export const clearOidcManagedGrants = () =>
  apiPost<ApiResponse<{ clearedUsers: number }>>('/oidc-group-mapping/grants/clear', {});

export const fetchOidcGroupDiagnostics = () =>
  apiGet<ApiResponse<OidcGroupSyncDiagnostic[]>>('/oidc-group-mapping/diagnostics');

export const fetchLocalUserGroups = () =>
  apiGet<ApiResponse<LocalUserGroupOption[]>>('/user-groups');
