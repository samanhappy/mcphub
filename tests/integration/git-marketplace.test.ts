import { recordAuditEvent } from '../../src/services/auditService.js';
import { templateRateLimiter } from '../../src/utils/rateLimit.js';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { gitMarketplace } from '../../src/controllers/gitMarketplaceController.js';
import { requireAdminMiddleware } from '../../src/utils/requireAdmin.js';
import { GitBranchExists, runGitMarketplace } from '../../src/services/plugins/publishers/git.js';
import { getGroupDao, getSystemConfigDao } from '../../src/dao/DaoFactory.js';

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getGroupDao: jest.fn(),
  getSystemConfigDao: jest.fn(),
}));
jest.mock('../../src/services/auditService.js', () => ({ recordAuditEvent: jest.fn() }));
jest.mock('../../src/services/plugins/publishers/git.js', () => ({
  ...jest.requireActual('../../src/services/plugins/publishers/git.js'),
  runGitMarketplace: jest.fn(),
}));

const run = jest.mocked(runGitMarketplace);
const app = express();
app.use(
  express.json(),
  (req, _res, next) => {
    Object.assign(req, { user: { isAdmin: req.get('X-Admin') === 'yes' } });
    next();
  },
  requireAdminMiddleware,
);
app.get('/:id', templateRateLimiter, gitMarketplace('read'));
app.put('/:id', templateRateLimiter, gitMarketplace('save'));
app.delete('/:id', templateRateLimiter, gitMarketplace('delete'));
app.post('/:id/publish', templateRateLimiter, gitMarketplace('publish'));
const id = '11111111-1111-4111-8111-111111111111';
const route = '/' + id;
const token = 'fixture-personal-access-token';
const input = {
  repository: 'https://github.com/team/plugins.git',
  branch: 'main',
  username: 'team',
  token,
};
const original = { ...process.env };
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-git-target-'));
  process.env.MCPHUB_DATA_DIR = dir;
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  (getGroupDao as jest.Mock).mockReturnValue({
    findById: async () => ({ id, name: 'Test', skillsDelivery: 'off' }),
    findAll: async () => [{ id, name: 'Test' }],
  });
  (getSystemConfigDao as jest.Mock).mockReturnValue({
    get: async () => ({ install: { baseUrl: 'https://hub.example' } }),
  });
  run.mockReset().mockResolvedValue('');
});
afterEach(() => {
  process.env = { ...original };
  fs.rmSync(dir, { recursive: true, force: true });
});
it('denies non-admin access and never passes unvalidated targets to Git', async () => {
  await request(app).put(route).send(input).expect(403);
  await request(app).get(route).expect(403);
  await request(app)
    .post(route + '/publish')
    .expect(403);
  await request(app).delete(route).expect(403);
  await request(app)
    .put(route)
    .set('X-Admin', 'yes')
    .send({ ...input, repository: 'https://user:key@example.com/a/b' })
    .expect(400);
  expect(run).not.toHaveBeenCalled();
});
it('encrypts the token, publishes only the saved target, detects stale revisions and forgets credentials', async () => {
  const admin = request.agent(app).set('X-Admin', 'yes');
  const saved = await admin.put(route).send(input).expect(200);
  expect(saved.text).not.toContain(token);
  const { revision } = saved.body.data;
  const file = path.join(dir, 'git-marketplaces', id + '.json');
  expect(fs.readFileSync(file, 'utf8')).not.toContain(token);
  expect((await admin.get(route).expect(200)).body.data).toEqual(saved.body.data);
  await admin
    .put(route)
    .send({ ...input, repository: 'https://example.com/a/b', revision, token: '' })
    .expect(400);
  run.mockResolvedValue('a'.repeat(40));
  const result = await admin
    .post(route + '/publish')
    .send({ revision, repository: 'https://example.com/a/b' })
    .expect(200);
  expect(run).toHaveBeenLastCalledWith(
    expect.objectContaining({ repository: input.repository }),
    token,
    expect.any(Map),
    { proxy: 'server' },
  );
  const files = run.mock.calls.at(-1)![2]!;
  expect(files.has('.agents/plugins/marketplace.json')).toBe(true);
  expect(files.has('.claude-plugin/marketplace.json')).toBe(true);
  expect(Buffer.concat([...files.values()]).toString()).not.toContain(token);
  expect(result.body.data.commit).toBe('a'.repeat(40));
  await admin
    .post(route + '/publish')
    .send({ revision })
    .expect(409);
  await admin.delete(route).send({ revision: result.body.data.revision }).expect(200);
  expect(fs.existsSync(file)).toBe(false);
  expect((await admin.get(route)).body.data).toBeNull();
});
it('does not expose remote errors or replace settings on failed saves', async () => {
  const admin = request.agent(app).set('X-Admin', 'yes');
  run.mockRejectedValue(new Error('git: ' + token));
  const response = await admin.put(route).send(input).expect(500);
  expect(response.text).not.toContain(token);
  expect((await admin.get(route)).body.data).toBeNull();
});

