import crypto from 'node:crypto';
import type { SqlQueryExecutor } from './schema.js';
import {
  DEFAULT_GROUP_CLAIM_NAME,
  DEFAULT_OIDC_PROVIDER_ID,
  EE_OIDC_GROUP_MAPPING_TABLES,
  type EeOidcGroupMappingConfig,
  type EeOidcGroupMappingRule,
  type EeOidcGroupSyncDiagnostic,
  type EeOidcSyncStatus,
} from './types.js';

interface RawConfigRow {
  enabled: boolean;
  provider_id: string;
  trusted_issuer: string | null;
  expected_tenant_id: string | null;
  group_claim_name: string;
  updated_by: string | null;
  updated_at: Date | string;
}

interface RawMappingRow {
  id: string;
  provider_id: string;
  trusted_issuer: string;
  expected_tenant_id: string | null;
  external_group_id: string;
  external_group_label: string | null;
  local_user_group_id: string;
  local_user_group_name?: string | null;
  enabled: boolean;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawDiagnosticRow {
  user_id: string;
  username?: string | null;
  provider_id: string;
  last_status: EeOidcSyncStatus;
  last_reason_code: string | null;
  matched_mapping_count: number;
  granted_group_count: number;
  synced_at: Date | string;
}

const toIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : String(value);

export interface OidcGroupMappingRepositoryPort {
  getConfig(): Promise<Omit<EeOidcGroupMappingConfig, 'envKillSwitchActive'>>;
  updateConfig(input: {
    enabled: boolean;
    providerId: string;
    trustedIssuer: string | null;
    expectedTenantId: string | null;
    groupClaimName: string;
    updatedBy: string | null;
  }): Promise<Omit<EeOidcGroupMappingConfig, 'envKillSwitchActive'>>;
  listMappings(): Promise<EeOidcGroupMappingRule[]>;
  findMappingById(id: string): Promise<EeOidcGroupMappingRule | null>;
  findActiveMappingsForScope(scope: {
    providerId: string;
    trustedIssuer: string;
    expectedTenantId: string | null;
  }): Promise<EeOidcGroupMappingRule[]>;
  countMappingsForLocalGroup(
    localUserGroupId: string,
    onlyEnabled?: boolean,
    providerId?: string,
  ): Promise<number>;
  createMapping(input: {
    providerId: string;
    trustedIssuer: string;
    expectedTenantId: string | null;
    externalGroupId: string;
    externalGroupLabel: string | null;
    localUserGroupId: string;
    enabled: boolean;
    createdBy: string | null;
  }): Promise<EeOidcGroupMappingRule>;
  updateMapping(
    id: string,
    input: {
      externalGroupLabel?: string | null;
      localUserGroupId?: string;
      enabled?: boolean;
    },
  ): Promise<EeOidcGroupMappingRule | null>;
  deleteMapping(id: string): Promise<boolean>;
  upsertDiagnostic(input: {
    userId: string;
    providerId: string;
    lastStatus: EeOidcSyncStatus;
    lastReasonCode: string | null;
    matchedMappingCount: number;
    grantedGroupCount: number;
  }): Promise<void>;
  listDiagnostics(limit?: number): Promise<EeOidcGroupSyncDiagnostic[]>;
}

export class EeOidcGroupMappingRepository implements OidcGroupMappingRepositoryPort {
  constructor(private readonly getExecutor: () => SqlQueryExecutor) {}

