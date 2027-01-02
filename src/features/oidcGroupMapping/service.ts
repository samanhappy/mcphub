import type { IUserGroup } from '../../types/index.js';
import type {
  OidcSignInReconcileInput,
  OidcSignInReconcileResult,
} from '../../services/oidcSignInReconciler.js';
import {
  clearUserGroupMembershipsBySource,
  getUserGroupById,
  replaceUserGroupMembershipsForSource,
  syncUserGroupsProjectionForUsers,
  type UserGroupDeleteGuardDecision,
} from '../../services/userGroupService.js';
import { getUserGroupDao } from '../../dao/index.js';
import { logger } from '../../utils/logger.js';
import type { OidcGroupMappingRepositoryPort } from './repository.js';
import {
  DEFAULT_GROUP_CLAIM_NAME,
  DEFAULT_OIDC_PROVIDER_ID,
  EE_OIDC_GROUP_MAPPING_ENV_KILL_SWITCH,
  OIDC_GROUP_MAPPING_ENV_KILL_SWITCH,
  EE_OIDC_GROUP_MAPPING_STRATEGY_ID,
  formatOidcMembershipSource,
  type EeOidcGroupMappingConfig,
  type EeOidcGroupMappingConfigUpdate,
  type EeOidcGroupMappingCreateInput,
  type EeOidcGroupMappingRule,
  type EeOidcGroupMappingUpdateInput,
  type EeOidcGroupSyncDiagnostic,
} from './types.js';
import {
  defaultJwksResolver,
  verifyOidcGroupsToken,
  type JwksResolver,
} from './verifier.js';

const ENTRA_HOST_PATTERN = /(^|\.)login\.microsoftonline\.(com|us|cn)$/i;
const ENTRA_DISALLOWED_TENANT_SEGMENTS = new Set(['common', 'organizations', 'consumers']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_IDENTIFIER_PATTERN = /^[a-zA-Z0-9._:@/-]{1,120}$/;

export class EeOidcGroupMappingError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'EeOidcGroupMappingError';
  }
}

export interface EeOidcAuditContext {
  actorUserId?: string;
  recordAudit?: (event: {
    action: string;
    targetId: string;
    changedFields?: string[];
    detail?: Record<string, unknown>;
  }) => Promise<void>;
}

export const isEnvKillSwitchActive = (): boolean => {
  const raw =
    process.env[OIDC_GROUP_MAPPING_ENV_KILL_SWITCH] ??
    process.env[EE_OIDC_GROUP_MAPPING_ENV_KILL_SWITCH];
  return typeof raw === 'string' && ['1', 'true', 'yes'].includes(raw.trim().toLowerCase());
};

const validateIssuerAndTenant = (
  rawIssuer: string | null | undefined,
  rawTenantId: string | null | undefined,
): { trustedIssuer: string | null; expectedTenantId: string | null } => {
  const tenantId =
    typeof rawTenantId === 'string' && rawTenantId.trim() ? rawTenantId.trim() : null;
  if (tenantId && tenantId.length > 128) {
    throw new EeOidcGroupMappingError(
      400,
      'invalid-tenant-id',
      'expectedTenantId must be at most 128 characters',
    );
  }

  if (!rawIssuer || !rawIssuer.trim()) {
    return { trustedIssuer: null, expectedTenantId: tenantId };
  }

  const trimmed = rawIssuer.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EeOidcGroupMappingError(400, 'invalid-issuer', 'trustedIssuer must be a valid URL');
  }

  const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
    throw new EeOidcGroupMappingError(
      400,
      'invalid-issuer',
      'trustedIssuer must use https:// (http:// is allowed only for localhost)',
    );
  }

  if (ENTRA_HOST_PATTERN.test(parsed.hostname)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    const tenantSegment = segments[0]?.toLowerCase() ?? '';
    if (!tenantSegment || ENTRA_DISALLOWED_TENANT_SEGMENTS.has(tenantSegment)) {
      throw new EeOidcGroupMappingError(
        400,
        'entra-tenant-required',
        'Microsoft Entra ID issuer must be tenant-specific (common, organizations, and consumers are not allowed)',
      );
    }
    if (!UUID_PATTERN.test(tenantSegment)) {
      throw new EeOidcGroupMappingError(
        400,
        'entra-tenant-required',
        'Microsoft Entra ID issuer must contain a tenant GUID (e.g. https://login.microsoftonline.com/<tenant-id>/v2.0)',
      );
    }
    if (!tenantId) {
      return { trustedIssuer: trimmed, expectedTenantId: tenantSegment };
    }
    if (tenantId.toLowerCase() !== tenantSegment) {
      throw new EeOidcGroupMappingError(
        400,
        'entra-tenant-mismatch',
        'expectedTenantId must match the tenant GUID in trustedIssuer',
      );
    }
  }

  return { trustedIssuer: trimmed, expectedTenantId: tenantId };
};

