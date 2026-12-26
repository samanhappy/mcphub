import { hashOAuthCredential } from '../../src/utils/oauthCredentialHash.js';

const mockQueryBuilder = {
  where: jest.fn().mockReturnThis(),
  andWhere: jest.fn().mockReturnThis(),
  getCount: jest.fn(),
};

const mockRepo = {
  findOne: jest.fn(),
  delete: jest.fn(),
  createQueryBuilder: jest.fn(() => mockQueryBuilder),
  manager: {
    query: jest.fn(),
  },
};

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () => ({
    getRepository: () => mockRepo,
  }),
}));

import { OAuthTokenRepository } from '../../src/db/repositories/OAuthTokenRepository.js';

describe('OAuthTokenRepository atomic rotation and family revocation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('atomically consumes an unrotated refresh token and returns its familyId', async () => {
    const repo = new OAuthTokenRepository();
    const now = new Date('2026-12-26T00:00:00Z');
    mockRepo.manager.query.mockResolvedValueOnce([{ family_id: 'fam-123' }]);

    const result = await repo.consumeRefreshToken('rt-live', now, 'fam-fallback');

    expect(result).toEqual({ consumed: true, familyId: 'fam-123' });
    expect(mockRepo.manager.query).toHaveBeenCalledWith(
      expect.stringContaining('AND "rotated_at" IS NULL'),
      [now, 'fam-fallback', hashOAuthCredential('rt-live'), 'rt-live'],
    );
  });

  it('returns existing rotatedAt and familyId when a concurrent request already consumed the refresh token', async () => {
    const repo = new OAuthTokenRepository();
    const now = new Date('2026-12-26T00:00:05Z');
    const rotatedAt = new Date('2026-12-26T00:00:00Z');
    mockRepo.manager.query.mockResolvedValueOnce([]);
    mockRepo.findOne.mockResolvedValueOnce({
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
    mockRepo.delete.mockResolvedValueOnce({ affected: 3 });

    expect(await repo.revokeFamily('fam-123')).toBe(3);
    expect(mockRepo.delete).toHaveBeenCalledWith({ familyId: 'fam-123' });
  });

  it('checks whether a grant family still holds an active refresh token', async () => {
    const repo = new OAuthTokenRepository();
    mockQueryBuilder.getCount.mockResolvedValueOnce(1);
    expect(await repo.hasActiveRefreshTokenInFamily('fam-123')).toBe(true);

    mockQueryBuilder.getCount.mockResolvedValueOnce(0);
    expect(await repo.hasActiveRefreshTokenInFamily('fam-123')).toBe(false);
  });
});
