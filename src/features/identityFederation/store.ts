import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SqlQueryExecutor } from './schema.js';
import {
  EE_FEDERATION_TABLES,
  FederationValidationError,
  type ClientAuthMethod,
  type FederationPolicySnapshot,
  type FederationProtocol,
  type FederationProviderInput,
  type FederationProviderPolicy,
  type FederationTargetInput,
  type FederationTargetPolicy,
} from './types.js';
import {
  validateProviderInput,
  validateTargetInput,
  type ValidationOptions,
} from './validation.js';

export interface EeFederationStore {
  loadSnapshot(): Promise<FederationPolicySnapshot>;
  listProviders(): Promise<FederationProviderPolicy[]>;
  getProvider(id: string): Promise<FederationProviderPolicy | undefined>;
  upsertProvider(input: FederationProviderInput): Promise<FederationProviderPolicy>;
  deleteProvider(id: string): Promise<boolean>;
  listTargets(): Promise<FederationTargetPolicy[]>;
  getTargetByServerId(serverId: string): Promise<FederationTargetPolicy | undefined>;
  upsertTarget(input: FederationTargetInput): Promise<FederationTargetPolicy>;
  deleteTarget(serverId: string): Promise<boolean>;
}

const cloneProvider = (p: FederationProviderPolicy): FederationProviderPolicy => ({
  ...p,
  allowedCallers: [...p.allowedCallers],
  inboundScopes: [...p.inboundScopes],
  allowedAlgorithms: [...p.allowedAlgorithms],
});

const cloneTarget = (t: FederationTargetPolicy): FederationTargetPolicy => ({
  ...t,
  targetScopes: [...t.targetScopes],
});

export class JsonEeFederationStore implements EeFederationStore {
  private readonly filePath: string;
  private readonly validationOptions: ValidationOptions;

  constructor(filePath: string, validationOptions: ValidationOptions = {}) {
    this.filePath = filePath;
    this.validationOptions = validationOptions;
  }

