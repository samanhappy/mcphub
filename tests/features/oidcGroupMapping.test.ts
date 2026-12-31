import crypto from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  DaoFactory,
  getDaoFactory,
  setDaoFactory,
  UserGroupDao,
} from '../../src/dao/index.js';
import { authorizationService } from '../../src/services/authorizationService.js';
import {
  createUserGroup,
  deleteUserGroup,
  reconcileManualUserGroupsByNames,
  registerUserGroupDeleteGuard,
  setUserGroupManualMembers,
  UserGroupConflictError,
} from '../../src/services/userGroupService.js';
import {
  IGroup,
  IUser,
  IUserGroup,
  IUserGroupMembership,
  ServerConfigWithName,
} from '../../src/types/index.js';
import {
  EeOidcGroupMappingError,
  EeOidcGroupMappingService,
} from '../../src/features/oidcGroupMapping/service.js';
import type { OidcGroupMappingRepositoryPort } from '../../src/features/oidcGroupMapping/repository.js';
import {
  EE_OIDC_GROUP_MAPPING_ENV_KILL_SWITCH,
  type EeOidcGroupMappingConfig,
  type EeOidcGroupMappingRule,
  type EeOidcGroupSyncDiagnostic,
} from '../../src/features/oidcGroupMapping/types.js';

const mockUpdateServerInfoVisibility = jest.fn();
const mockBroadcastToolListChanged = jest.fn();

jest.mock('../../src/services/mcpService.js', () => ({
  updateServerInfoVisibility: (...args: unknown[]) => mockUpdateServerInfoVisibility(...args),
  broadcastToolListChanged: (...args: unknown[]) => mockBroadcastToolListChanged(...args),
}));

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const ENTRA_ISSUER = `https://login.microsoftonline.com/${TENANT_ID}/v2.0`;
const CLIENT_ID = 'mcphub-entra-client-id';

const createMemoryUserAndGroupDaoFactory = (seedUsers: IUser[]) => {
  const users: IUser[] = seedUsers.map((u) => ({ ...u }));
  const servers: ServerConfigWithName[] = [];
  const groups: IGroup[] = [];
  const userGroups: IUserGroup[] = [];
  let memberships: IUserGroupMembership[] = [];

  const userGroupDao: UserGroupDao = {
    async findAll() {
      return [...userGroups].sort((a, b) => a.name.localeCompare(b.name));
    },
    async findById(id) {
      return userGroups.find((g) => g.id === id) ?? null;
    },
    async findByName(name) {
      return userGroups.find((g) => g.name === name) ?? null;
    },
    async create(data) {
      if (userGroups.some((g) => g.name === data.name)) {
        throw new Error(`User group "${data.name}" already exists`);
      }
      const created: IUserGroup = {
        id: data.id || crypto.randomUUID(),
        name: data.name,
        ...(data.description ? { description: data.description } : {}),
      };
      userGroups.push(created);
      return created;
    },
    async update(id, data) {
      const idx = userGroups.findIndex((g) => g.id === id);
      if (idx === -1) return null;
      userGroups[idx] = { ...userGroups[idx], ...data };
      return userGroups[idx];
    },
    async delete(id) {
      const idx = userGroups.findIndex((g) => g.id === id);
      if (idx === -1) return false;
      userGroups.splice(idx, 1);
      memberships = memberships.filter((m) => m.groupId !== id);
      return true;
    },
    async listMemberships(filter) {
      return memberships.filter((m) => {
        if (filter?.groupId && m.groupId !== filter.groupId) return false;
        if (filter?.username && m.username !== filter.username) return false;
        if (filter?.source && m.source !== filter.source) return false;
        return true;
      });
    },
    async setMembershipsForGroupBySource(groupId, source, usernames, grantedBy) {
      memberships = memberships.filter((m) => !(m.groupId === groupId && m.source === source));
      for (const username of new Set(usernames)) {
        memberships.push({ username, groupId, source, grantedBy });
      }
    },
    async setMembershipsForUserBySource(username, source, groupIds, grantedBy) {
      memberships = memberships.filter((m) => !(m.username === username && m.source === source));
      for (const groupId of new Set(groupIds)) {
        memberships.push({ username, groupId, source, grantedBy });
      }
    },
    async deleteMembershipsByUsername(username) {
      memberships = memberships.filter((m) => m.username !== username);
    },
    async deleteMembershipsBySource(source) {
      const affected = new Set<string>();
      memberships = memberships.filter((m) => {
        if (m.source === source) {
          affected.add(m.username);
          return false;
        }
        return true;
      });
      return [...affected];
    },
  };

  const userDao = {
    async findAll() {
      return users;
    },
    async findByUsername(username: string) {
      return users.find((u) => u.username === username) ?? null;
    },
    async update(username: string, data: Partial<IUser>) {
      const idx = users.findIndex((u) => u.username === username);
      if (idx === -1) return null;
      users[idx] = { ...users[idx], ...data };
      return users[idx];
    },
  };

  const factory = {
    getUserDao: () => userDao,
    getUserGroupDao: () => userGroupDao,
    getServerDao: () => ({ findAll: async () => servers, update: async () => null }),
    getGroupDao: () => ({ findAll: async () => groups, update: async () => null }),
  } as unknown as DaoFactory;

  return { factory, users };
};

