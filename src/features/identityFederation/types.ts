export type FederationProtocol = 'keycloak_rfc8693' | 'casdoor_rfc8693' | 'entra_obo';

export type ClientAuthMethod = 'client_secret_post' | 'client_secret_basic';

export const FEDERATION_PROTOCOLS: readonly FederationProtocol[] = [
  'keycloak_rfc8693',
  'casdoor_rfc8693',
  'entra_obo',
] as const;

export const CLIENT_AUTH_METHODS: readonly ClientAuthMethod[] = [
  'client_secret_post',
  'client_secret_basic',
] as const;

export const ASYMMETRIC_JWT_ALGORITHMS = new Set([
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
]);

export const DEFAULT_JWT_ALGORITHMS: readonly string[] = ['RS256', 'ES256'] as const;

export const EE_FEDERATION_SCHEMA_VERSION = 1;

export const EE_FEDERATION_TABLES = {
  providers: 'ee_federation_providers',
  targets: 'ee_federation_targets',
} as const;

export const EE_FEDERATION_TABLE_LIST: readonly string[] = [
  EE_FEDERATION_TABLES.providers,
  EE_FEDERATION_TABLES.targets,
] as const;

/** Non-secret enterprise identity provider configuration for outbound token exchange. */
export interface FederationProviderPolicy {
  id: string;
  name: string;
  protocol: FederationProtocol;
  enabled: boolean;
  issuer: string;
  jwksUri: string;
  tokenEndpoint: string;
  /** Required for `entra_obo`; omitted for `keycloak_rfc8693`. */
  tenantId?: string;
  clientId: string;
  clientAuthMethod: ClientAuthMethod;
  /** Safe reference (`env:MCPHUB_EE_FED_*`). Raw secrets are never stored. */
  clientSecretRef: string;
  /** Exact expected `aud` claim on inbound tokens presented to MCPHub. */
  hubAudience: string;
  /** Allowed upstream calling application IDs (`azp` / `appid`). */
  allowedCallers: string[];
  /** Scopes required on inbound tokens before outbound exchange is considered. */
  inboundScopes: string[];
  /** Asymmetric JWS algorithms accepted when verifying downstream exchanged tokens. */
  allowedAlgorithms: string[];
  createdAt: string;
  updatedAt: string;
}

export type FederationProviderInput = Omit<FederationProviderPolicy, 'id' | 'createdAt' | 'updatedAt'> & {
  id?: string;
};

/** Per-MCP-server outbound token exchange binding keyed by stable ServerConfig.id. */
export interface FederationTargetPolicy {
  serverId: string;
  providerId: string;
  enabled: boolean;
  /** Pinned Streamable HTTP endpoint URL; drift against live server config fails closed. */
  expectedUrl: string;
  /** Expected downstream `aud` claim on exchanged tokens. */
  targetAudience: string;
  /** Downstream scopes requested during exchange. */
  targetScopes: string[];
  /**
   * When true, downstream token scopes must match `targetScopes` exactly (RFC 8693 default).
   * When false, downstream token scopes must be a superset of `targetScopes` and remain
   * bounded by policy.
   */
  requireExactDownstreamScopes: boolean;
  createdAt: string;
  updatedAt: string;
}

export type FederationTargetInput = Omit<FederationTargetPolicy, 'createdAt' | 'updatedAt'>;

export interface FederationPolicySnapshot {
  providers: FederationProviderPolicy[];
  targets: FederationTargetPolicy[];
}

export interface FederationAuditContext {
  username: string;
  caller: string;
  serverId: string;
  providerId: string;
  protocol: FederationProtocol;
  correlationId: string;
}

export class FederationValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'FederationValidationError';
  }
}

export class FederationPolicyError extends Error {
  readonly reason: string;

  constructor(reason: string, message = 'Federated token exchange denied') {
    super(message);
    this.name = 'FederationPolicyError';
    this.reason = reason;
  }
}
