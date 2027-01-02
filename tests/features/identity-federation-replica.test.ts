const mockState = {
  version: '1',
  providerRows: [] as Array<Record<string, unknown>>,
  targetRows: [] as Array<Record<string, unknown>>,
};

const executeMockQuery = async (sql: string): Promise<unknown[]> => {
  if (sql.includes('FROM mcphub_revision')) {
    return [{ version: mockState.version }];
  }
  if (sql.includes('SELECT to_regclass')) {
    return [{ reg: 'present' }];
  }
  if (sql.includes('FROM ee_federation_providers')) {
    return mockState.providerRows;
  }
  if (sql.includes('FROM ee_federation_targets')) {
    return mockState.targetRows;
  }
  return [];
};

const mockDataSource = {
  query: jest.fn((sql: string) => executeMockQuery(sql)),
  createQueryRunner: jest.fn(() => {
    const runner = {
      isTransactionActive: false,
      isReleased: false,
      connect: jest.fn(async () => undefined),
      startTransaction: jest.fn(async () => {
        runner.isTransactionActive = true;
      }),
      commitTransaction: jest.fn(async () => {
        runner.isTransactionActive = false;
      }),
      rollbackTransaction: jest.fn(async () => {
        runner.isTransactionActive = false;
      }),
      release: jest.fn(async () => {
        runner.isReleased = true;
      }),
      query: jest.fn((sql: string) => executeMockQuery(sql)),
    };
    return runner;
  }),
};

jest.mock('../../src/db/connection.js', () => ({
  isDatabaseInitialized: () => true,
  getAppDataSource: () => mockDataSource,
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getServerDao: () => ({ findAll: async () => [] }),
  getSystemConfigDao: () => ({ get: async () => ({}) }),
}));

jest.mock('../../src/services/oauthServerService.js', () => ({
  initOAuthServer: jest.fn(async () => undefined),
}));

import { getReplicaWatchedTables } from '../../src/db/replicaSchema.js';
import {
  initializeEeIdentityFederation,
  shutdownEeIdentityFederation,
} from '../../src/features/identityFederation/index.js';
import { EE_FEDERATION_TABLES } from '../../src/features/identityFederation/types.js';
import {
  startReplicaSync,
  stopReplicaSync,
  refreshReplicaConfiguration,
} from '../../src/services/replicaService.js';

describe('Identity Federation replica synchronization', () => {
  const prevEnv = {
    USE_DB: process.env.USE_DB,
    DB_SYNCHRONIZE: process.env.DB_SYNCHRONIZE,
    MCPHUB_REPLICA_MODE: process.env.MCPHUB_REPLICA_MODE,
    MCPHUB_IDENTITY_FEDERATION_ENABLED: process.env.MCPHUB_IDENTITY_FEDERATION_ENABLED,
  };

  beforeEach(() => {
    mockState.version = '1';
    mockState.providerRows = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'corp-kc',
        protocol: 'keycloak_rfc8693',
        enabled: true,
        issuer: 'https://idp.example.com/realms/corp',
        jwks_uri: 'https://idp.example.com/realms/corp/certs',
        token_endpoint: 'https://idp.example.com/realms/corp/token',
        tenant_id: null,
        client_id: 'mcphub',
        client_auth_method: 'client_secret_post',
        client_secret_ref: 'env:MCPHUB_FED_KC_SECRET',
        hub_audience: 'mcphub-api',
        allowed_callers: ['agent-a'],
        inbound_scopes: ['mcp:invoke'],
        allowed_algorithms: ['RS256'],
        created_at: new Date('2026-12-31T00:00:00Z'),
        updated_at: new Date('2026-12-31T00:00:00Z'),
      },
    ];
    mockState.targetRows = [];
    process.env.USE_DB = 'true';
    process.env.DB_SYNCHRONIZE = 'false';
    process.env.MCPHUB_REPLICA_MODE = 'true';
    process.env.MCPHUB_IDENTITY_FEDERATION_ENABLED = 'true';
  });

  afterEach(async () => {
    await stopReplicaSync();
    await shutdownEeIdentityFederation();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('watches federation tables and reloads policy snapshots across replicas on revision bump', async () => {
    const runtime = await initializeEeIdentityFederation();
    expect(runtime).not.toBeNull();
    expect(getReplicaWatchedTables()).toEqual(
      expect.arrayContaining([EE_FEDERATION_TABLES.providers, EE_FEDERATION_TABLES.targets]),
    );
    expect(runtime!.orchestrator.getEnabledProvidersByProtocol('keycloak_rfc8693')).toHaveLength(1);

    await startReplicaSync(async () => undefined);

    // Simulate another replica disabling the provider and bumping mcphub_revision.
    mockState.providerRows = [
      {
        ...mockState.providerRows[0],
        enabled: false,
      },
    ];
    mockState.version = '2';

    await refreshReplicaConfiguration();

    expect(runtime!.orchestrator.getEnabledProvidersByProtocol('keycloak_rfc8693')).toHaveLength(0);

    await shutdownEeIdentityFederation();
    expect(getReplicaWatchedTables()).not.toContain(EE_FEDERATION_TABLES.providers);
    expect(getReplicaWatchedTables()).not.toContain(EE_FEDERATION_TABLES.targets);
  });
});