export interface EeOidcGroupMappingServiceOptions {
  repository: OidcGroupMappingRepositoryPort;
  jwksResolver?: JwksResolver;
  recordReconcileAudit?: (event: {
    username: string;
    outcome: 'success' | 'failure';
    providerId: string;
    reasonCode: string;
    addedCount?: number;
    removedCount?: number;
  }) => Promise<void>;
}

export class EeOidcGroupMappingService {
  private readonly repository: OidcGroupMappingRepositoryPort;
  private readonly jwksResolver: JwksResolver;
  private readonly recordReconcileAudit?: EeOidcGroupMappingServiceOptions['recordReconcileAudit'];
  private readonly perUserQueue = new Map<string, Promise<unknown>>();
  private activeReconcileReaders = 0;
  private policyWriterActive = false;
  private readonly waitingPolicyWriters: Array<() => void> = [];
  private readonly waitingReconcileReaders: Array<() => void> = [];

  constructor(options: EeOidcGroupMappingServiceOptions) {
    this.repository = options.repository;
    this.jwksResolver = options.jwksResolver ?? defaultJwksResolver;
    this.recordReconcileAudit = options.recordReconcileAudit;
  }

  private releaseLockQueue(): void {
    if (this.policyWriterActive) {
      return;
    }
    if (this.activeReconcileReaders === 0 && this.waitingPolicyWriters.length > 0) {
      const nextWriter = this.waitingPolicyWriters.shift();
      this.policyWriterActive = true;
      nextWriter?.();
      return;
    }
    if (this.waitingPolicyWriters.length === 0 && this.waitingReconcileReaders.length > 0) {
      while (this.waitingReconcileReaders.length > 0) {
        const nextReader = this.waitingReconcileReaders.shift();
        this.activeReconcileReaders += 1;
        nextReader?.();
      }
    }
  }

  private async withReconcileReadLock<T>(work: () => Promise<T>): Promise<T> {
    if (this.policyWriterActive || this.waitingPolicyWriters.length > 0) {
      await new Promise<void>((resolve) => {
        this.waitingReconcileReaders.push(resolve);
      });
    } else {
      this.activeReconcileReaders += 1;
    }
    try {
      return await work();
    } finally {
      this.activeReconcileReaders -= 1;
      this.releaseLockQueue();
    }
  }

  private async withPolicyWriteLock<T>(work: () => Promise<T>): Promise<T> {
    if (this.policyWriterActive || this.activeReconcileReaders > 0) {
      await new Promise<void>((resolve) => {
        this.waitingPolicyWriters.push(resolve);
      });
    } else {
      this.policyWriterActive = true;
    }
    try {
      return await work();
    } finally {
      this.policyWriterActive = false;
      this.releaseLockQueue();
    }
  }

  private async runSerializedForUser<T>(username: string, work: () => Promise<T>): Promise<T> {
    const previous = this.perUserQueue.get(username) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(work);
    const tail = current.catch(() => undefined);
    this.perUserQueue.set(username, tail);
    try {
      return await current;
    } finally {
      if (this.perUserQueue.get(username) === tail) {
        this.perUserQueue.delete(username);
      }
    }
  }

