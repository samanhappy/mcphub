export type FederationProtocol = 'keycloak_rfc8693' | 'casdoor_rfc8693' | 'entra_obo';
export type ClientAuthMethod = 'client_secret_post' | 'client_secret_basic';

export interface SecretRefStatus {
  valid: boolean;
  resolved: boolean;
  envVarName?: string;
}

export interface FederationProviderRecord {
  id: string;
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
  createdAt: string;
  updatedAt: string;
  secretStatus: SecretRefStatus;
}

export interface FederationTargetRecord {
  serverId: string;
  providerId: string;
  enabled: boolean;
  expectedUrl: string;
  targetAudience: string;
  targetScopes: string[];
  requireExactDownstreamScopes: boolean;
  createdAt: string;
  updatedAt: string;
  serverName: string | null;
  liveUrl: string | null;
  urlDrift: boolean;
}

export interface FederationStatus {
  enabled: boolean;
  storageMode: 'postgres' | 'json' | null;
  activeStrategies: string[];
  providerCount: number;
  targetCount: number;
  forwardAuth: {
    enabled: boolean;
    issuer: string | null;
    audience: string[];
  };
}

export interface DiagnosticCheckItem {
  check: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
}

export interface DiagnosticReport {
  providerId: string;
  ok: boolean;
  checks: DiagnosticCheckItem[];
}

export interface FederationApiResponse<T> {
  success: boolean;
  status: number;
  data?: T;
  code?: string;
  message?: string;
}
