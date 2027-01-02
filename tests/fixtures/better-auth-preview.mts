import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import express from 'express';
import request from 'supertest';

// Run outside Jest's SSO bypass, with a local SDK session store and a temporary JSON user DAO.
const root = mkdtempSync(join(tmpdir(), 'mcphub-preview-sso-'));
const settings = join(root, 'settings.json');
delete process.env.JEST_WORKER_ID;
delete process.env.VITEST_WORKER_ID;
Object.assign(process.env, {
  NODE_ENV: 'development',
  MCPHUB_SETTING_PATH: settings,
  USE_DB: 'true',
  DB_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
  BETTER_AUTH_ENABLED: 'true',
  BETTER_AUTH_GOOGLE_ENABLED: 'true',
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
});

try {
  const { auth } = await import('../../src/betterAuth.ts');
  const data = { user: [], session: [] as { expiresAt: Date }[], account: [], verification: [] };
  const local = betterAuth({
    baseURL: 'http://localhost:3000',
    secret: randomUUID(),
    database: memoryAdapter(data),
    emailAndPassword: { enabled: true },
    session: auth.options.session,
  });
  const email = 'admin@example.test';
  const signup = await local.api.signUpEmail({
    body: { name: 'Admin', email, password: randomUUID() },
    asResponse: true,
  });
  assert.equal(signup.status, 200);
  const cookies = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
  const cookie = cookies(signup);
  const { user } = await signup.json();
  const admin = { username: 'admin', isAdmin: true, ssoUserId: user.id, email };
  const fallback = { username: 'other-admin', isAdmin: true, password: randomUUID() };
  const collision = { username: 'collision@example.test', isAdmin: true, password: randomUUID() };
  const initial = JSON.stringify({
    users: [admin, fallback, collision],
    bearerKeys: [],
    systemConfig: { routing: { skipAuth: false } },
  });
  writeFileSync(settings, initial);
  Object.assign(auth.api, { getSession: local.api.getSession });
  const { initMiddlewares } = await import('../../src/middlewares/index.ts');
  const { requireAdminMiddleware } = await import('../../src/utils/requireAdmin.ts');
  const app = express();
  initMiddlewares(app);
  const path = '/api/skills/import/repository/preview';
  app.post(path, requireAdminMiddleware, (_req, res) => res.sendStatus(200));
  app.get('/api/skills', requireAdminMiddleware, (_req, res) => res.sendStatus(200));
  const preview = () => request(app).post(path).set('Cookie', cookie);
  const ordinary = () => request(app).get('/api/skills').set('Cookie', cookie);

  // A valid session just before expiry qualifies for renewal. A normal GET must still renew it.
  data.session[0].expiresAt = new Date(Date.now() + 60000);
  const before = JSON.stringify(data);
  await preview().expect(200);
  assert.ok(JSON.stringify(data) === before, 'preview renewed a valid session');
  await ordinary().expect(200);
  assert.ok(data.session[0].expiresAt.getTime() > Date.now() + 60000);

  data.session[0].expiresAt = new Date(Date.now() - 60000);
  await preview().expect(401);
  assert.equal(data.session.length, 1, 'preview deleted the expired session');
  assert.equal(readFileSync(settings, 'utf8'), initial);
  await ordinary().expect(401);
  assert.equal(data.session.length, 0);

  // A valid SSO identity with no local binding must not fall through to a different admin.
  const other = await local.api.signUpEmail({
    body: { name: 'Other', email: 'other@example.test', password: randomUUID() },
    asResponse: true,
  });
  const { signDashboardToken } = await import('../../src/utils/userSession.ts');
  assert.equal(other.status, 200);
  const token = signDashboardToken(fallback);
  await request(app)
    .post(path)
    .set('Cookie', cookies(other))
    .set('x-auth-token', token)
    .expect(403);

  // A rejected mapping cannot adopt a local account or suppress an independent dashboard login.
  const rejected = await local.api.signUpEmail({
    body: { name: 'Collision', email: collision.username, password: randomUUID() },
    asResponse: true,
  });
  assert.equal(rejected.status, 200);
  await request(app).post(path).set('Cookie', cookies(rejected)).expect(401);
  await request(app)
    .post(path)
    .set('Cookie', cookies(rejected))
    .set('x-auth-token', token)
    .expect(200);
  assert.equal(readFileSync(settings, 'utf8'), initial);
  console.log('Preview leaves valid and expired sessions unchanged. Normal GET maintains them.');
} finally {
  rmSync(root, { recursive: true, force: true });
}