  async getConfig(): Promise<EeOidcGroupMappingConfig> {
    const stored = await this.repository.getConfig();
    return {
      ...stored,
      envKillSwitchActive: isEnvKillSwitchActive(),
    };
  }

  async updateConfig(
    input: EeOidcGroupMappingConfigUpdate,
    ctx?: EeOidcAuditContext,
  ): Promise<EeOidcGroupMappingConfig> {
    return this.withPolicyWriteLock(async () => {
      const current = await this.repository.getConfig();
      const nextEnabled = input.enabled !== undefined ? Boolean(input.enabled) : current.enabled;
      const nextProviderId =
        input.providerId !== undefined ? input.providerId.trim() : current.providerId;
      if (!SAFE_IDENTIFIER_PATTERN.test(nextProviderId)) {
        throw new EeOidcGroupMappingError(
          400,
          'invalid-provider-id',
          'providerId must be 1-120 safe identifier characters',
        );
      }

      const nextClaimName =
        input.groupClaimName !== undefined ? input.groupClaimName.trim() : current.groupClaimName;
      if (!SAFE_IDENTIFIER_PATTERN.test(nextClaimName)) {
        throw new EeOidcGroupMappingError(
          400,
          'invalid-claim-name',
          'groupClaimName must be 1-120 safe identifier characters',
        );
      }

      const { trustedIssuer, expectedTenantId } = validateIssuerAndTenant(
        input.trustedIssuer !== undefined ? input.trustedIssuer : current.trustedIssuer,
        input.expectedTenantId !== undefined ? input.expectedTenantId : current.expectedTenantId,
      );

      if (nextEnabled && !trustedIssuer) {
        throw new EeOidcGroupMappingError(
          400,
          'issuer-required',
          'trustedIssuer must be configured before enabling OIDC Group Mapping',
        );
      }

      const normalizedNextProviderId = nextProviderId || DEFAULT_OIDC_PROVIDER_ID;
      let retiredUsers = 0;
      if (normalizedNextProviderId !== current.providerId) {
        const previousSource = formatOidcMembershipSource(current.providerId);
        const affected = await clearUserGroupMembershipsBySource(previousSource);
        retiredUsers = affected.length;
      }

      const saved = await this.repository.updateConfig({
        enabled: nextEnabled,
        providerId: normalizedNextProviderId,
        trustedIssuer,
        expectedTenantId,
        groupClaimName: nextClaimName || DEFAULT_GROUP_CLAIM_NAME,
        updatedBy: ctx?.actorUserId ?? null,
      });

      await ctx?.recordAudit?.({
        action: 'ee.oidc_group_mapping.config.update',
        targetId: 'oidc_group_mapping',
        changedFields: Object.keys(input),
        detail: {
          enabled: saved.enabled,
          providerId: saved.providerId,
          ...(retiredUsers > 0 ? { count: retiredUsers } : {}),
        },
      });

      return {
        ...saved,
        envKillSwitchActive: isEnvKillSwitchActive(),
      };
    });
  }

  async listMappings(): Promise<EeOidcGroupMappingRule[]> {
    return this.repository.listMappings();
  }

