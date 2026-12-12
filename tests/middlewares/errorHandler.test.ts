import express from 'express';
import request from 'supertest';

// errorHandler is the only export used; keep the rest of the module's imports out.
jest.mock('../../src/middlewares/auth.js', () => ({}));
jest.mock('../../src/middlewares/userContext.js', () => ({}));
jest.mock('../../src/middlewares/i18n.js', () => ({}));
jest.mock('../../src/config/index.js', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/dao/index.js', () => ({}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({}));
jest.mock('../../src/utils/systemConfigCache.js', () => ({}));
jest.mock('../../src/utils/bearerAuth.js', () => ({}));
jest.mock('../../src/utils/rateLimit.js', () => ({}));
jest.mock('../../src/utils/logger.js', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

import { errorHandler } from '../../src/middlewares/index.js';

const buildApp = (): express.Application => {
  const app = express();
  app.use(express.json({ limit: '64b' }));
  app.post('/echo', (req, res) => {
    res.json({ success: true, body: req.body });
  });
  app.get('/boom', () => {
    throw new Error('database password is wrong');
  });
  app.use(errorHandler);
  return app;
};

describe('errorHandler', () => {
  it('answers 400 when the JSON body is malformed', async () => {
    const res = await request(buildApp())
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('{"name":');

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('answers 413 when the JSON body is over the size limit', async () => {
    const res = await request(buildApp())
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ text: 'x'.repeat(200) }));

    expect(res.status).toBe(413);
    expect(res.body.success).toBe(false);
  });

  it('keeps a generic 500 for errors thrown by handlers', async () => {
    const res = await request(buildApp()).get('/boom');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, message: 'Internal server error' });
  });
});