  private mapConfig(row: RawConfigRow): Omit<EeOidcGroupMappingConfig, 'envKillSwitchActive'> {
    return {
      enabled: Boolean(row.enabled),
      providerId: row.provider_id || DEFAULT_OIDC_PROVIDER_ID,
      trustedIssuer: row.trusted_issuer ?? null,
      expectedTenantId: row.expected_tenant_id ?? null,
      groupClaimName: row.group_claim_name || DEFAULT_GROUP_CLAIM_NAME,
      updatedBy: row.updated_by ?? null,
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapRule(row: RawMappingRow): EeOidcGroupMappingRule {
    return {
      id: row.id,
      providerId: row.provider_id,
      trustedIssuer: row.trusted_issuer,
      expectedTenantId: row.expected_tenant_id ?? null,
      externalGroupId: row.external_group_id,
      externalGroupLabel: row.external_group_label ?? null,
      localUserGroupId: row.local_user_group_id,
      ...(row.local_user_group_name ? { localUserGroupName: row.local_user_group_name } : {}),
      enabled: Boolean(row.enabled),
      createdBy: row.created_by ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  async getConfig(): Promise<Omit<EeOidcGroupMappingConfig, 'envKillSwitchActive'>> {
    const rows = (await this.getExecutor().query(
      `SELECT enabled, provider_id, trusted_issuer, expected_tenant_id, group_claim_name, updated_by, updated_at
       FROM ${EE_OIDC_GROUP_MAPPING_TABLES.config}
       WHERE id = 1`,
    )) as RawConfigRow[];
    if (!rows[0]) {
      return {
        enabled: false,
        providerId: DEFAULT_OIDC_PROVIDER_ID,
        trustedIssuer: null,
        expectedTenantId: null,
        groupClaimName: DEFAULT_GROUP_CLAIM_NAME,
        updatedBy: null,
        updatedAt: new Date(0).toISOString(),
      };
    }
    return this.mapConfig(rows[0]);
  }

  async updateConfig(input: {
    enabled: boolean;
    providerId: string;
    trustedIssuer: string | null;
    expectedTenantId: string | null;
    groupClaimName: string;
    updatedBy: string | null;
  }): Promise<Omit<EeOidcGroupMappingConfig, 'envKillSwitchActive'>> {
    const rows = (await this.getExecutor().query(
      `INSERT INTO ${EE_OIDC_GROUP_MAPPING_TABLES.config}
        (id, enabled, provider_id, trusted_issuer, expected_tenant_id, group_claim_name, updated_by, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         provider_id = EXCLUDED.provider_id,
         trusted_issuer = EXCLUDED.trusted_issuer,
         expected_tenant_id = EXCLUDED.expected_tenant_id,
         group_claim_name = EXCLUDED.group_claim_name,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING enabled, provider_id, trusted_issuer, expected_tenant_id, group_claim_name, updated_by, updated_at`,
      [
        input.enabled,
        input.providerId,
        input.trustedIssuer,
        input.expectedTenantId,
        input.groupClaimName,
        input.updatedBy,
      ],
    )) as RawConfigRow[];
    return this.mapConfig(rows[0]);
  }

  async listMappings(): Promise<EeOidcGroupMappingRule[]> {
    const rows = (await this.getExecutor().query(
      `SELECT m.id, m.provider_id, m.trusted_issuer, m.expected_tenant_id,
              m.external_group_id, m.external_group_label, m.local_user_group_id,
              ug.name AS local_user_group_name, m.enabled, m.created_by, m.created_at, m.updated_at
       FROM ${EE_OIDC_GROUP_MAPPING_TABLES.mappings} m
       LEFT JOIN user_groups ug ON ug.id = m.local_user_group_id
       ORDER BY m.created_at ASC, m.external_group_id ASC`,
    )) as RawMappingRow[];
    return rows.map((row) => this.mapRule(row));
  }

  async findMappingById(id: string): Promise<EeOidcGroupMappingRule | null> {
    const rows = (await this.getExecutor().query(
      `SELECT m.id, m.provider_id, m.trusted_issuer, m.expected_tenant_id,
              m.external_group_id, m.external_group_label, m.local_user_group_id,
              ug.name AS local_user_group_name, m.enabled, m.created_by, m.created_at, m.updated_at
       FROM ${EE_OIDC_GROUP_MAPPING_TABLES.mappings} m
       LEFT JOIN user_groups ug ON ug.id = m.local_user_group_id
       WHERE m.id = $1`,
      [id],
    )) as RawMappingRow[];
    return rows[0] ? this.mapRule(rows[0]) : null;
  }

  async findActiveMappingsForScope(scope: {
    providerId: string;
    trustedIssuer: string;
    expectedTenantId: string | null;
  }): Promise<EeOidcGroupMappingRule[]> {
    const rows = (await this.getExecutor().query(
      `SELECT m.id, m.provider_id, m.trusted_issuer, m.expected_tenant_id,
              m.external_group_id, m.external_group_label, m.local_user_group_id,
              ug.name AS local_user_group_name, m.enabled, m.created_by, m.created_at, m.updated_at
       FROM ${EE_OIDC_GROUP_MAPPING_TABLES.mappings} m
       INNER JOIN user_groups ug ON ug.id = m.local_user_group_id
       WHERE m.enabled = true
         AND m.provider_id = $1
         AND m.trusted_issuer = $2
         AND COALESCE(m.expected_tenant_id, '') = COALESCE($3, '')`,
      [scope.providerId, scope.trustedIssuer, scope.expectedTenantId],
    )) as RawMappingRow[];
    return rows.map((row) => this.mapRule(row));
  }

  async countMappingsForLocalGroup(
    localUserGroupId: string,
    onlyEnabled = false,
    providerId?: string,
  ): Promise<number> {
    const conditions = ['local_user_group_id = $1'];
    const params: unknown[] = [localUserGroupId];
    if (onlyEnabled) {
      conditions.push('enabled = true');
    }
    if (providerId !== undefined) {
      params.push(providerId);
      conditions.push(`provider_id = $${params.length}`);
    }
    const rows = (await this.getExecutor().query(
      `SELECT COUNT(*)::int AS count
       FROM ${EE_OIDC_GROUP_MAPPING_TABLES.mappings}
       WHERE ${conditions.join(' AND ')}`,
      params,
    )) as Array<{ count: number }>;
    return Number(rows[0]?.count ?? 0);
  }

  async createMapping(input: {
    providerId: string;
    trustedIssuer: string;
    expectedTenantId: string | null;
    externalGroupId: string;
    externalGroupLabel: string | null;
    localUserGroupId: string;
    enabled: boolean;
    createdBy: string | null;
  }): Promise<EeOidcGroupMappingRule> {
    const id = crypto.randomUUID();
    await this.getExecutor().query(
      `INSERT INTO ${EE_OIDC_GROUP_MAPPING_TABLES.mappings}
        (id, provider_id, trusted_issuer, expected_tenant_id, external_group_id, external_group_label, local_user_group_id, enabled, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        input.providerId,
        input.trustedIssuer,
        input.expectedTenantId,
        input.externalGroupId,
        input.externalGroupLabel,
        input.localUserGroupId,
        input.enabled,
        input.createdBy,
      ],
    );
    const created = await this.findMappingById(id);
    if (!created) {
      throw new Error('Failed to load created OIDC group mapping');
    }
    return created;
  }

  async updateMapping(
    id: string,
    input: {
      externalGroupLabel?: string | null;
      localUserGroupId?: string;
      enabled?: boolean;
    },
  ): Promise<EeOidcGroupMappingRule | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (input.externalGroupLabel !== undefined) {
      sets.push(`external_group_label = $${idx++}`);
      params.push(input.externalGroupLabel);
    }
    if (input.localUserGroupId !== undefined) {
      sets.push(`local_user_group_id = $${idx++}`);
      params.push(input.localUserGroupId);
    }
    if (input.enabled !== undefined) {
      sets.push(`enabled = $${idx++}`);
      params.push(input.enabled);
    }
    if (sets.length === 0) {
      return this.findMappingById(id);
    }

    sets.push('updated_at = now()');
    params.push(id);
    await this.getExecutor().query(
      `UPDATE ${EE_OIDC_GROUP_MAPPING_TABLES.mappings}
       SET ${sets.join(', ')}
       WHERE id = $${idx}`,
      params,
    );
    return this.findMappingById(id);
  }

  async deleteMapping(id: string): Promise<boolean> {
    const rows = (await this.getExecutor().query(
      `DELETE FROM ${EE_OIDC_GROUP_MAPPING_TABLES.mappings}
       WHERE id = $1
       RETURNING id`,
      [id],
    )) as Array<{ id: string }>;
    return rows.length > 0;
  }

  async upsertDiagnostic(input: {
    userId: string;
    providerId: string;
    lastStatus: EeOidcSyncStatus;
    lastReasonCode: string | null;
    matchedMappingCount: number;
    grantedGroupCount: number;
  }): Promise<void> {
    await this.getExecutor().query(
      `INSERT INTO ${EE_OIDC_GROUP_MAPPING_TABLES.diagnostics}
        (user_id, provider_id, last_status, last_reason_code, matched_mapping_count, granted_group_count, synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (user_id) DO UPDATE SET
         provider_id = EXCLUDED.provider_id,
         last_status = EXCLUDED.last_status,
         last_reason_code = EXCLUDED.last_reason_code,
         matched_mapping_count = EXCLUDED.matched_mapping_count,
         granted_group_count = EXCLUDED.granted_group_count,
         synced_at = now()`,
      [
        input.userId,
        input.providerId,
        input.lastStatus,
        input.lastReasonCode,
        input.matchedMappingCount,
        input.grantedGroupCount,
      ],
    );
  }

  async listDiagnostics(limit = 100): Promise<EeOidcGroupSyncDiagnostic[]> {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = (await this.getExecutor().query(
      `SELECT d.user_id, u.username, d.provider_id, d.last_status, d.last_reason_code,
              d.matched_mapping_count, d.granted_group_count, d.synced_at
       FROM ${EE_OIDC_GROUP_MAPPING_TABLES.diagnostics} d
       LEFT JOIN users u ON u.id = d.user_id
       ORDER BY d.synced_at DESC
       LIMIT $1`,
      [safeLimit],
    )) as RawDiagnosticRow[];
    return rows.map((row) => ({
      userId: row.user_id,
      ...(row.username ? { username: row.username } : {}),
      providerId: row.provider_id,
      lastStatus: row.last_status,
      lastReasonCode: row.last_reason_code ?? null,
      matchedMappingCount: Number(row.matched_mapping_count ?? 0),
      grantedGroupCount: Number(row.granted_group_count ?? 0),
      syncedAt: toIso(row.synced_at),
    }));
  }
}
