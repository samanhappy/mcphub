import express from 'express';
import request from 'supertest';

// A database that cannot be reached: opening a transaction ends in a 503.
const mockCreateQueryRunner = jest.fn(() => ({
  connect: async () => {
    throw new Error('no database');
  },
  release: async () => undefined,
  isTransactionActive: false,
  isReleased: false,
}));
jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () => ({ createQueryRunner: mockCreateQueryRunner }),
  isDatabaseInitialized: () => true,
}));

import { replicaConfiguration } from '../../src/middlewares/replicaConfig.js';
jest.mock('../../src/dao/DaoFactory.js', () => ({ isAuditLoggingEnabled: () => true }));

describe('replicaConfiguration operational endpoints', () => {
  const previousMode = process.env.MCPHUB_REPLICA_MODE;
  const app = express();
  app.use(replicaConfiguration);
  app.use((_req, res) => res.json({ success: true }));

  beforeEach(() => {
    process.env.MCPHUB_REPLICA_MODE = 'true';
    mockCreateQueryRunner.mockClear();
  });
  afterAll(() => {
    if (previousMode === undefined) delete process.env.MCPHUB_REPLICA_MODE;
    else process.env.MCPHUB_REPLICA_MODE = previousMode;
  });

  // These wait for upstream servers and must not hold the configuration lock meanwhile.
  it.each(['reload', 'reinstall', 'route-check'])('runs %s outside a transaction', async (action) => {
    await request(app).post(`/servers/data_onec/${action}`).expect(200);
    expect(mockCreateQueryRunner).not.toHaveBeenCalled();
  });

  it('still opens a transaction for a server named like an operation', async () => {
    await request(app).put('/servers/route-check').set('If-Match', '"1"').expect(503);
    expect(mockCreateQueryRunner).toHaveBeenCalledTimes(1);
  });

  it('keeps read-only previews outside Skill write transactions with audit logging', async () => {
    process.env.MCPHUB_REPLICA_MODE = 'false';
    await request(app).post('/skills/import/repository/preview').expect(200);
    expect(mockCreateQueryRunner).not.toHaveBeenCalled();
    await request(app).post('/skills').expect(503);
    expect(mockCreateQueryRunner).toHaveBeenCalledTimes(1);
  });
});