it('leaves the target and remote unchanged when auditing fails', async () => {
  const admin = request.agent(app).set('X-Admin', 'yes');
  const failAudit = () =>
    jest.mocked(recordAuditEvent).mockRejectedValueOnce(new Error('audit failed'));
  failAudit();
  await admin.put(route).send(input).expect(500);
  expect((await admin.get(route)).body.data).toBeNull();

  const saved = (await admin.put(route).send(input).expect(200)).body.data;
  const { revision } = saved;
  run.mockClear();
  failAudit();
  await admin
    .post(route + '/publish')
    .send({ revision })
    .expect(500);
  expect(run).not.toHaveBeenCalled();
  failAudit();
  await admin.delete(route).send({ revision }).expect(500);
  expect((await admin.get(route)).body.data).toEqual(saved);
  run.mockResolvedValue('b'.repeat(40));
  await admin
    .post(route + '/publish')
    .send({ revision })
    .expect(200);
});

it('distinguishes branchExists from stale revision conflicts and supports adoptExisting', async () => {
  const admin = request.agent(app).set('X-Admin', 'yes');
  run.mockRejectedValueOnce(new GitBranchExists());
  const conflict = await admin.put(route).send(input).expect(409);
  expect(conflict.body).toEqual({ success: false, code: 'branchExists' });
  expect((await admin.get(route)).body.data).toBeNull();

  const existingCommit = 'c'.repeat(40);
  run.mockResolvedValueOnce(existingCommit);
  const adopted = await admin
    .put(route)
    .send({ ...input, adoptExisting: true })
    .expect(200);
  expect(run).toHaveBeenLastCalledWith(
    expect.objectContaining({ repository: input.repository, branch: input.branch }),
    token,
    undefined,
    { proxy: 'server', adoptExisting: true },
  );
  expect(adopted.body.data.commit).toBe(existingCommit);

  const stale = await admin
    .post(route + '/publish')
    .send({ revision: 'stale' })
    .expect(409);
  expect(stale.body).toEqual({ success: false, code: 'conflict' });
});

it('reuses the saved token when the repository URL is unchanged and token is omitted', async () => {
  const admin = request.agent(app).set('X-Admin', 'yes');
  const saved = await admin.put(route).send(input).expect(200);
  const { revision } = saved.body.data;

  await admin
    .put(route)
    .send({ ...input, username: 'bot-user', branch: 'plugins', revision, token: '' })
    .expect(200);
  expect(run).toHaveBeenLastCalledWith(
    expect.objectContaining({
      repository: input.repository,
      branch: 'plugins',
      username: 'bot-user',
    }),
    token,
    undefined,
    { proxy: 'server' },
  );

  const resaved = (await admin.get(route).expect(200)).body.data;
  await admin
    .put(route)
    .send({ ...input, username: 'bot-user', branch: 'plugins', revision: resaved.revision, token: '   ' })
    .expect(400);

  run.mockResolvedValueOnce('d'.repeat(40));
  const published = await admin
    .post(route + '/publish')
    .send({ revision: resaved.revision })
    .expect(200);
  expect(published.body.data.commit).toBe('d'.repeat(40));
  expect(run).toHaveBeenLastCalledWith(
    expect.objectContaining({
      repository: input.repository,
      branch: 'plugins',
      username: 'bot-user',
    }),
    token,
    expect.any(Map),
    { proxy: 'server' },
  );
});

it('returns specific error codes for missing base URL and disabled bearer auth', async () => {
  const admin = request.agent(app).set('X-Admin', 'yes');
  const saved = await admin.put(route).send(input).expect(200);
  const { revision } = saved.body.data;

  (getSystemConfigDao as jest.Mock).mockReturnValueOnce({
    get: async () => ({ install: {} }),
  });
  const missingUrl = await admin
    .post(route + '/publish')
    .send({ revision })
    .expect(503);
  expect(missingUrl.body).toEqual({ success: false, code: 'marketplaceUrl' });

  (getSystemConfigDao as jest.Mock).mockReturnValueOnce({
    get: async () => ({
      install: { baseUrl: 'https://hub.example' },
      routing: { enableBearerAuth: false },
    }),
  });
  const authDisabled = await admin
    .post(route + '/publish')
    .send({ revision })
    .expect(503);
  expect(authDisabled.body).toEqual({ success: false, code: 'bearerAuthDisabled' });
});

it('rejects path components even when the basename is a valid group UUID', async () => {
  await request(app)
    .get('/..%2F' + id)
    .set('X-Admin', 'yes')
    .expect(404);
});