const createMemoryMappingRepository = (): OidcGroupMappingRepositoryPort => {
  let config: Omit<EeOidcGroupMappingConfig, 'envKillSwitchActive'> = {
    enabled: false,
    providerId: 'oidc',
    trustedIssuer: null,
    expectedTenantId: null,
    groupClaimName: 'groups',
    updatedBy: null,
    updatedAt: new Date().toISOString(),
  };
  const rules: EeOidcGroupMappingRule[] = [];
  const diagnostics = new Map<string, EeOidcGroupSyncDiagnostic>();

  return {
    async getConfig() {
      return { ...config };
    },
    async updateConfig(input) {
      config = { ...input, updatedAt: new Date().toISOString() };
      return { ...config };
    },
    async listMappings() {
      return [...rules];
    },
    async findMappingById(id) {
      return rules.find((r) => r.id === id) ?? null;
    },
    async findActiveMappingsForScope(scope) {
      return rules.filter(
        (r) =>
          r.enabled &&
          r.providerId === scope.providerId &&
          r.trustedIssuer === scope.trustedIssuer &&
          (r.expectedTenantId ?? '') === (scope.expectedTenantId ?? ''),
      );
    },
    async countMappingsForLocalGroup(localUserGroupId, onlyEnabled = false, providerId) {
      return rules.filter(
        (r) =>
          r.localUserGroupId === localUserGroupId &&
          (!onlyEnabled || r.enabled) &&
          (providerId === undefined || r.providerId === providerId),
      ).length;
    },
    async createMapping(input) {
      const duplicate = rules.some(
        (r) =>
          r.providerId === input.providerId &&
          r.trustedIssuer === input.trustedIssuer &&
          (r.expectedTenantId ?? '') === (input.expectedTenantId ?? '') &&
          r.externalGroupId === input.externalGroupId &&
          r.localUserGroupId === input.localUserGroupId,
      );
      if (duplicate) {
        throw new Error('duplicate key value violates unique constraint');
      }
      const now = new Date().toISOString();
      const created: EeOidcGroupMappingRule = {
        id: crypto.randomUUID(),
        ...input,
        createdAt: now,
        updatedAt: now,
      };
      rules.push(created);
      return created;
    },
    async updateMapping(id, input) {
      const idx = rules.findIndex((r) => r.id === id);
      if (idx === -1) return null;
      rules[idx] = { ...rules[idx], ...input, updatedAt: new Date().toISOString() };
      return rules[idx];
    },
    async deleteMapping(id) {
      const idx = rules.findIndex((r) => r.id === id);
      if (idx === -1) return false;
      rules.splice(idx, 1);
      return true;
    },
    async upsertDiagnostic(input) {
      diagnostics.set(input.userId, { ...input, syncedAt: new Date().toISOString() });
    },
    async listDiagnostics() {
      return [...diagnostics.values()];
    },
  };
};

