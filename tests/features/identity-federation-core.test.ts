import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EeFederationOrchestrator } from '../../src/features/identityFederation/orchestrator.js';
import {
  EE_FEDERATION_DDL_STATEMENTS,
  ensureEeFederationSchema,
  verifyEeFederationSchemaExists,
  type SqlQueryExecutor,
} from '../../src/features/identityFederation/schema.js';
import {
  assertValidSecretRef,
  inspectSecretRef,
  isValidSecretRef,
  resolveSecretRef,
} from '../../src/features/identityFederation/secretResolver.js';
import {
  JsonEeFederationStore,
  PostgresEeFederationStore,
} from '../../src/features/identityFederation/store.js';
import {
  EE_FEDERATION_TABLES,
  FederationPolicyError,
  FederationValidationError,
  type FederationProviderInput,
} from '../../src/features/identityFederation/types.js';
import {
  encodeClientSecretBasicHeader,
  hasExactScopeSet,
  hasOnlyAudience,
  includesAllScopes,
  validateProviderInput,
  validateTargetInput,
} from '../../src/features/identityFederation/validation.js';
import logger from '../../src/utils/logger.js';

const keycloakProviderInput: FederationProviderInput = {
  name: 'corp-keycloak',
  protocol: 'keycloak_rfc8693',
  enabled: true,
  issuer: 'https://idp.example.com/realms/corp',
  jwksUri: 'https://idp.example.com/realms/corp/protocol/openid-connect/certs',
  tokenEndpoint: 'https://idp.example.com/realms/corp/protocol/openid-connect/token',
  clientId: 'mcphub',
  clientAuthMethod: 'client_secret_post',
  clientSecretRef: 'env:MCPHUB_EE_FED_KC_SECRET',
  hubAudience: 'mcphub',
  allowedCallers: ['agent'],
  inboundScopes: ['mcp:invoke', 'tools:read'],
  allowedAlgorithms: ['RS256'],
};

const entraProviderInput: FederationProviderInput = {
  name: 'corp-entra',
  protocol: 'entra_obo',
  enabled: true,
  issuer: 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
  jwksUri: 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/discovery/v2.0/keys',
  tokenEndpoint: 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/v2.0/token',
  tenantId: '11111111-2222-3333-4444-555555555555',
  clientId: 'aaaa-bbbb-cccc',
  clientAuthMethod: 'client_secret_post',
  clientSecretRef: 'env:MCPHUB_EE_FED_ENTRA_SECRET',
  hubAudience: 'api://mcphub-enterprise',
  allowedCallers: ['agent-app-id'],
  inboundScopes: ['MCP.Invoke'],
  allowedAlgorithms: ['RS256'],
};

describe('secretResolver', () => {
  test('accepts strictly prefixed env references and rejects raw secrets or arbitrary env vars', () => {
    expect(isValidSecretRef('env:MCPHUB_EE_FED_KC_SECRET')).toBe(true);
    expect(assertValidSecretRef('env:MCPHUB_EE_FED_ENTRA_1')).toBe('env:MCPHUB_EE_FED_ENTRA_1');

    expect(isValidSecretRef('super-raw-secret')).toBe(false);
    expect(isValidSecretRef('env:DB_URL')).toBe(false);
    expect(isValidSecretRef('env:JWT_SECRET')).toBe(false);
    expect(isValidSecretRef('env:MCPHUB_EE_FED_lowercase')).toBe(false);
    expect(() => assertValidSecretRef('raw-secret')).toThrow(FederationValidationError);
  });

  test('resolves and inspects without leaking values', () => {
    const env = { MCPHUB_EE_FED_KC_SECRET: '  top-secret-value  ', MCPHUB_EE_FED_EMPTY: '   ' };
    expect(resolveSecretRef('env:MCPHUB_EE_FED_KC_SECRET', env)).toBe('top-secret-value');
    expect(resolveSecretRef('env:MCPHUB_EE_FED_EMPTY', env)).toBeUndefined();
    expect(resolveSecretRef('env:MCPHUB_EE_FED_MISSING', env)).toBeUndefined();
    expect(resolveSecretRef('env:DB_URL', { DB_URL: 'postgres://secret' })).toBeUndefined();

    expect(inspectSecretRef('env:MCPHUB_EE_FED_KC_SECRET', env)).toEqual({
      valid: true,
      resolved: true,
      envVarName: 'MCPHUB_EE_FED_KC_SECRET',
    });
    expect(inspectSecretRef('env:DB_URL', env)).toEqual({ valid: false, resolved: false });
  });
});

