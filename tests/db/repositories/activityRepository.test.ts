import { Between, LessThanOrEqual, MoreThanOrEqual } from 'typeorm';

const repository = {
  findAndCount: jest.fn(),
  count: jest.fn(),
  average: jest.fn(),
};

jest.mock('../../../src/db/connection.js', () => ({
  getAppDataSource: jest.fn(() => ({
    getRepository: jest.fn(() => repository),
  })),
}));

import { ActivityRepository } from '../../../src/db/repositories/ActivityRepository.js';

describe('ActivityRepository date filters', () => {
  const startDate = new Date('2026-12-01T00:00:00.000Z');
  const endDate = new Date('2026-12-07T00:00:00.000Z');

  beforeEach(() => {
    jest.clearAllMocks();
    repository.findAndCount.mockResolvedValue([[], 0]);
    repository.count.mockResolvedValue(0);
  });

  it('applies startDate when it is the only bound', async () => {
    await new ActivityRepository().findPaginated(1, 20, { startDate });

    expect(repository.findAndCount.mock.calls[0][0].where.timestamp).toEqual(
      MoreThanOrEqual(startDate),
    );
  });

  it('applies endDate when it is the only bound', async () => {
    await new ActivityRepository().findPaginated(1, 20, { endDate });

    expect(repository.findAndCount.mock.calls[0][0].where.timestamp).toEqual(
      LessThanOrEqual(endDate),
    );
  });

  it('applies a single date bound to the stats as well', async () => {
    await new ActivityRepository().getStats({ startDate });

    expect(repository.count.mock.calls[0][0].where.timestamp).toEqual(MoreThanOrEqual(startDate));
  });

  it('keeps both bounds as one range', async () => {
    await new ActivityRepository().findPaginated(1, 20, { startDate, endDate });

    expect(repository.findAndCount.mock.calls[0][0].where.timestamp).toEqual(
      Between(startDate, endDate),
    );
  });
});