  async createMapping(
    input: EeOidcGroupMappingCreateInput,
    ctx?: EeOidcAuditContext,
  ): Promise<EeOidcGroupMappingRule> {
    const config = await this.repository.getConfig();
    const providerId = (input.providerId ?? config.providerId).trim();
    if (!SAFE_IDENTIFIER_PATTERN.test(providerId)) {
      throw new EeOidcGroupMappingError(400, 'invalid-provider-id', 'Invalid providerId');
    }

    const { trustedIssuer, expectedTenantId } = validateIssuerAndTenant(
      input.trustedIssuer ?? config.trustedIssuer,
      input.expectedTenantId !== undefined ? input.expectedTenantId : config.expectedTenantId,
    );
    if (!trustedIssuer) {
      throw new EeOidcGroupMappingError(
        400,
        'issuer-required',
        'trustedIssuer is required (configure global OIDC Group Mapping settings first or provide trustedIssuer)',
      );
    }

    const externalGroupId =
      typeof input.externalGroupId === 'string' ? input.externalGroupId.trim() : '';
    if (!externalGroupId || externalGroupId.length > 255) {
      throw new EeOidcGroupMappingError(
        400,
        'invalid-external-group-id',
        'externalGroupId must be a non-empty string (at most 255 characters)',
      );
    }

    const externalGroupLabel =
      typeof input.externalGroupLabel === 'string' && input.externalGroupLabel.trim()
        ? input.externalGroupLabel.trim().slice(0, 255)
        : null;

    const localUserGroupId =
      typeof input.localUserGroupId === 'string' ? input.localUserGroupId.trim() : '';
    if (!localUserGroupId) {
      throw new EeOidcGroupMappingError(
        400,
        'invalid-local-group',
        'localUserGroupId is required',
      );
    }

    const targetGroup = await getUserGroupById(localUserGroupId);
    if (!targetGroup) {
      throw new EeOidcGroupMappingError(
        400,
        'local-group-not-found',
        'Target local User Group does not exist',
      );
    }

    let created: EeOidcGroupMappingRule;
    try {
      created = await this.repository.createMapping({
        providerId,
        trustedIssuer,
        expectedTenantId,
        externalGroupId,
        externalGroupLabel,
        localUserGroupId: targetGroup.id,
        enabled: input.enabled ?? true,
        createdBy: ctx?.actorUserId ?? null,
      });
    } catch (error) {
      if (error instanceof Error && /duplicate key|unique constraint/i.test(error.message)) {
        throw new EeOidcGroupMappingError(
          409,
          'mapping-exists',
          'A mapping for this external group ID and local User Group already exists',
        );
      }
      throw error;
    }

    await ctx?.recordAudit?.({
      action: 'ee.oidc_group_mapping.rule.create',
      targetId: created.id,
      changedFields: ['externalGroupId', 'localUserGroupId', 'enabled'],
      detail: { mappingId: created.id, providerId: created.providerId, groupName: targetGroup.name },
    });

    return created;
  }

  private async cleanupOrphanedGrantsForLocalGroup(
    providerId: string,
    localUserGroupId: string,
  ): Promise<void> {
    const remainingEnabled = await this.repository.countMappingsForLocalGroup(
      localUserGroupId,
      true,
      providerId,
    );
    if (remainingEnabled > 0) {
      return;
    }

    const source = formatOidcMembershipSource(providerId);
    const userGroupDao = getUserGroupDao();
    const memberships = await userGroupDao.listMemberships({
      groupId: localUserGroupId,
      source,
    });
    if (memberships.length === 0) {
      return;
    }

    const affectedUsernames = [...new Set(memberships.map((m) => m.username))];
    await userGroupDao.setMembershipsForGroupBySource(localUserGroupId, source, []);
    await syncUserGroupsProjectionForUsers(affectedUsernames);
  }

