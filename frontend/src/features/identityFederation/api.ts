import { fetchWithInterceptors } from '../../utils/fetchInterceptor';
import { getApiUrl } from '../../utils/runtime';
import type {
  ClientAuthMethod,
  DiagnosticReport,
  FederationApiResponse,
  FederationProtocol,
  FederationProviderRecord,
  FederationStatus,
  FederationTargetRecord,
} from './types';

const request = async <T>(
  endpoint: string,
  init: RequestInit = {},
): Promise<FederationApiResponse<T>> => {
  try {
    const response = await fetchWithInterceptors(getApiUrl(endpoint), init);
    let body: Record<string, unknown>;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch {
      return {
        success: false,
        status: response.status,
        message: `HTTP ${response.status}: ${response.statusText}`,
      };
    }
    return {
      ...(body as unknown as FederationApiResponse<T>),
      success: response.ok && body.success !== false,
      status: response.status,
    };
  } catch (error) {
    return {
      success: false,
      status: 0,
      message: error instanceof Error ? error.message : 'Network request failed',
    };
  }
};

const jsonInit = (method: string, payload?: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
});

export interface UpsertProviderPayload {
  name: string;
  protocol: FederationProtocol;
  enabled: boolean;
  issuer: string;
  jwksUri: string;
  tokenEndpoint: string;
  tenantId?: string;
  clientId: string;
  clientAuthMethod: ClientAuthMethod;
  clientSecretRef: string;
  hubAudience: string;
  allowedCallers: string[];
  inboundScopes: string[];
  allowedAlgorithms: string[];
}

export interface UpsertTargetPayload {
  providerId: string;
  enabled: boolean;
  expectedUrl: string;
  targetAudience: string;
  targetScopes: string[];
  requireExactDownstreamScopes: boolean;
}

const BASE = '/identity-federation';

export const getFederationStatus = () => request<FederationStatus>(`${BASE}/status`);

export const listFederationProviders = () =>
  request<FederationProviderRecord[]>(`${BASE}/providers`);

export const createFederationProvider = (payload: UpsertProviderPayload) =>
  request<FederationProviderRecord>(`${BASE}/providers`, jsonInit('POST', payload));

export const updateFederationProvider = (id: string, payload: UpsertProviderPayload) =>
  request<FederationProviderRecord>(
    `${BASE}/providers/${encodeURIComponent(id)}`,
    jsonInit('PUT', payload),
  );

export const deleteFederationProvider = (id: string) =>
  request<{ deleted: boolean }>(`${BASE}/providers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });

export const diagnoseFederationProvider = (id: string) =>
  request<DiagnosticReport>(
    `${BASE}/providers/${encodeURIComponent(id)}/diagnose`,
    jsonInit('POST', {}),
  );

export const listFederationTargets = () =>
  request<FederationTargetRecord[]>(`${BASE}/targets`);

export const upsertFederationTarget = (serverId: string, payload: UpsertTargetPayload) =>
  request<FederationTargetRecord>(
    `${BASE}/targets/${encodeURIComponent(serverId)}`,
    jsonInit('PUT', payload),
  );

export const deleteFederationTarget = (serverId: string) =>
  request<{ deleted: boolean }>(`${BASE}/targets/${encodeURIComponent(serverId)}`, {
    method: 'DELETE',
  });
