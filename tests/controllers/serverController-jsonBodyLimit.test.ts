import { Request, Response } from 'express';

const mockSystemConfigDao = {
  get: jest.fn(),
  update: jest.fn(),
};

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getSystemConfigDao: jest.fn(() => mockSystemConfigDao),
}));

jest.mock('../../src/services/mcpService.js', () => ({}));

jest.mock('../../src/services/upstreamOAuthDisconnectService.js', () => ({
  disconnectUpstreamOAuth: jest.fn(),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  syncAllServerToolsEmbeddings: jest.fn(),
  removeServerToolEmbeddings: jest.fn(),
}));

import { updateSystemConfig } from '../../src/controllers/serverController.js';

describe('updateSystemConfig - routing.jsonBodyLimit', () => {
  let res: Response;

  const update = (jsonBodyLimit: unknown) =>
    updateSystemConfig(
      {
        body: { routing: { jsonBodyLimit } },
        user: { username: 'admin', isAdmin: true },
      } as unknown as Request,
      res,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;
    mockSystemConfigDao.get.mockResolvedValue({ routing: { jsonBodyLimit: '1mb' } });
    mockSystemConfigDao.update.mockResolvedValue(true);
  });

  it.each(['abc', '10 mega', '-5mb', '0', '200mb'])(
    'answers 400 for %j and keeps the stored value',
    async (value) => {
      await update(value);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          message: expect.stringContaining('routing.jsonBodyLimit'),
        }),
      );
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['5mb', '5mb'],
    [' 512kb ', '512kb'],
    ['100mb', '100mb'],
  ])('saves a valid limit %j', async (value, stored) => {
    await update(value);

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        routing: expect.objectContaining({ jsonBodyLimit: stored }),
      }),
    );
  });

  it('saves an empty value, which means the default', async () => {
    await update('  ');

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        routing: expect.objectContaining({ jsonBodyLimit: '' }),
      }),
    );
  });
});
