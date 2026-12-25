jest.mock('openid-client', () => ({}));

const recordedAudits: any[] = [];
let auditEnabled = true;
let failAuditInsert = false;
let currentRunner: any = null;

jest.mock('../../src/db/connection.js', () => ({
  ...jest.requireActual('../../src/db/connection.js'),
  isDatabaseInitialized: () => auditEnabled,
  getAppDataSource: () => ({
    createQueryRunner: () => {
      // Audit rows are the only database state here, so a rollback restores them.
      let saved: any[] = [];
      const runner: any = {
        isTransactionActive: false,
        isReleased: false,
        committed: false,
        rolledBack: false,
        manager: { transaction: (work: () => Promise<unknown>) => work() },
        connect: jest.fn(async () => undefined),
        startTransaction: jest.fn(async () => {
          runner.isTransactionActive = true;
          saved = [...recordedAudits];
        }),
        commitTransaction: jest.fn(async () => {
          runner.committed = true;
          runner.isTransactionActive = false;
        }),
        rollbackTransaction: jest.fn(async () => {
          if (!runner.isTransactionActive) return;
          runner.rolledBack = true;
          runner.isTransactionActive = false;
          recordedAudits.splice(0, recordedAudits.length, ...saved);
        }),
        release: jest.fn(async () => {
          runner.isReleased = true;
        }),
        query: jest.fn(async () => []),
      };
      currentRunner = runner;
      return runner;
    },
  }),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  ...jest.requireActual('../../src/dao/DaoFactory.js'),
  isAuditLoggingEnabled: () => auditEnabled,
  getAuditDao: () => ({
    create: async (event: any) => {
      if (failAuditInsert) throw new Error('simulated audit insert failure');
      const row = { id: String(recordedAudits.length + 1), occurredAt: new Date(), ...event };
      recordedAudits.push(row);
      return row;
    },
  }),
}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  deleteHostedSkill,
  importHostedSkill,
  restoreHostedSkillRevision,
  uploadSkillDirectory,
} from '../../src/controllers/hostedSkillController.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { replicaConfiguration } from '../../src/middlewares/replicaConfig.js';
import { UserContextService } from '../../src/services/userContextService.js';

const users: Record<string, { username: string; password: string; isAdmin: boolean }> = {
  admin: { username: 'admin', password: 'unused', isAdmin: true },
  alice: { username: 'alice', password: 'unused', isAdmin: false },
};
const syncKey = { id: 'sync-key-id', name: 'sync@laptop' };

const app = express();
app.use(express.json());
app.use('/api', (req, _res, next) => {
  const user = users[req.get('X-Test-User') || 'admin'];
  Object.assign(req, { user, authVia: 'jwt' });
  if (req.get('X-Test-Bearer') === 'yes')
    Object.assign(req, { authVia: 'bearer', bearerKey: syncKey });
  UserContextService.getInstance().runWithContext(() => next(), user);
});
app.use('/api', replicaConfiguration);
app.post('/api/skills', uploadSkillDirectory, importHostedSkill);
app.delete('/api/skills/:id', deleteHostedSkill);
app.post('/api/skills/:id/revisions/:revision/restore', restoreHostedSkillRevision);

const manifest = (description: string, name = 'team-guide') =>
  Buffer.from(`---\nname: ${name}\ndescription: ${description}\n---\nBody: ${description}\n`);
const upload = (
  description: string,
  {
    user = 'admin',
    bearer = false,
    expectedVersion,
  }: { user?: string; bearer?: boolean; expectedVersion?: string } = {},
) => {
  const req = request(app)
    .post('/api/skills')
    .set('X-Test-User', user)
    .set(bearer ? { 'X-Test-Bearer': 'yes' } : {});
  if (expectedVersion !== undefined) req.field('expectedVersion', expectedVersion);
  return req.attach(
    'directory',
    Buffer.from(
      JSON.stringify({
        directory: 'team-guide',
        files: [{ path: 'SKILL.md', base64: manifest(description).toString('base64') }],
      }),
    ),
    'skill.json',
  );
};
const restore = (id: string, revision: number, user = 'admin') =>
  request(app)
    .post(`/api/skills/${id}/revisions/${revision}/restore`)
    .set('X-Test-User', user)
    .send({});

let directory: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;
const catalogPath = () => path.join(directory, 'data', 'skills');
const liveManifest = () => fs.readFileSync(path.join(catalogPath(), 'team-guide', 'SKILL.md'));
const events = () =>
  recordedAudits.map(
    ({ action, targetType, targetId, actorUsername, actorVia, actorKeyId, detail }) => ({
      action,
      targetType,
      targetId,
      actorUsername,
      actorVia,
      actorKeyId,
      detail,
    }),
  );

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-skill-audit-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  fs.writeFileSync(
    process.env.MCPHUB_SETTING_PATH,
    JSON.stringify({
      mcpServers: {},
      users: Object.values(users),
      groups: [],
      systemConfig: { install: { allowUserSkillImport: true } },
    }),
  );
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
});
afterAll(() => {
  fs.rmSync(directory, { recursive: true, force: true });
  if (previousPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = previousPath;
});
beforeEach(() => {
  jest.spyOn(process, 'cwd').mockReturnValue(directory);
  recordedAudits.length = 0;
  auditEnabled = true;
  failAuditInsert = false;
  currentRunner = null;
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(path.join(directory, 'data'), { recursive: true, force: true });
});

it('records create, replace, restore, and delete as skill audit events', async () => {
  const v1 = (await upload('v1').expect(201)).body.data;
  expect(currentRunner.committed).toBe(true);
  await upload('v2', { bearer: true }).expect(200);
  await upload('v2').expect(200); // identical content: no change, no event
  await restore(v1.id, 1).expect(200);
  await restore(v1.id, 1).expect(200); // already live: no change, no event
  await request(app).delete(`/api/skills/${v1.id}`).expect(200);

  const skill = { targetType: 'skill', targetId: v1.id, actorUsername: 'admin' };
  expect(events()).toEqual([
    {
      ...skill,
      action: 'skill.create',
      actorVia: 'jwt',
      actorKeyId: null,
      detail: { skillName: 'team-guide' },
    },
    {
      ...skill,
      action: 'skill.replace',
      actorVia: 'bearer',
      actorKeyId: syncKey.id,
      detail: { skillName: 'team-guide' },
    },
    {
      ...skill,
      action: 'skill.restore',
      actorVia: 'jwt',
      actorKeyId: null,
      detail: { skillName: 'team-guide', restoredFrom: 1 },
    },
    {
      ...skill,
      action: 'skill.delete',
      actorVia: 'jwt',
      actorKeyId: null,
      detail: { skillName: 'team-guide' },
    },
  ]);
});

it('leaves the Skill unchanged when the audit event cannot be written', async () => {
  const v1 = (await upload('v1').expect(201)).body.data;
  await upload('v2').expect(200);
  failAuditInsert = true;

  await upload('v3').expect(500);
  expect(currentRunner.rolledBack).toBe(true);
  expect(liveManifest()).toEqual(manifest('v2'));
  await restore(v1.id, 1).expect(500);
  expect(liveManifest()).toEqual(manifest('v2'));
  await request(app).delete(`/api/skills/${v1.id}`).expect(500);
  expect(liveManifest()).toEqual(manifest('v2'));
  expect(fs.readdirSync(path.join(catalogPath(), '.revisions', v1.id))).toEqual(['1']);

  fs.rmSync(path.join(directory, 'data'), { recursive: true, force: true });
  await upload('new').expect(500);
  expect(fs.existsSync(path.join(catalogPath(), 'team-guide'))).toBe(false);
  expect(recordedAudits.map(({ action }) => action)).toEqual(['skill.create', 'skill.replace']);
});

it('leaves the Skill unchanged when the group lookup of a restore fails', async () => {
  const v1 = (await upload('v1', { user: 'alice' }).expect(201)).body.data;
  await upload('v2', { user: 'alice' }).expect(200);
  recordedAudits.length = 0;
  // Only a non-admin owner needs the groups they can see for the response.
  const lookup = jest
    .spyOn(JsonFileDaoFactory.getInstance().getGroupDao(), 'findAll')
    .mockRejectedValue(new Error('simulated group lookup failure'));

  await restore(v1.id, 1, 'alice').expect(500);
  expect(lookup).toHaveBeenCalled();
  expect(currentRunner.rolledBack).toBe(true);
  // No restore without its event: the live revision and the history are as before.
  expect(recordedAudits).toEqual([]);
  expect(liveManifest()).toEqual(manifest('v2'));
  expect(fs.readdirSync(path.join(catalogPath(), '.revisions', v1.id))).toEqual(['1']);

  lookup.mockRestore();
  await restore(v1.id, 1, 'alice').expect(200);
  expect(liveManifest()).toEqual(manifest('v1'));
  expect(recordedAudits.map(({ action, actorUsername }) => [action, actorUsername])).toEqual([
    ['skill.restore', 'alice'],
  ]);
});

it('keeps the delete event when the history cannot be cleaned up', async () => {
  const v1 = (await upload('v1').expect(201)).body.data;
  await upload('v2').expect(200);
  recordedAudits.length = 0;
  const revisionsRoot = path.join(catalogPath(), '.revisions');
  const remove = fs.rmSync.bind(fs);
  // The Skill is already gone when the emptied history directory fails to go.
  jest.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    if (String(target) === revisionsRoot) throw new Error('simulated cleanup failure');
    return remove(target, options);
  });

  await request(app).delete(`/api/skills/${v1.id}`).expect(200);
  expect(currentRunner.committed).toBe(true);
  expect(fs.existsSync(path.join(catalogPath(), 'team-guide'))).toBe(false);
  expect(recordedAudits.map(({ action, targetId }) => [action, targetId])).toEqual([
    ['skill.delete', v1.id],
  ]);
});

