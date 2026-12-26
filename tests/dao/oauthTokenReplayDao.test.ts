import { hashOAuthCredential } from '../../src/utils/oauthCredentialHash.js';

const mockQueryBuilder = {
  where: jest.fn().mockReturnThis(),
  andWhere: jest.fn().mockReturnThis(),
  getCount: jest.fn(),
};

const mockTokenRepo = {
  findOne: jest.fn(),
  delete: jest.fn(),
  createQueryBuilder: jest.fn(() => mockQueryBuilder),
  manager: {
    query: jest.fn(),
  },
};

const mockStateRepo = {
  findOneBy: jest.fn(),
  insert: jest.fn(),
  delete: jest.fn(),
  manager: {
    query: jest.fn(),
  },
};

const mockRevokeFamily = jest.fn();

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () => ({
    getRepository: (target: unknown) => (target === 'oauth_state' ? mockStateRepo : mockTokenRepo),
  }),
}));

jest.mock('../../src/dao/index.js', () => ({
  getOAuthTokenDao: () => ({
    revokeFamily: (...args: unknown[]) => mockRevokeFamily(...args),
  }),
  getOAuthClientDao: jest.fn(),
  getOAuthApprovalDao: jest.fn(),
  getSystemConfigDao: jest.fn(),
}));

import { OAuthTokenRepository } from '../../src/db/repositories/OAuthTokenRepository.js';
import {
  clearCompromisedFamiliesForTests,
  isTokenFamilyCompromised,
  revokeAuthorizationCode,
} from '../../src/models/OAuth.js';

describe('OAuthTokenRepository atomic rotation and family revocation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('atomically consumes an unrotated refresh token using TypeORM Postgres [rows, rowCount] tuple', async () => {
    const repo = new OAuthTokenRepository();
    const now = new Date('2026-12-26T00:00:00Z');
    // TypeORM PostgresQueryRunner returns [rows, rowCount] for UPDATE ... RETURNING
    mockTokenRepo.manager.query.mockResolvedValueOnce([[{ family_id: 'fam-123' }], 1]);

    const result = await repo.consumeRefreshToken('rt-live', now, 'fam-fallback');

    expect(result).toEqual({ consumed: true, familyId: 'fam-123' });
    expect(mockTokenRepo.manager.query).toHaveBeenCalledWith(
      expect.stringContaining('AND "rotated_at" IS NULL'),
      [now, 'fam-fallback', hashOAuthCredential('rt-live'), 'rt-live'],
    );
  });

  it('returns existing rotatedAt and familyId when UPDATE returns [[], 0] on a concurrent race', async () => {
    const repo = new OAuthTokenRepository();
    const now = new Date('2026-12-26T00:00:05Z');
    const rotatedAt = new Date('2026-12-26T00:00:00Z');
    mockTokenRepo.manager.query.mockResolvedValueOnce([[], 0]);
    mockTokenRepo.findOne.mockResolvedValueOnce({
      familyId: 'fam-123',
      rotatedAt,
      refreshTokenExpiresAt: new Date('2026-12-27T00:00:00Z'),
    });

    const result = await repo.consumeRefreshToken('rt-already-rotated', now, 'fam-fallback');

    expect(result).toEqual({
      consumed: false,
      familyId: 'fam-123',
      rotatedAt,
      expired: false,
    });
  });

  it('revokes every token in a grant family via revokeFamily', async () => {
    const repo = new OAuthTokenRepository();
    mockTokenRepo.delete.mockResolvedValueOnce({ affected: 3 });

    expect(await repo.revokeFamily('fam-123')).toBe(3);
    expect(mockTokenRepo.delete).toHaveBeenCalledWith({ familyId: 'fam-123' });
  });

  it('checks whether a grant family still holds an active refresh token', async () => {
    const repo = new OAuthTokenRepository();
    mockQueryBuilder.getCount.mockResolvedValueOnce(1);
    expect(await repo.hasActiveRefreshTokenInFamily('fam-123')).toBe(true);

    mockQueryBuilder.getCount.mockResolvedValueOnce(0);
    expect(await repo.hasActiveRefreshTokenInFamily('fam-123')).toBe(false);
  });
});

describe('Replica-mode authorization code atomic consumption and cross-replica compromise tracking', () => {
  const originalReplicaMode = process.env.MCPHUB_REPLICA_MODE;

  beforeEach(() => {
    jest.clearAllMocks();
    clearCompromisedFamiliesForTests();
    process.env.MCPHUB_REPLICA_MODE = 'true';
  });

  afterEach(() => {
    clearCompromisedFamiliesForTests();
    if (originalReplicaMode === undefined) delete process.env.MCPHUB_REPLICA_MODE;
    else process.env.MCPHUB_REPLICA_MODE = originalReplicaMode;
  });

  it('accepts first consumption when Postgres UPDATE ... RETURNING returns [[row], 1]', async () => {
    mockStateRepo.manager.query.mockResolvedValueOnce([[{ payload: { familyId: 'fam-rep-1' } }], 1]);

    await expect(revokeAuthorizationCode('code-1')).resolves.toBe(true);
    expect(mockRevokeFamily).not.toHaveBeenCalled();
  });

  it('revokes family and persists compromised_family marker on replay when UPDATE returns [[], 0]', async () => {
    mockStateRepo.manager.query
      .mockResolvedValueOnce([[], 0]) // atomic UPDATE missed
      .mockResolvedValueOnce([]); // INSERT compromised_family into oauth_state
    mockStateRepo.findOneBy.mockResolvedValueOnce({
      clientId: 'client-1',
      username: 'alice',
      payload: { familyId: 'fam-rep-2', usedAt: '2026-12-26T00:00:00.000Z' },
    });

    await expect(revokeAuthorizationCode('code-replayed')).resolves.toBe(false);
    expect(mockRevokeFamily).toHaveBeenCalledWith('fam-rep-2');
    expect(mockStateRepo.manager.query).toHaveBeenCalledWith(
      expect.stringContaining("'compromised_family'"),
      expect.arrayContaining(['client-1']),
    );
  });

  it('checks oauth_state for cross-replica compromised family markers', async () => {
    mockStateRepo.findOneBy.mockResolvedValueOnce({ kind: 'compromised_family' });
    await expect(isTokenFamilyCompromised('fam-other-replica')).resolves.toBe(true);

    mockStateRepo.findOneBy.mockResolvedValueOnce(null);
    await expect(isTokenFamilyCompromised('fam-clean')).resolves.toBe(false);
  });
});