describe('Enterprise OIDC Group Mapping (disposable Entra ID OIDC fixture)', () => {
  let originalFactory: DaoFactory;
  let privateKey: CryptoKey;
  let roguePrivateKey: CryptoKey;
  let jwks: ReturnType<typeof createLocalJWKSet>;

  const signEntraIdToken = async (
    claims: Record<string, unknown>,
    options?: {
      key?: CryptoKey;
      issuer?: string;
      audience?: string;
      subject?: string;
      expiresIn?: string | number;
    },
  ): Promise<string> => {
    const jwt = new SignJWT({
      tid: TENANT_ID,
      ...claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture-key-1' })
      .setIssuedAt()
      .setIssuer(options?.issuer ?? ENTRA_ISSUER)
      .setAudience(options?.audience ?? CLIENT_ID)
      .setSubject(options?.subject ?? 'sub-alice');

    if (typeof options?.expiresIn === 'number') {
      jwt.setExpirationTime(options.expiresIn);
    } else {
      jwt.setExpirationTime(options?.expiresIn ?? '10m');
    }
    return jwt.sign(options?.key ?? privateKey);
  };

  beforeAll(async () => {
    const primary = await generateKeyPair('RS256');
    privateKey = primary.privateKey;
    const publicJwk = await exportJWK(primary.publicKey);
    jwks = createLocalJWKSet({
      keys: [{ ...publicJwk, kid: 'fixture-key-1', alg: 'RS256', use: 'sig' }],
    });

    const rogue = await generateKeyPair('RS256');
    roguePrivateKey = rogue.privateKey;
  });

  beforeEach(() => {
    originalFactory = getDaoFactory();
    delete process.env[EE_OIDC_GROUP_MAPPING_ENV_KILL_SWITCH];
    mockUpdateServerInfoVisibility.mockReset();
    mockBroadcastToolListChanged.mockReset();
  });

  afterEach(() => {
    setDaoFactory(originalFactory);
    delete process.env[EE_OIDC_GROUP_MAPPING_ENV_KILL_SWITCH];
  });

  it('validates Entra tenant-specific issuer and rejects multi-tenant common/organizations endpoints', async () => {
    const service = new EeOidcGroupMappingService({
      repository: createMemoryMappingRepository(),
      jwksResolver: async () => jwks,
    });

    await expect(
      service.updateConfig({
        enabled: true,
        trustedIssuer: 'https://login.microsoftonline.com/common/v2.0',
      }),
    ).rejects.toThrow(EeOidcGroupMappingError);

    await expect(
      service.updateConfig({
        enabled: true,
        trustedIssuer: 'https://login.microsoftonline.com/organizations/v2.0',
      }),
    ).rejects.toThrow(EeOidcGroupMappingError);

    const saved = await service.updateConfig({
      enabled: true,
      trustedIssuer: ENTRA_ISSUER,
    });
    expect(saved.trustedIssuer).toBe(ENTRA_ISSUER);
    expect(saved.expectedTenantId).toBe(TENANT_ID);
  });

  it('grants distinct effective MCP permissions to two users in different Entra groups and enforces deterministic reconciliation', async () => {
    const store = createMemoryUserAndGroupDaoFactory([
      { id: 'u-alice', username: 'alice@corp.test', password: 'x', isAdmin: false },
      { id: 'u-bob', username: 'bob@corp.test', password: 'x', isAdmin: false },
    ]);
    setDaoFactory(store.factory);

    const engGroup = await createUserGroup({ name: 'engineering' });
    const finGroup = await createUserGroup({ name: 'finance' });
    const manualGroup = await createUserGroup({ name: 'manual-pilots' });
    await setUserGroupManualMembers(manualGroup.id, ['alice@corp.test'], 'admin');

    const auditEvents: Array<Record<string, unknown>> = [];
    const service = new EeOidcGroupMappingService({
      repository: createMemoryMappingRepository(),
      jwksResolver: async () => jwks,
      recordReconcileAudit: async (event) => {
        auditEvents.push(event);
      },
    });
    const unregisterGuard = registerUserGroupDeleteGuard('ee-oidc-test', (g) =>
      service.checkUserGroupDeleteGuard(g),
    );

    try {
      await service.updateConfig({
        enabled: true,
        trustedIssuer: ENTRA_ISSUER,
        expectedTenantId: TENANT_ID,
      });

      const extEng1 = 'aaaaaaaa-1111-4111-8111-111111111111';
      const extEng2 = 'aaaaaaaa-2222-4222-8222-222222222222';
      const extFin = 'bbbbbbbb-1111-4111-8111-111111111111';
      const extUnknown = 'cccccccc-9999-4999-8999-999999999999';

      const ruleEng1 = await service.createMapping({
        externalGroupId: extEng1,
        externalGroupLabel: 'Entra Engineering Primary',
        localUserGroupId: engGroup.id,
      });
      await service.createMapping({
        externalGroupId: extEng2,
        externalGroupLabel: 'Entra Engineering Overlap',
        localUserGroupId: engGroup.id,
      });
      await service.createMapping({
        externalGroupId: extFin,
        externalGroupLabel: 'Entra Finance',
        localUserGroupId: finGroup.id,
      });

      // Referenced local User Group cannot be deleted while mappings exist
      await expect(deleteUserGroup(engGroup.id)).rejects.toThrow(UserGroupConflictError);

      // Alice signs in with extEng1 + extEng2 + unknown group
      const aliceToken1 = await signEntraIdToken(
        { groups: [extEng1, extEng2, extUnknown] },
        { subject: 'sub-alice' },
      );
      const aliceRes1 = await service.reconcileSignIn({
        providerId: 'oidc',
        clientId: CLIENT_ID,
        betterAuthUserId: 'ba-alice',
        betterAuthAccountId: 'sub-alice',
        idToken: aliceToken1,
        user: store.users[0],
      });
      expect(aliceRes1).toEqual({ allow: true, reasonCode: 'ok' });

      // Bob signs in with extFin
      const bobToken = await signEntraIdToken({ groups: [extFin] }, { subject: 'sub-bob' });
      const bobRes = await service.reconcileSignIn({
        providerId: 'oidc',
        clientId: CLIENT_ID,
        betterAuthUserId: 'ba-bob',
        betterAuthAccountId: 'sub-bob',
        idToken: bobToken,
        user: store.users[1],
      });
      expect(bobRes).toEqual({ allow: true, reasonCode: 'ok' });

      // Effective MCP server permissions differ between Alice and Bob
      const engServer = {
        name: 'github-mcp',
        visibility: 'group' as const,
        sharedWithUserGroups: ['engineering'],
      };
      const finServer = {
        name: 'erp-mcp',
        visibility: 'group' as const,
        sharedWithUserGroups: ['finance'],
      };

      expect(authorizationService.can('server.invoke', engServer, store.users[0])).toBe(true);
      expect(authorizationService.can('server.invoke', finServer, store.users[0])).toBe(false);
      expect(authorizationService.can('server.invoke', engServer, store.users[1])).toBe(false);
      expect(authorizationService.can('server.invoke', finServer, store.users[1])).toBe(true);

      // Alice's manual grant coexists with IdP grant and is never promoted on legacy profile save
      expect(store.users[0].userGroups).toEqual(['engineering', 'manual-pilots']);
      await reconcileManualUserGroupsByNames(
        'alice@corp.test',
        ['engineering', 'manual-pilots'],
        'admin',
      );

      // Overlapping mapping: Alice leaves extEng1 but stays in extEng2 -> keeps engineering
      const aliceToken2 = await signEntraIdToken({ groups: [extEng2] }, { subject: 'sub-alice' });
      await service.reconcileSignIn({
        providerId: 'oidc',
        clientId: CLIENT_ID,
        betterAuthUserId: 'ba-alice',
        betterAuthAccountId: 'sub-alice',
        idToken: aliceToken2,
        user: store.users[0],
      });
      expect(store.users[0].userGroups).toEqual(['engineering', 'manual-pilots']);

      // Alice leaves all Entra groups (empty array) -> IdP engineering removed, manual-pilots kept
      const aliceToken3 = await signEntraIdToken({ groups: [] }, { subject: 'sub-alice' });
      const aliceRes3 = await service.reconcileSignIn({
        providerId: 'oidc',
        clientId: CLIENT_ID,
        betterAuthUserId: 'ba-alice',
        betterAuthAccountId: 'sub-alice',
        idToken: aliceToken3,
        user: store.users[0],
      });
      expect(aliceRes3).toEqual({ allow: true, reasonCode: 'ok_empty_groups' });
      expect(store.users[0].userGroups).toEqual(['manual-pilots']);
      expect(authorizationService.can('server.invoke', engServer, store.users[0])).toBe(false);

      // Mapping deletion cleans up orphaned IdP grant on Bob immediately
      const mappings = await service.listMappings();
      const finRule = mappings.find((m) => m.externalGroupId === extFin)!;
      await service.deleteMapping(finRule.id);
      expect(store.users[1].userGroups).toEqual([]);
      expect(authorizationService.can('server.invoke', finServer, store.users[1])).toBe(false);

      // Concurrent reconciliations for Alice remain deterministic
      const tAdd = await signEntraIdToken({ groups: [extEng1] }, { subject: 'sub-alice' });
      const [c1, c2] = await Promise.all([
        service.reconcileSignIn({
          providerId: 'oidc',
          clientId: CLIENT_ID,
          betterAuthUserId: 'ba-alice',
          betterAuthAccountId: 'sub-alice',
          idToken: tAdd,
          user: store.users[0],
        }),
        service.reconcileSignIn({
          providerId: 'oidc',
          clientId: CLIENT_ID,
          betterAuthUserId: 'ba-alice',
          betterAuthAccountId: 'sub-alice',
          idToken: tAdd,
          user: store.users[0],
        }),
      ]);
      expect(c1.allow).toBe(true);
      expect(c2.allow).toBe(true);
      expect(store.users[0].userGroups).toEqual(['engineering', 'manual-pilots']);

      // Rollback clears IdP grants while preserving manual grants
      const cleared = await service.clearManagedMemberships();
      expect(cleared.clearedUsers).toBe(1);
      expect(store.users[0].userGroups).toEqual(['manual-pilots']);

      // Never elevated isAdmin and audit logs never contain raw idToken
      expect(store.users[0].isAdmin).toBe(false);
      expect(store.users[1].isAdmin).toBe(false);
      expect(JSON.stringify(auditEvents)).not.toContain(aliceToken1);
      expect(ruleEng1.id).toBeTruthy();
    } finally {
      unregisterGuard();
    }
  });

  it('fails closed on missing, malformed, overage, expired, tampered, wrong-issuer, and wrong-tenant tokens', async () => {
    const store = createMemoryUserAndGroupDaoFactory([
      { id: 'u-alice', username: 'alice@corp.test', password: 'x', isAdmin: false },
    ]);
    setDaoFactory(store.factory);

    const service = new EeOidcGroupMappingService({
      repository: createMemoryMappingRepository(),
      jwksResolver: async () => jwks,
    });
    await service.updateConfig({
      enabled: true,
      trustedIssuer: ENTRA_ISSUER,
      expectedTenantId: TENANT_ID,
    });

    const baseInput = {
      providerId: 'oidc',
      clientId: CLIENT_ID,
      betterAuthUserId: 'ba-alice',
      betterAuthAccountId: 'sub-alice',
      user: store.users[0],
    };

    const cases: Array<{ label: string; idToken?: string; expectedReason: string }> = [
      { label: 'missing id_token', idToken: undefined, expectedReason: 'id_token_missing' },
      {
        label: 'rogue signature',
        idToken: await signEntraIdToken({ groups: [] }, { key: roguePrivateKey }),
        expectedReason: 'id_token_invalid',
      },
      {
        label: 'expired token',
        idToken: await signEntraIdToken(
          { groups: [] },
          { expiresIn: Math.floor(Date.now() / 1000) - 60 },
        ),
        expectedReason: 'id_token_expired',
      },
      {
        label: 'wrong audience',
        idToken: await signEntraIdToken({ groups: [] }, { audience: 'other-client' }),
        expectedReason: 'audience_mismatch',
      },
      {
        label: 'wrong issuer',
        idToken: await signEntraIdToken(
          { groups: [] },
          { issuer: 'https://login.microsoftonline.com/99999999-2222-4333-8444-555555555555/v2.0' },
        ),
        expectedReason: 'issuer_mismatch',
      },
      {
        label: 'wrong Entra tenant tid',
        idToken: await signEntraIdToken({
          tid: '99999999-2222-4333-8444-555555555555',
          groups: [],
        }),
        expectedReason: 'tenant_mismatch',
      },
      {
        label: 'subject mismatch',
        idToken: await signEntraIdToken({ groups: [] }, { subject: 'sub-other' }),
        expectedReason: 'subject_mismatch',
      },
      {
        label: 'Entra _claim_names overage',
        idToken: await signEntraIdToken({
          _claim_names: { groups: 'src1' },
          _claim_sources: { src1: { endpoint: 'https://graph.microsoft.com/v1.0/me/getMemberObjects' } },
        }),
        expectedReason: 'groups_claim_overage',
      },
      {
        label: 'Entra hasgroups overage',
        idToken: await signEntraIdToken({ hasgroups: true }),
        expectedReason: 'groups_claim_overage',
      },
      {
        label: 'missing groups claim',
        idToken: await signEntraIdToken({}),
        expectedReason: 'groups_claim_missing',
      },
      {
        label: 'malformed groups claim',
        idToken: await signEntraIdToken({ groups: 'not-an-array' }),
        expectedReason: 'groups_claim_malformed',
      },
    ];

    for (const tc of cases) {
      const result = await service.reconcileSignIn({ ...baseInput, idToken: tc.idToken });
      expect(result).toEqual({ allow: false, reasonCode: tc.expectedReason });
    }

    // Emergency env kill-switch bypasses reconciliation cleanly
    process.env[EE_OIDC_GROUP_MAPPING_ENV_KILL_SWITCH] = 'true';
    const bypassed = await service.reconcileSignIn({ ...baseInput, idToken: undefined });
    expect(bypassed).toEqual({ allow: true });
  });

  it('retires previous provider managed memberships when providerId changes', async () => {
    const store = createMemoryUserAndGroupDaoFactory([
      { id: 'u-alice', username: 'alice', password: 'x', isAdmin: false },
    ]);
    setDaoFactory(store.factory);

    const repo = createMemoryMappingRepository();
    const service = new EeOidcGroupMappingService({
      repository: repo,
      jwksResolver: async () => jwks,
    });

    await service.updateConfig({
      enabled: true,
      providerId: 'oidc',
      trustedIssuer: ENTRA_ISSUER,
      expectedTenantId: TENANT_ID,
      groupClaimName: 'groups',
    });

    const eng = await createUserGroup({ name: 'engineering' });
    const manualGrp = await createUserGroup({ name: 'manual-only' });
    await setUserGroupManualMembers(manualGrp.id, ['alice'], 'admin');

    await service.createMapping({
      externalGroupId: 'ext-eng-guid',
      localUserGroupId: eng.id,
    });

    const idToken = await signEntraIdToken({ groups: ['ext-eng-guid'] });
    const signIn = await service.reconcileSignIn({
      providerId: 'oidc',
      user: { id: 'u-alice', username: 'alice', isAdmin: false },
      betterAuthAccountId: 'sub-alice',
      idToken,
      clientId: CLIENT_ID,
    });
    expect(signIn).toEqual({ allow: true, reasonCode: 'ok' });
    expect(store.users.find((u) => u.username === 'alice')?.userGroups).toEqual([
      'engineering',
      'manual-only',
    ]);

    // Changing providerId retires old oidc:oidc grants while preserving manual memberships
    await service.updateConfig({ providerId: 'entra-prod' });
    expect(store.users.find((u) => u.username === 'alice')?.userGroups).toEqual(['manual-only']);
  });

  it('scopes orphan grant cleanup to the revoked rule provider when multiple providers target the same group', async () => {
    const store = createMemoryUserAndGroupDaoFactory([
      { id: 'u-alice', username: 'alice', password: 'x', isAdmin: false },
    ]);
    setDaoFactory(store.factory);

    const repo = createMemoryMappingRepository();
    const service = new EeOidcGroupMappingService({
      repository: repo,
      jwksResolver: async () => jwks,
    });

    await service.updateConfig({
      enabled: true,
      providerId: 'oidc-a',
      trustedIssuer: ENTRA_ISSUER,
      expectedTenantId: TENANT_ID,
      groupClaimName: 'groups',
    });

    const sharedGroup = await createUserGroup({ name: 'shared-team' });

    const ruleA = await service.createMapping({
      providerId: 'oidc-a',
      externalGroupId: 'ext-a-guid',
      localUserGroupId: sharedGroup.id,
    });
    await service.createMapping({
      providerId: 'oidc-b',
      externalGroupId: 'ext-b-guid',
      localUserGroupId: sharedGroup.id,
    });

    const tokenA = await signEntraIdToken({ groups: ['ext-a-guid'] });
    await service.reconcileSignIn({
      providerId: 'oidc-a',
      user: { id: 'u-alice', username: 'alice', isAdmin: false },
      betterAuthAccountId: 'sub-alice',
      idToken: tokenA,
      clientId: CLIENT_ID,
    });
    expect(store.users.find((u) => u.username === 'alice')?.userGroups).toEqual(['shared-team']);

    // Deleting provider A's last mapping cleans up oidc:oidc-a grants even though provider B still targets shared-team
    await service.deleteMapping(ruleA.id);
    expect(store.users.find((u) => u.username === 'alice')?.userGroups).toEqual([]);
  });

  it('coordinates mapping deletion with in-flight sign-in reconciliation so revoked grants are not resurrected', async () => {
    const store = createMemoryUserAndGroupDaoFactory([
      { id: 'u-alice', username: 'alice', password: 'x', isAdmin: false },
    ]);
    setDaoFactory(store.factory);

    const baseRepo = createMemoryMappingRepository();
    let releaseFindMappings!: () => void;
    let notifyFindMappingsEntered!: () => void;
    const enteredFindMappings = new Promise<void>((resolve) => {
      notifyFindMappingsEntered = resolve;
    });
    const gateFindMappings = new Promise<void>((resolve) => {
      releaseFindMappings = resolve;
    });

    let gateArmed = false;
    const coordinatedRepo: OidcGroupMappingRepositoryPort = {
      ...baseRepo,
      async findActiveMappingsForScope(scope) {
        const result = await baseRepo.findActiveMappingsForScope(scope);
        if (gateArmed) {
          gateArmed = false;
          notifyFindMappingsEntered();
          await gateFindMappings;
        }
        return result;
      },
    };

    const service = new EeOidcGroupMappingService({
      repository: coordinatedRepo,
      jwksResolver: async () => jwks,
    });

    await service.updateConfig({
      enabled: true,
      providerId: 'oidc',
      trustedIssuer: ENTRA_ISSUER,
      expectedTenantId: TENANT_ID,
      groupClaimName: 'groups',
    });

    const eng = await createUserGroup({ name: 'engineering' });
    const rule = await service.createMapping({
      externalGroupId: 'ext-eng-guid',
      localUserGroupId: eng.id,
    });

    const idToken = await signEntraIdToken({ groups: ['ext-eng-guid'] });
    gateArmed = true;

    const signInPromise = service.reconcileSignIn({
      providerId: 'oidc',
      user: { id: 'u-alice', username: 'alice', isAdmin: false },
      betterAuthAccountId: 'sub-alice',
      idToken,
      clientId: CLIENT_ID,
    });

    await enteredFindMappings;

    // Trigger deletion while reconciliation is mid-flight inside its read-lock critical section
    let deleteFinished = false;
    const deletePromise = service.deleteMapping(rule.id).then(() => {
      deleteFinished = true;
    });

    // Yield microtasks: deleteMapping must wait for the in-flight reconciliation read lock
    await Promise.resolve();
    await Promise.resolve();
    expect(deleteFinished).toBe(false);

    // Release the in-flight reconciliation; deleteMapping then runs and cleans up the orphaned grant
    releaseFindMappings();
    await Promise.all([signInPromise, deletePromise]);

    expect(deleteFinished).toBe(true);
    expect(store.users.find((u) => u.username === 'alice')?.userGroups).toEqual([]);
  });
});