  async updateMapping(
    id: string,
    input: EeOidcGroupMappingUpdateInput,
    ctx?: EeOidcAuditContext,
  ): Promise<EeOidcGroupMappingRule> {
    return this.withPolicyWriteLock(async () => {
      const existing = await this.repository.findMappingById(id);
      if (!existing) {
        throw new EeOidcGroupMappingError(404, 'mapping-not-found', 'OIDC group mapping not found');
      }

      let nextLocalGroupId: string | undefined;
      if (input.localUserGroupId !== undefined) {
        const trimmed = input.localUserGroupId.trim();
        const targetGroup = await getUserGroupById(trimmed);
        if (!targetGroup) {
          throw new EeOidcGroupMappingError(
            400,
            'local-group-not-found',
            'Target local User Group does not exist',
          );
        }
        nextLocalGroupId = targetGroup.id;
      }

      const nextLabel =
        input.externalGroupLabel !== undefined
          ? input.externalGroupLabel && input.externalGroupLabel.trim()
            ? input.externalGroupLabel.trim().slice(0, 255)
            : null
          : undefined;

      let updated: EeOidcGroupMappingRule | null;
      try {
        updated = await this.repository.updateMapping(id, {
          ...(nextLabel !== undefined ? { externalGroupLabel: nextLabel } : {}),
          ...(nextLocalGroupId !== undefined ? { localUserGroupId: nextLocalGroupId } : {}),
          ...(input.enabled !== undefined ? { enabled: Boolean(input.enabled) } : {}),
        });
      } catch (error) {
        if (error instanceof Error && /duplicate key|unique constraint/i.test(error.message)) {
          throw new EeOidcGroupMappingError(
            409,
            'mapping-exists',
            'A mapping for this external group ID and local User Group already exists',
          );
        }
        throw error;
      }

      if (!updated) {
        throw new EeOidcGroupMappingError(404, 'mapping-not-found', 'OIDC group mapping not found');
      }

      if (
        (input.enabled === false && existing.enabled) ||
        (nextLocalGroupId && nextLocalGroupId !== existing.localUserGroupId)
      ) {
        await this.cleanupOrphanedGrantsForLocalGroup(
          existing.providerId,
          existing.localUserGroupId,
        );
      }

      await ctx?.recordAudit?.({
        action: 'ee.oidc_group_mapping.rule.update',
        targetId: updated.id,
        changedFields: Object.keys(input),
        detail: { mappingId: updated.id, providerId: updated.providerId, enabled: updated.enabled },
      });

      return updated;
    });
  }

  async deleteMapping(id: string, ctx?: EeOidcAuditContext): Promise<void> {
    await this.withPolicyWriteLock(async () => {
      const existing = await this.repository.findMappingById(id);
      if (!existing) {
        throw new EeOidcGroupMappingError(404, 'mapping-not-found', 'OIDC group mapping not found');
      }

      const deleted = await this.repository.deleteMapping(id);
      if (!deleted) {
        throw new EeOidcGroupMappingError(404, 'mapping-not-found', 'OIDC group mapping not found');
      }

      await this.cleanupOrphanedGrantsForLocalGroup(existing.providerId, existing.localUserGroupId);

      await ctx?.recordAudit?.({
        action: 'ee.oidc_group_mapping.rule.delete',
        targetId: id,
        detail: { mappingId: id, providerId: existing.providerId },
      });
    });
  }

  async clearManagedMemberships(ctx?: EeOidcAuditContext): Promise<{ clearedUsers: number }> {
    return this.withPolicyWriteLock(async () => {
      const config = await this.repository.getConfig();
      const source = formatOidcMembershipSource(config.providerId);
      const affected = await clearUserGroupMembershipsBySource(source);

      await ctx?.recordAudit?.({
        action: 'ee.oidc_group_mapping.grants.clear',
        targetId: config.providerId,
        detail: { providerId: config.providerId, count: affected.length },
      });

      return { clearedUsers: affected.length };
    });
  }

  async listDiagnostics(limit?: number): Promise<EeOidcGroupSyncDiagnostic[]> {
    return this.repository.listDiagnostics(limit);
  }

  async checkUserGroupDeleteGuard(group: IUserGroup): Promise<UserGroupDeleteGuardDecision> {
    const count = await this.repository.countMappingsForLocalGroup(group.id, false);
    if (count > 0) {
      return {
        allow: false,
        reason: `User group "${group.name}" is referenced by ${count} OIDC group mapping(s). Remove those mappings first.`,
      };
    }
    return { allow: true };
  }