it('rolls back the audit event when the filesystem change is refused', async () => {
  const v1 = (await upload('v1').expect(201)).body.data;
  await upload('v2').expect(200);
  recordedAudits.length = 0;

  const stale = await upload('v3', { expectedVersion: v1.version }).expect(409);
  expect(stale.body.code).toBe('SKILL_VERSION_CONFLICT');
  expect(currentRunner.rolledBack).toBe(true);
  const taken = await upload('v4', { user: 'alice' }).expect(409);
  expect(taken.body.code).toBe('SKILL_NAME_CONFLICT');
  await restore(v1.id, 7).expect(404);

  expect(recordedAudits).toEqual([]);
  expect(liveManifest()).toEqual(manifest('v2'));
});

it('serializes concurrent writes so each event matches its change', async () => {
  const v1 = (await upload('v1').expect(201)).body.data;
  const responses = await Promise.all(['a', 'b', 'c'].map((name) => upload(`v-${name}`)));
  expect(responses.map(({ status }) => status)).toEqual([200, 200, 200]);
  expect(recordedAudits.map(({ action, targetId }) => [action, targetId])).toEqual([
    ['skill.create', v1.id],
    ['skill.replace', v1.id],
    ['skill.replace', v1.id],
    ['skill.replace', v1.id],
  ]);
  expect(fs.readdirSync(path.join(catalogPath(), '.revisions', v1.id)).sort()).toEqual([
    '1',
    '2',
    '3',
  ]);
});

it('opens no transaction and records nothing without audit logging', async () => {
  auditEnabled = false;
  const v1 = (await upload('v1').expect(201)).body.data;
  await upload('v2').expect(200);
  await restore(v1.id, 1).expect(200);
  await request(app).delete(`/api/skills/${v1.id}`).expect(200);
  expect(currentRunner).toBeNull();
  expect(recordedAudits).toEqual([]);
});
