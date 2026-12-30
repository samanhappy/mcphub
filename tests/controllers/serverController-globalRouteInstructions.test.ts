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

describe('updateSystemConfig - routing.globalRouteInstructions', () => {
  let res: Response;

  const update = (globalRouteInstructions: unknown) =>
    updateSystemConfig(
      {
        body: { routing: { globalRouteInstructions } },
        user: { username: 'admin', isAdmin: true },
      } as unknown as Request,
      res,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;
    mockSystemConfigDao.get.mockResolvedValue({ routing: { enableGlobalRoute: true } });
    mockSystemConfigDao.update.mockResolvedValue(true);
  });

  it.each([123, true, null, ['line'], { text: 'hi' }])(
    'answers 400 for non-string value %j and does not persist',
    async (value) => {
      await update(value);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          message: 'routing.globalRouteInstructions must be a string',
        }),
      );
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    },
  );

  it('saves multiline unified endpoint instructions', async () => {
    const text = 'Try MarkItDown first for PDFs.\nFall back to OCR for scanned PDFs.';
    await update(text);

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        routing: expect.objectContaining({ globalRouteInstructions: text }),
      }),
    );
  });

  it('allows clearing globalRouteInstructions with an empty string', async () => {
    mockSystemConfigDao.get.mockResolvedValue({
      routing: { enableGlobalRoute: true, globalRouteInstructions: 'Existing guidance.' },
    });

    await update('');

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        routing: expect.objectContaining({ globalRouteInstructions: '' }),
      }),
    );
  });
});