describe('validation', () => {
  test('validates Keycloak, Casdoor and Entra provider inputs and enforces security constraints', () => {
    expect(validateProviderInput(keycloakProviderInput).protocol).toBe('keycloak_rfc8693');
    expect(
      validateProviderInput({ ...keycloakProviderInput, name: 'corp-casdoor', protocol: 'casdoor_rfc8693' })
        .protocol,
    ).toBe('casdoor_rfc8693');
    expect(validateProviderInput(entraProviderInput).tenantId).toBe(entraProviderInput.tenantId);

    // Entra OBO requires tenantId
    expect(() =>
      validateProviderInput({ ...entraProviderInput, tenantId: undefined }),
    ).toThrow(FederationValidationError);

    // Rejects symmetric / none algorithms
    expect(() =>
      validateProviderInput({ ...keycloakProviderInput, allowedAlgorithms: ['HS256'] }),
    ).toThrow(FederationValidationError);
    expect(() =>
      validateProviderInput({ ...keycloakProviderInput, allowedAlgorithms: ['none'] }),
    ).toThrow(FederationValidationError);

    // Rejects non-HTTPS endpoints unless loopback is explicitly allowed
    expect(() =>
      validateProviderInput({ ...keycloakProviderInput, issuer: 'http://idp.example.com' }),
    ).toThrow(FederationValidationError);
    expect(() =>
      validateProviderInput({ ...keycloakProviderInput, issuer: 'http://127.0.0.1:8080/realms/t' }),
    ).toThrow(FederationValidationError);
    expect(
      validateProviderInput(
        {
          ...keycloakProviderInput,
          issuer: 'http://127.0.0.1:8080/realms/t',
          jwksUri: 'http://127.0.0.1:8080/certs',
          tokenEndpoint: 'http://127.0.0.1:8080/token',
        },
        { allowLoopbackHttp: true },
      ).issuer,
    ).toBe('http://127.0.0.1:8080/realms/t');
  });

  test('blocks upscoped Keycloak target configuration at validation time', () => {
    const provider = {
      ...keycloakProviderInput,
      id: '11111111-1111-4111-8111-111111111111',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    expect(() =>
      validateTargetInput(
        {
          serverId: 'srv-1',
          providerId: provider.id,
          enabled: true,
          expectedUrl: 'https://mcp.example.com/mcp',
          targetAudience: 'protected-tools',
          targetScopes: ['admin:write'],
          requireExactDownstreamScopes: true,
        },
        provider,
      ),
    ).toThrow(FederationValidationError);

    expect(
      validateTargetInput(
        {
          serverId: 'srv-1',
          providerId: provider.id,
          enabled: true,
          expectedUrl: 'https://mcp.example.com/mcp',
          targetAudience: 'protected-tools',
          targetScopes: ['tools:read'],
          requireExactDownstreamScopes: true,
        },
        provider,
      ).targetScopes,
    ).toEqual(['tools:read']);
  });

  test('scope and audience helpers enforce strict matching', () => {
    expect(includesAllScopes('mcp:invoke tools:read', ['tools:read'])).toBe(true);
    expect(includesAllScopes('mcp:invoke', ['tools:read'])).toBe(false);
    expect(hasExactScopeSet('tools:read mcp:invoke', ['mcp:invoke', 'tools:read'])).toBe(true);
    expect(hasExactScopeSet('tools:read extra', ['tools:read'])).toBe(false);
    expect(hasOnlyAudience('mcphub', 'mcphub')).toBe(true);
    expect(hasOnlyAudience(['mcphub'], 'mcphub')).toBe(true);
    expect(hasOnlyAudience(['mcphub', 'account'], 'mcphub')).toBe(false);
  });

  test('encodeClientSecretBasicHeader URL-encodes credentials per RFC 6749 §2.3.1', () => {
    const header = encodeClientSecretBasicHeader('my:client/id', 'sec+ret%20with=chars/ :');
    expect(header.startsWith('Basic ')).toBe(true);
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    expect(decoded).toBe('my%3Aclient%2Fid:sec%2Bret%2520with%3Dchars%2F+%3A');
  });
});

describe('JsonEeFederationStore', () => {
  let dir: string;
  let store: JsonEeFederationStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcphub-ee-fed-store-'));
    store = new JsonEeFederationStore(join(dir, 'federation.json'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('persists providers and targets, rejects duplicate names and active provider deletion', async () => {
    const provider = await store.upsertProvider(keycloakProviderInput);
    expect(provider.id).toBeTruthy();

    await expect(store.upsertProvider(keycloakProviderInput)).rejects.toThrow(
      FederationValidationError,
    );

    const target = await store.upsertTarget({
      serverId: 'srv-1',
      providerId: provider.id,
      enabled: true,
      expectedUrl: 'https://mcp.example.com/mcp',
      targetAudience: 'protected-tools',
      targetScopes: ['tools:read'],
      requireExactDownstreamScopes: true,
    });
    expect(target.serverId).toBe('srv-1');

    // Cannot delete provider while target references it
    await expect(store.deleteProvider(provider.id)).rejects.toThrow(FederationValidationError);

    expect(await store.deleteTarget('srv-1')).toBe(true);
    expect(await store.deleteProvider(provider.id)).toBe(true);
    expect(await store.loadSnapshot()).toEqual({ providers: [], targets: [] });
  });
});

describe('PostgresEeFederationStore & schema', () => {
  test('ensureEeFederationSchema executes additive DDL and verifyEeFederationSchemaExists detects missing tables', async () => {
    const executed: string[] = [];
    const executor: SqlQueryExecutor = {
      async query(sql: string, params?: unknown[]) {
        executed.push(sql);
        if (sql.includes('to_regclass')) {
          const table = params?.[0];
          return [{ reg: table === EE_FEDERATION_TABLES.providers ? table : null }] as any;
        }
        return [] as any;
      },
    };
    await ensureEeFederationSchema(executor);
    expect(executed).toHaveLength(EE_FEDERATION_DDL_STATEMENTS.length);

    const check = await verifyEeFederationSchemaExists(executor);
    expect(check.ready).toBe(false);
    expect(check.missingTables).toEqual([EE_FEDERATION_TABLES.targets]);
  });

  test('PostgresEeFederationStore maps provider and target rows cleanly', async () => {
    const providerId = '22222222-2222-4222-8222-222222222222';
    const executor: SqlQueryExecutor = {
      async query(sql: string) {
        if (sql.includes(EE_FEDERATION_TABLES.providers)) {
          return [
            {
              id: providerId,
              name: 'corp-keycloak',
              protocol: 'keycloak_rfc8693',
              enabled: true,
              issuer: keycloakProviderInput.issuer,
              jwks_uri: keycloakProviderInput.jwksUri,
              token_endpoint: keycloakProviderInput.tokenEndpoint,
              tenant_id: null,
              client_id: 'mcphub',
              client_auth_method: 'client_secret_post',
              client_secret_ref: 'env:MCPHUB_EE_FED_KC_SECRET',
              hub_audience: 'mcphub',
              allowed_callers: ['agent'],
              inbound_scopes: ['mcp:invoke', 'tools:read'],
              allowed_algorithms: ['RS256'],
              created_at: new Date('2026-01-01T00:00:00Z'),
              updated_at: new Date('2026-01-01T00:00:00Z'),
            },
          ] as any;
        }
        return [
          {
            server_id: 'srv-1',
            provider_id: providerId,
            enabled: true,
            expected_url: 'https://mcp.example.com/mcp',
            target_audience: 'protected-tools',
            target_scopes: ['tools:read'],
            require_exact_downstream_scopes: true,
            created_at: new Date('2026-01-01T00:00:00Z'),
            updated_at: new Date('2026-01-01T00:00:00Z'),
          },
        ] as any;
      },
    };
    const store = new PostgresEeFederationStore(executor);
    const snapshot = await store.loadSnapshot();
    expect(snapshot.providers).toHaveLength(1);
    expect(snapshot.providers[0].clientSecretRef).toBe('env:MCPHUB_EE_FED_KC_SECRET');
    expect(snapshot.targets).toHaveLength(1);
    expect(snapshot.targets[0].serverId).toBe('srv-1');
  });

  test('maps PG 23505, 23503 and 22P02 errors consistently instead of leaking 500s', async () => {
    const mkPgErr = (code: string) => Object.assign(new Error(`pg ${code}`), { code });
    const mkDriverErr = (code: string) =>
      Object.assign(new Error(`typeorm ${code}`), { driverError: { code } });

    const duplicateStore = new PostgresEeFederationStore({
      async query() {
        throw mkPgErr('23505');
      },
    });
    await expect(duplicateStore.upsertProvider(keycloakProviderInput)).rejects.toThrow(
      FederationValidationError,
    );

    const fkStore = new PostgresEeFederationStore({
      async query() {
        throw mkDriverErr('23503');
      },
    });
    await expect(fkStore.deleteProvider('22222222-2222-4222-8222-222222222222')).rejects.toThrow(
      FederationValidationError,
    );

    const invalidUuidStore = new PostgresEeFederationStore({
      async query() {
        throw mkPgErr('22P02');
      },
    });
    expect(await invalidUuidStore.getProvider('not-a-uuid')).toBeUndefined();
    expect(await invalidUuidStore.deleteProvider('not-a-uuid')).toBe(false);
    await expect(
      invalidUuidStore.upsertProvider({ ...keycloakProviderInput, id: 'not-a-uuid' }),
    ).rejects.toThrow(FederationValidationError);
  });
});

describe('EeFederationOrchestrator', () => {
  let dir: string;
  let store: JsonEeFederationStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcphub-ee-fed-orch-'));
    store = new JsonEeFederationStore(join(dir, 'federation.json'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('enforces URL pinning, enabled flags, secret presence, deadline clamping and shutdown abort', async () => {
    const provider = await store.upsertProvider(keycloakProviderInput);
    await store.upsertTarget({
      serverId: 'srv-1',
      providerId: provider.id,
      enabled: true,
      expectedUrl: 'https://mcp.example.com/mcp',
      targetAudience: 'protected-tools',
      targetScopes: ['tools:read'],
      requireExactDownstreamScopes: true,
    });

    let globallyEnabled = true;
    const env: NodeJS.ProcessEnv = { MCPHUB_EE_FED_KC_SECRET: 'resolved-secret-value' };
    const orchestrator = new EeFederationOrchestrator({
      store,
      enabled: () => globallyEnabled,
      env,
    });
    await orchestrator.reload();

    const serverConfig = {
      id: 'srv-1',
      type: 'streamable-http' as const,
      url: 'https://mcp.example.com/mcp',
    };

    expect(orchestrator.isTargetForProtocol(serverConfig, 'keycloak_rfc8693')).toBe(true);
    expect(orchestrator.isTargetForProtocol(serverConfig, 'entra_obo')).toBe(false);

    const ctx = orchestrator.resolveTargetContext(serverConfig, 'keycloak_rfc8693');
    expect(ctx.clientSecret).toBe('resolved-secret-value');
    expect(ctx.target.targetAudience).toBe('protected-tools');

    // URL drift fails closed
    expect(() =>
      orchestrator.resolveTargetContext(
        { ...serverConfig, url: 'https://evil.example.com/mcp' },
        'keycloak_rfc8693',
      ),
    ).toThrow(FederationPolicyError);

    // Missing secret fails closed
    delete env.MCPHUB_EE_FED_KC_SECRET;
    expect(() => orchestrator.resolveTargetContext(serverConfig, 'keycloak_rfc8693')).toThrow(
      FederationPolicyError,
    );
    env.MCPHUB_EE_FED_KC_SECRET = 'resolved-secret-value';

    // Global disable fails closed
    globallyEnabled = false;
    expect(() => orchestrator.resolveTargetContext(serverConfig, 'keycloak_rfc8693')).toThrow(
      FederationPolicyError,
    );
    globallyEnabled = true;

    // Deadline clamping takes min(inbound, downstream)
    const now = Date.now();
    const requestController = new AbortController();
    const clamped = orchestrator.clampCredentialDeadline(
      requestController.signal,
      now + 60_000,
      Math.floor((now + 30_000) / 1000),
    );
    expect(clamped.expiresAt).toBeLessThanOrEqual(now + 30_000);

    // Audit logging never exposes secrets
    const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      orchestrator.logAuditSuccess({
        username: 'alice',
        caller: 'agent',
        serverId: 'srv-1',
        providerId: provider.id,
        protocol: 'keycloak_rfc8693',
        correlationId: 'corr-1',
      });
      orchestrator.logAuditDenied(
        {
          username: 'alice',
          caller: 'agent',
          serverId: 'srv-1',
          providerId: provider.id,
          protocol: 'keycloak_rfc8693',
          correlationId: 'corr-2',
        },
        'target_url_mismatch',
      );
      expect(JSON.stringify(infoSpy.mock.calls)).not.toContain('resolved-secret-value');
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('resolved-secret-value');
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }

    // Shutdown aborts signal and invokes tracked unregisters
    const unregisterSpy = jest.fn();
    orchestrator.trackUnregister(unregisterSpy);
    orchestrator.shutdown();
    expect(unregisterSpy).toHaveBeenCalledTimes(1);
    expect(orchestrator.signal.aborted).toBe(true);
    expect(orchestrator.isEnabled()).toBe(false);
  });
});