  private readFileSnapshot(): FederationPolicySnapshot {
    if (!existsSync(this.filePath)) {
      return { providers: [], targets: [] };
    }
    const raw = readFileSync(this.filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<FederationPolicySnapshot>;
    return {
      providers: Array.isArray(parsed.providers) ? parsed.providers.map(cloneProvider) : [],
      targets: Array.isArray(parsed.targets) ? parsed.targets.map(cloneTarget) : [],
    };
  }

  private writeFileSnapshot(snapshot: FederationPolicySnapshot): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(tempPath, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    renameSync(tempPath, this.filePath);
  }

  async loadSnapshot(): Promise<FederationPolicySnapshot> {
    return this.readFileSnapshot();
  }

  async listProviders(): Promise<FederationProviderPolicy[]> {
    return this.readFileSnapshot().providers;
  }

  async getProvider(id: string): Promise<FederationProviderPolicy | undefined> {
    return this.readFileSnapshot().providers.find((item) => item.id === id);
  }

  async upsertProvider(input: FederationProviderInput): Promise<FederationProviderPolicy> {
    const validated = validateProviderInput(input, this.validationOptions);
    const snapshot = this.readFileSnapshot();
    const now = new Date().toISOString();
    const existingIndex = validated.id
      ? snapshot.providers.findIndex((item) => item.id === validated.id)
      : -1;
    const duplicateName = snapshot.providers.find(
      (item, idx) => item.name === validated.name && idx !== existingIndex,
    );
    if (duplicateName) {
      throw new FederationValidationError(`Provider name "${validated.name}" already exists`);
    }
    const existing = existingIndex >= 0 ? snapshot.providers[existingIndex] : undefined;
    const record: FederationProviderPolicy = {
      id: existing?.id ?? validated.id ?? randomUUID(),
      name: validated.name,
      protocol: validated.protocol,
      enabled: validated.enabled,
      issuer: validated.issuer,
      jwksUri: validated.jwksUri,
      tokenEndpoint: validated.tokenEndpoint,
      ...(validated.tenantId ? { tenantId: validated.tenantId } : {}),
      clientId: validated.clientId,
      clientAuthMethod: validated.clientAuthMethod,
      clientSecretRef: validated.clientSecretRef,
      hubAudience: validated.hubAudience,
      allowedCallers: [...validated.allowedCallers],
      inboundScopes: [...validated.inboundScopes],
      allowedAlgorithms: [...validated.allowedAlgorithms],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (existingIndex >= 0) {
      snapshot.providers[existingIndex] = record;
    } else {
      snapshot.providers.push(record);
    }
    this.writeFileSnapshot(snapshot);
    return cloneProvider(record);
  }

  async deleteProvider(id: string): Promise<boolean> {
    const snapshot = this.readFileSnapshot();
    if (snapshot.targets.some((t) => t.providerId === id)) {
      throw new FederationValidationError(
        'Cannot delete provider while enrolled server targets still reference it',
      );
    }
    const before = snapshot.providers.length;
    snapshot.providers = snapshot.providers.filter((item) => item.id !== id);
    if (snapshot.providers.length === before) {
      return false;
    }
    this.writeFileSnapshot(snapshot);
    return true;
  }

  async listTargets(): Promise<FederationTargetPolicy[]> {
    return this.readFileSnapshot().targets;
  }

  async getTargetByServerId(serverId: string): Promise<FederationTargetPolicy | undefined> {
    return this.readFileSnapshot().targets.find((item) => item.serverId === serverId);
  }

  async upsertTarget(input: FederationTargetInput): Promise<FederationTargetPolicy> {
    const snapshot = this.readFileSnapshot();
    const provider = snapshot.providers.find((item) => item.id === input.providerId);
    if (!provider) {
      throw new FederationValidationError(`Unknown federation provider "${input.providerId}"`);
    }
    const validated = validateTargetInput(input, provider, this.validationOptions);
    const now = new Date().toISOString();
    const existingIndex = snapshot.targets.findIndex((item) => item.serverId === validated.serverId);
    const existing = existingIndex >= 0 ? snapshot.targets[existingIndex] : undefined;
    const record: FederationTargetPolicy = {
      ...validated,
      targetScopes: [...validated.targetScopes],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (existingIndex >= 0) {
      snapshot.targets[existingIndex] = record;
    } else {
      snapshot.targets.push(record);
    }
    this.writeFileSnapshot(snapshot);
    return cloneTarget(record);
  }

  async deleteTarget(serverId: string): Promise<boolean> {
    const snapshot = this.readFileSnapshot();
    const before = snapshot.targets.length;
    snapshot.targets = snapshot.targets.filter((item) => item.serverId !== serverId);
    if (snapshot.targets.length === before) {
      return false;
    }
    this.writeFileSnapshot(snapshot);
    return true;
  }
}

interface ProviderRow {
  id: string;
  name: string;
  protocol: FederationProtocol;
  enabled: boolean;
  issuer: string;
  jwks_uri: string;
  token_endpoint: string;
  tenant_id: string | null;
  client_id: string;
  client_auth_method: ClientAuthMethod;
  client_secret_ref: string;
  hub_audience: string;
  allowed_callers: string[] | string;
  inbound_scopes: string[] | string;
  allowed_algorithms: string[] | string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface TargetRow {
  server_id: string;
  provider_id: string;
  enabled: boolean;
  expected_url: string;
  target_audience: string;
  target_scopes: string[] | string;
  require_exact_downstream_scopes: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

const parseJsonArray = (value: string[] | string): string[] =>
  Array.isArray(value) ? [...value] : (JSON.parse(value) as string[]);

const toIsoString = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : String(value);

const mapProviderRow = (row: ProviderRow): FederationProviderPolicy => ({
  id: row.id,
  name: row.name,
  protocol: row.protocol,
  enabled: Boolean(row.enabled),
  issuer: row.issuer,
  jwksUri: row.jwks_uri,
  tokenEndpoint: row.token_endpoint,
  ...(row.tenant_id ? { tenantId: row.tenant_id } : {}),
  clientId: row.client_id,
  clientAuthMethod: row.client_auth_method,
  clientSecretRef: row.client_secret_ref,
  hubAudience: row.hub_audience,
  allowedCallers: parseJsonArray(row.allowed_callers),
  inboundScopes: parseJsonArray(row.inbound_scopes),
  allowedAlgorithms: parseJsonArray(row.allowed_algorithms),
  createdAt: toIsoString(row.created_at),
  updatedAt: toIsoString(row.updated_at),
});

const mapTargetRow = (row: TargetRow): FederationTargetPolicy => ({
  serverId: row.server_id,
  providerId: row.provider_id,
  enabled: Boolean(row.enabled),
  expectedUrl: row.expected_url,
  targetAudience: row.target_audience,
  targetScopes: parseJsonArray(row.target_scopes),
  requireExactDownstreamScopes: Boolean(row.require_exact_downstream_scopes),
  createdAt: toIsoString(row.created_at),
  updatedAt: toIsoString(row.updated_at),
});

const getPgErrorCode = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const err = error as { code?: unknown; driverError?: { code?: unknown } };
  if (typeof err.code === 'string') return err.code;
  if (typeof err.driverError?.code === 'string') return err.driverError.code;
  return undefined;
};

export class PostgresEeFederationStore implements EeFederationStore {
  private readonly executor: SqlQueryExecutor;
  private readonly validationOptions: ValidationOptions;

  constructor(executor: SqlQueryExecutor, validationOptions: ValidationOptions = {}) {
    this.executor = executor;
    this.validationOptions = validationOptions;
  }

  async loadSnapshot(): Promise<FederationPolicySnapshot> {
    const [providers, targets] = await Promise.all([this.listProviders(), this.listTargets()]);
    return { providers, targets };
  }

  async listProviders(): Promise<FederationProviderPolicy[]> {
    const rows = await this.executor.query<ProviderRow[]>(
      `SELECT * FROM ${EE_FEDERATION_TABLES.providers} ORDER BY name ASC`,
    );
    return rows.map(mapProviderRow);
  }

  async getProvider(id: string): Promise<FederationProviderPolicy | undefined> {
    try {
      const rows = await this.executor.query<ProviderRow[]>(
        `SELECT * FROM ${EE_FEDERATION_TABLES.providers} WHERE id = $1`,
        [id],
      );
      return rows[0] ? mapProviderRow(rows[0]) : undefined;
    } catch (error) {
      if (getPgErrorCode(error) === '22P02') {
        return undefined;
      }
      throw error;
    }
  }

  async upsertProvider(input: FederationProviderInput): Promise<FederationProviderPolicy> {
    const validated = validateProviderInput(input, this.validationOptions);
    const id = validated.id ?? randomUUID();
    try {
      const rows = await this.executor.query<ProviderRow[]>(
        `INSERT INTO ${EE_FEDERATION_TABLES.providers} (
           id, name, protocol, enabled, issuer, jwks_uri, token_endpoint, tenant_id,
           client_id, client_auth_method, client_secret_ref, hub_audience,
           allowed_callers, inbound_scopes, allowed_algorithms
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, $15::jsonb)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           protocol = EXCLUDED.protocol,
           enabled = EXCLUDED.enabled,
           issuer = EXCLUDED.issuer,
           jwks_uri = EXCLUDED.jwks_uri,
           token_endpoint = EXCLUDED.token_endpoint,
           tenant_id = EXCLUDED.tenant_id,
           client_id = EXCLUDED.client_id,
           client_auth_method = EXCLUDED.client_auth_method,
           client_secret_ref = EXCLUDED.client_secret_ref,
           hub_audience = EXCLUDED.hub_audience,
           allowed_callers = EXCLUDED.allowed_callers,
           inbound_scopes = EXCLUDED.inbound_scopes,
           allowed_algorithms = EXCLUDED.allowed_algorithms,
           updated_at = now()
         RETURNING *`,
        [
          id,
          validated.name,
          validated.protocol,
          validated.enabled,
          validated.issuer,
          validated.jwksUri,
          validated.tokenEndpoint,
          validated.tenantId ?? null,
          validated.clientId,
          validated.clientAuthMethod,
          validated.clientSecretRef,
          validated.hubAudience,
          JSON.stringify(validated.allowedCallers),
          JSON.stringify(validated.inboundScopes),
          JSON.stringify(validated.allowedAlgorithms),
        ],
      );
      return mapProviderRow(rows[0]);
    } catch (error) {
      const code = getPgErrorCode(error);
      if (code === '23505') {
        throw new FederationValidationError(`Provider name "${validated.name}" already exists`, {
          cause: error,
        });
      }
      if (code === '22P02') {
        throw new FederationValidationError('Invalid federation provider id', { cause: error });
      }
      throw error;
    }
  }

  async deleteProvider(id: string): Promise<boolean> {
    try {
      const rows = await this.executor.query<Array<{ id: string }>>(
        `DELETE FROM ${EE_FEDERATION_TABLES.providers} WHERE id = $1 RETURNING id`,
        [id],
      );
      return rows.length > 0;
    } catch (error) {
      const code = getPgErrorCode(error);
      if (code === '23503') {
        throw new FederationValidationError(
          'Cannot delete provider while enrolled server targets still reference it',
          { cause: error },
        );
      }
      if (code === '22P02') {
        return false;
      }
      throw error;
    }
  }

  async listTargets(): Promise<FederationTargetPolicy[]> {
    const rows = await this.executor.query<TargetRow[]>(
      `SELECT * FROM ${EE_FEDERATION_TABLES.targets} ORDER BY server_id ASC`,
    );
    return rows.map(mapTargetRow);
  }

  async getTargetByServerId(serverId: string): Promise<FederationTargetPolicy | undefined> {
    const rows = await this.executor.query<TargetRow[]>(
      `SELECT * FROM ${EE_FEDERATION_TABLES.targets} WHERE server_id = $1`,
      [serverId],
    );
    return rows[0] ? mapTargetRow(rows[0]) : undefined;
  }

  async upsertTarget(input: FederationTargetInput): Promise<FederationTargetPolicy> {
    const provider = await this.getProvider(input.providerId);
    if (!provider) {
      throw new FederationValidationError(`Unknown federation provider "${input.providerId}"`);
    }
    const validated = validateTargetInput(input, provider, this.validationOptions);
    try {
      const rows = await this.executor.query<TargetRow[]>(
        `INSERT INTO ${EE_FEDERATION_TABLES.targets} (
           server_id, provider_id, enabled, expected_url, target_audience,
           target_scopes, require_exact_downstream_scopes
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
         ON CONFLICT (server_id) DO UPDATE SET
           provider_id = EXCLUDED.provider_id,
           enabled = EXCLUDED.enabled,
           expected_url = EXCLUDED.expected_url,
           target_audience = EXCLUDED.target_audience,
           target_scopes = EXCLUDED.target_scopes,
           require_exact_downstream_scopes = EXCLUDED.require_exact_downstream_scopes,
           updated_at = now()
         RETURNING *`,
        [
          validated.serverId,
          validated.providerId,
          validated.enabled,
          validated.expectedUrl,
          validated.targetAudience,
          JSON.stringify(validated.targetScopes),
          validated.requireExactDownstreamScopes,
        ],
      );
      return mapTargetRow(rows[0]);
    } catch (error) {
      const code = getPgErrorCode(error);
      if (code === '23503' || code === '22P02') {
        throw new FederationValidationError(
          `Unknown federation provider "${validated.providerId}"`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  async deleteTarget(serverId: string): Promise<boolean> {
    const rows = await this.executor.query<Array<{ server_id: string }>>(
      `DELETE FROM ${EE_FEDERATION_TABLES.targets} WHERE server_id = $1 RETURNING server_id`,
      [serverId],
    );
    return rows.length > 0;
  }
}