  async reconcileSignIn(input: OidcSignInReconcileInput): Promise<OidcSignInReconcileResult> {
    if (isEnvKillSwitchActive()) {
      return { allow: true };
    }

    const config = await this.repository.getConfig();
    if (!config.enabled) {
      return { allow: true };
    }

    if (input.providerId !== config.providerId) {
      return { allow: true };
    }

    const recordDiagnosticSafe = async (diag: {
      lastStatus: 'success' | 'rejected';
      lastReasonCode: string;
      matchedMappingCount: number;
      grantedGroupCount: number;
    }): Promise<void> => {
      if (!input.user.id) return;
      try {
        await this.repository.upsertDiagnostic({
          userId: input.user.id,
          providerId: config.providerId,
          ...diag,
        });
      } catch {
        logger.warn('[ee-oidc-group-mapping] Failed to persist sync diagnostic', {
          providerId: config.providerId,
          reasonCode: diag.lastReasonCode,
        });
      }
    };

    if (!config.trustedIssuer) {
      await recordDiagnosticSafe({
        lastStatus: 'rejected',
        lastReasonCode: 'config_issuer_missing',
        matchedMappingCount: 0,
        grantedGroupCount: 0,
      });
      await this.recordReconcileAudit?.({
        username: input.user.username,
        outcome: 'failure',
        providerId: config.providerId,
        reasonCode: 'config_issuer_missing',
      });
      return { allow: false, reasonCode: 'config_issuer_missing' };
    }

    const verified = await verifyOidcGroupsToken(
      {
        idToken: input.idToken,
        discoveryUrl: input.discoveryUrl,
        trustedIssuer: config.trustedIssuer,
        expectedTenantId: config.expectedTenantId,
        clientId: input.clientId,
        expectedSubject: input.betterAuthAccountId,
        groupClaimName: config.groupClaimName,
      },
      this.jwksResolver,
    );

    if (!verified.ok) {
      await recordDiagnosticSafe({
        lastStatus: 'rejected',
        lastReasonCode: verified.reasonCode,
        matchedMappingCount: 0,
        grantedGroupCount: 0,
      });
      await this.recordReconcileAudit?.({
        username: input.user.username,
        outcome: 'failure',
        providerId: config.providerId,
        reasonCode: verified.reasonCode,
      });
      return { allow: false, reasonCode: verified.reasonCode };
    }

    return this.runSerializedForUser(input.user.username, () =>
      this.withReconcileReadLock(async () => {
        const latestConfig = await this.repository.getConfig();
        if (
          !latestConfig.enabled ||
          !latestConfig.trustedIssuer ||
          latestConfig.providerId !== config.providerId ||
          latestConfig.trustedIssuer !== config.trustedIssuer ||
          (latestConfig.expectedTenantId ?? '') !== (config.expectedTenantId ?? '')
        ) {
          return { allow: true };
        }

        const activeMappings = await this.repository.findActiveMappingsForScope({
          providerId: latestConfig.providerId,
          trustedIssuer: latestConfig.trustedIssuer,
          expectedTenantId: latestConfig.expectedTenantId,
        });

        const externalGroupSet = new Set(verified.externalGroupIds);
        const matchedMappings = activeMappings.filter((m) => externalGroupSet.has(m.externalGroupId));
        const desiredLocalGroupIds = [...new Set(matchedMappings.map((m) => m.localUserGroupId))];

        const source = formatOidcMembershipSource(latestConfig.providerId);
        const result = await replaceUserGroupMembershipsForSource(
          input.user.username,
          source,
          desiredLocalGroupIds,
          EE_OIDC_GROUP_MAPPING_STRATEGY_ID,
        );

        const reasonCode =
          verified.externalGroupIds.length === 0 ? 'ok_empty_groups' : 'ok';

        await recordDiagnosticSafe({
          lastStatus: 'success',
          lastReasonCode: reasonCode,
          matchedMappingCount: matchedMappings.length,
          grantedGroupCount: desiredLocalGroupIds.length,
        });
        await this.recordReconcileAudit?.({
          username: input.user.username,
          outcome: 'success',
          providerId: latestConfig.providerId,
          reasonCode,
          addedCount: result.addedGroupIds.length,
          removedCount: result.removedGroupIds.length,
        });

        return { allow: true, reasonCode };
      }),
    );
  }
}
