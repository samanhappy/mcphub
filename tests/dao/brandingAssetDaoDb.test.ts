import { jest } from '@jest/globals';

const mockRepo = {
  findOneBy: jest.fn<any>(),
  findOne: jest.fn<any>(),
  find: jest.fn<any>(),
  create: jest.fn<any>((x: any) => x),
  save: jest.fn<any>(),
  delete: jest.fn<any>(),
};

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () => ({
    getRepository: () => mockRepo,
  }),
}));

import { BrandingAssetDaoDbImpl } from '../../src/dao/BrandingAssetDaoDbImpl.js';

describe('BrandingAssetDaoDbImpl', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('selects metadata columns without loading binary payload for listMetadata', async () => {
    mockRepo.find.mockResolvedValue([
      {
        kind: 'logo',
        mimeType: 'image/png',
        sha256: 'd'.repeat(64),
        sizeBytes: 123,
        width: 64,
        height: 64,
        updatedAt: new Date('2026-12-16T00:00:00.000Z'),
      },
    ]);

    const dbDao = new BrandingAssetDaoDbImpl();
    const list = await dbDao.listMetadata();
    expect(list.logo).toEqual({
      kind: 'logo',
      mimeType: 'image/png',
      sha256: 'd'.repeat(64),
      sizeBytes: 123,
      width: 64,
      height: 64,
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    expect(mockRepo.find).toHaveBeenCalledWith({
      select: {
        kind: true,
        mimeType: true,
        sha256: true,
        sizeBytes: true,
        width: true,
        height: true,
        updatedAt: true,
      },
    });
  });

  it('upserts, reads full binary record, and deletes via TypeORM repository', async () => {
    const data = Buffer.from([1, 2, 3, 4]);
    const updatedAt = '2026-12-16T00:00:00.000Z';
    mockRepo.save.mockResolvedValue({
      kind: 'favicon',
      mimeType: 'image/x-icon',
      sha256: 'e'.repeat(64),
      sizeBytes: 4,
      width: 32,
      height: 32,
      data,
      updatedAt: new Date(updatedAt),
    });
    mockRepo.findOneBy.mockResolvedValue({
      kind: 'favicon',
      mimeType: 'image/x-icon',
      sha256: 'e'.repeat(64),
      sizeBytes: 4,
      width: 32,
      height: 32,
      data,
      updatedAt: new Date(updatedAt),
    });
    mockRepo.delete.mockResolvedValue({ affected: 1 });

    const dbDao = new BrandingAssetDaoDbImpl();
    const meta = await dbDao.upsert({
      kind: 'favicon',
      mimeType: 'image/x-icon',
      sha256: 'e'.repeat(64),
      sizeBytes: 4,
      width: 32,
      height: 32,
      data,
      updatedAt,
    });
    expect(meta.sha256).toBe('e'.repeat(64));

    const loaded = await dbDao.get('favicon');
    expect(loaded?.data).toEqual(data);
    expect(await dbDao.delete('favicon')).toBe(true);
  });
});
