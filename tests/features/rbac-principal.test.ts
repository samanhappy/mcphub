import express from 'express';
import rateLimit from 'express-rate-limit';
import request from 'supertest';

const runnerState = {
  dataSourceCalls: 0,
  lockQueries: 0,
  failQuery: false,
  /** The scoped data source throws when the ambient transaction was aborted. */
  throwOnDataSource: false,
  handlerRan: false,
  /** Ordered trace of the state-row lock, the shared handler and the assignment. */
  events: [] as string[],
  /** Every role read that carries an explicit executor, in order. */
  executorReads: [] as Array<{ username?: string; userId?: string }>,
  /** Id the request identity carries, so a caller re-check cannot pass for a target read. */
  callerId: null as string | null,
  /** Ids the shared handler has created, so a POST target only resolves after it ran. */
  userIds: {} as Record<string, string>,
  assignRoleCalls: [] as Array<{
    userId: unknown;
    roleId: unknown;
    actorUserId?: string | null;
    handlerRan: boolean;
  }>,
  assignRoleError: null as unknown,
  assignRoleResult: { roleSlug: 'auditor', roleIsBuiltin: false } as {
    roleSlug: string | null;
    roleIsBuiltin: boolean;
  },
};

const ambientRunner = {
  isTransactionActive: true,
  manager: {},
  query: async () => {
    if (runnerState.failQuery) {
      throw new Error('database down');
    }
    runnerState.lockQueries += 1;
    runnerState.events.push('state-lock');
    return [{ id: 1 }];
  },
};

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () => {
    runnerState.dataSourceCalls += 1;
    if (runnerState.throwOnDataSource) {
      throw new Error('Transaction is aborted');
    }
    return ambientRunner;
  },
  isDatabaseInitialized: () => true,
}));

import {
  EE_RBAC_MEMO_KEY,
  EeRbacError,
  createRbacPrincipalMiddleware,
  type EePrincipalRole,
  type EeRbacRuntime,
} from '../../src/features/rbac/index.js';
import { databaseTransaction } from '../../src/db/transactionContext.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { UserContextService } from '../../src/services/userContextService.js';

const USER_ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const USER_BOB_ID = '22222222-2222-4222-8222-222222222222';

const administratorRole = (): EePrincipalRole => ({
  activated: true,
  roleId: '00000000-0000-4000-9000-000000000001',
  roleSlug: 'administrator',
  roleName: 'Administrator',
  isBuiltin: true,
  permissions: [],
});

const userRole = (): EePrincipalRole => ({
  activated: true,
  roleId: '00000000-0000-4000-9000-000000000002',
  roleSlug: 'user',
  roleName: 'User',
  isBuiltin: true,
  permissions: ['server.list'],
});

interface RuntimeOptions {
  role?: EePrincipalRole | null;
  /** Role of the user a `PUT /users/:username` payload targets. */
  targetRole?: EePrincipalRole | null;
  /** Username the payload-target read must name; defaults to `bob`. */
  targetUsername?: string;
  throws?: boolean;
  targetThrows?: boolean;
  lastAdministrator?: boolean;
  userIdByUsername?: Record<string, string>;
  /** Built-in Administrator row a system bearer key resolves through. */
  administratorRoleRow?: Record<string, unknown> | null;
  administratorRoleThrows?: boolean;
  /** Role the caller's in-lock re-validation reads; defaults to `role`. */
  actorRoleAfterLock?: EePrincipalRole | null;
  /** Disabled flag the caller's in-lock re-validation reads. */
  actorDisabledAfterLock?: boolean;
  actorThrows?: boolean;
  actorAccountThrows?: boolean;
  actorAccountGone?: boolean;
}

const buildRuntime = (options: RuntimeOptions = {}): EeRbacRuntime => {
  const runtime = {
    repository: {
      // The invariants read the payload target through an explicit executor;
      // the caller's own resolution passes none.
      resolvePrincipalRole: async (
        identity: { userId?: string; username?: string },
        executor?: unknown,
      ) => {
        const isTarget = executor !== undefined;
        if (isTarget) {
          runnerState.executorReads.push({ username: identity.username, userId: identity.userId });
        }
        if (isTarget && identity.username === undefined) {
          // The role write re-validates the caller inside the state lock and
          // resolves it by id alone, a shape no payload-target read uses. The id
          // must be the caller's own, so a target read that leaked an id cannot
          // pass for the re-check.
          if (runnerState.callerId !== null && identity.userId !== runnerState.callerId) {
            throw new Error(
              `caller re-check resolved '${identity.userId}', expected '${runnerState.callerId}'`,
            );
          }
          runnerState.events.push('actor-recheck');
          if (options.actorThrows) {
            throw new Error('database down');
          }
          return options.actorRoleAfterLock === undefined
            ? (options.role ?? null)
            : options.actorRoleAfterLock;
        }
        if (isTarget) {
          // Reading the caller's own role here would make every promotion check
          // trivially pass, so the target read must name the payload's user and
          // must not carry the caller's id: `resolvePrincipalRole` prefers
          // `userId` over `username`, so a leaked id resolves the caller again
          // while the username still looks correct.
          const expected = options.targetUsername ?? 'bob';
          if (identity.username !== expected || identity.userId !== undefined) {
            throw new Error(
              `target read named '${identity.username}' with id '${identity.userId}', ` +
                `expected '${expected}' with no id`,
            );
          }
          if (options.targetThrows) {
            throw new Error('database down');
          }
        }
        if (!isTarget && options.throws) {
          throw new Error('database down');
        }
        return (isTarget ? options.targetRole : options.role) ?? null;
      },
      findUserIdByUsername: async (username: string) =>
        runnerState.userIds[username] ?? options.userIdByUsername?.[username] ?? null,
      getUserById: async (userId: string) => {
        if (options.actorAccountThrows) {
          throw new Error('database down');
        }
        if (options.actorAccountGone) {
          return null;
        }
        return { id: userId, username: 'bob', disabled: options.actorDisabledAfterLock ?? false };
      },
      getRoleBySlug: async (slug: string) => {
        if (options.administratorRoleThrows) {
          throw new Error('database down');
        }
        if (slug !== 'administrator') {
          return null;
        }
        if (options.administratorRoleRow === null) {
          return null;
        }
        return (
          options.administratorRoleRow ?? {
            id: '00000000-0000-4000-9000-000000000001',
            slug: 'administrator',
            name: 'Administrator',
            description: null,
            isBuiltin: true,
            permissions: ['server.list', 'settings.read'],
            createdBy: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          }
        );
      },
    },
    service: {
      assertNotLastAdministrator: async () => {
        if (options.lastAdministrator === false) {
          return;
        }
        throw new EeRbacError(
          409,
          'last-administrator',
          'Refusing to disable or delete the last enabled Administrator',
        );
      },
      assignRole: async (
        userId: unknown,
        roleId: unknown,
        audit: { actorUserId?: string | null } = {},
      ) => {
        runnerState.events.push('assign');
        runnerState.assignRoleCalls.push({
          userId,
          roleId,
          actorUserId: audit.actorUserId,
          handlerRan: runnerState.handlerRan,
        });
        if (runnerState.assignRoleError) {
          throw runnerState.assignRoleError;
        }
        return runnerState.assignRoleResult as never;
      },
    },
  };
  return runtime as unknown as EeRbacRuntime;
};

const ADMIN_USERNAME_MAP = { admin: USER_ADMIN_ID };

const buildApp = (
  runtime: EeRbacRuntime | null,
  identity: {
    user?: Record<string, unknown> | null;
    authVia?: string;
    bearerKey?: { kind: string };
    ambientTransaction?: boolean;
  } = {},
  handler?: (req: express.Request, res: express.Response) => void,
) => {
  const app = express();
  app.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
  app.use(express.json());
  app.use((req, _res, next) => {
    RequestContextService.getInstance().setRequestContext(req);
    if (identity.user !== null) {
      (req as any).user = identity.user ?? {
        id: USER_BOB_ID,
        username: 'bob',
        isAdmin: true,
        userGroups: [],
      };
    }
    runnerState.callerId = ((req as any).user?.id as string | undefined) ?? null;
    (req as any).authVia = identity.authVia ?? 'jwt';
    if (identity.bearerKey) {
      (req as any).bearerKey = identity.bearerKey;
    }
    if (identity.ambientTransaction === false) {
      next();
      return;
    }
    databaseTransaction.run(ambientRunner as any, () => next());
  });
  app.use(createRbacPrincipalMiddleware({ getRuntime: () => runtime }));
  app.all('*', (req, res) => {
    runnerState.handlerRan = true;
    runnerState.events.push('handler');
    if (handler) {
      handler(req, res);
      return;
    }
    res.json({
      ok: true,
      isAdmin: (req as any).user?.isAdmin ?? null,
      ambientIsAdmin: UserContextService.getInstance().getCurrentUser()?.isAdmin ?? null,
      memo: RequestContextService.getInstance().getAuthorizationMemo()?.get(EE_RBAC_MEMO_KEY)
        ?? null,
      body: (req as any).body ?? null,
    });
  });
  return app;
};

beforeEach(() => {
  runnerState.dataSourceCalls = 0;
  runnerState.lockQueries = 0;
  runnerState.failQuery = false;
  runnerState.throwOnDataSource = false;
  runnerState.handlerRan = false;
  runnerState.events = [];
  runnerState.executorReads = [];
  runnerState.callerId = null;
  runnerState.userIds = {};
  runnerState.assignRoleCalls = [];
  runnerState.assignRoleError = null;
  runnerState.assignRoleResult = { roleSlug: 'auditor', roleIsBuiltin: false };
  UserContextService.getInstance().clearCurrentUser();
});

describe('RBAC principal middleware', () => {
  it('is a no-op when the runtime is unavailable', async () => {
    const response = await request(buildApp(null)).get('/servers');
    expect(response.status).toBe(200);
    expect(response.body.isAdmin).toBe(true);
  });

  it('is a no-op when the request carries no principal', async () => {
    const app = buildApp(buildRuntime({ role: userRole() }), { user: null });
    const response = await request(app).get('/servers');
    expect(response.status).toBe(200);
    expect(response.body.isAdmin).toBeNull();
  });

  it('fails closed when the role cannot be resolved', async () => {
    const app = buildApp(buildRuntime({ throws: true }));
    const response = await request(app).get('/servers');
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('authorization-unavailable');
  });

  it('fails closed when no version marker row exists', async () => {
    const app = buildApp(buildRuntime({ role: null }));
    const response = await request(app).get('/servers');
    expect(response.status).toBe(403);
  });

  it('fails closed when the state row reports an unactivated model', async () => {
    // Startup activates the model and nothing can turn it off, so `false` is an
    // invalid state. Falling through would hand every management action back to
    // the Community evaluator.
    const role = { ...userRole(), activated: false };
    const response = await request(buildApp(buildRuntime({ role }))).get('/servers');
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('authorization-unavailable');
  });

  it('derives isAdmin from the assigned role and refreshes the ambient user', async () => {
    const response = await request(buildApp(buildRuntime({ role: userRole() }))).get('/servers');
    expect(response.status).toBe(200);
    expect(response.body.isAdmin).toBe(false);
    expect(response.body.ambientIsAdmin).toBe(false);
  });

  it('keeps isAdmin true for the protected Administrator role', async () => {
    const app = buildApp(buildRuntime({ role: administratorRole() }), {
      user: { id: USER_ADMIN_ID, username: 'admin', isAdmin: false, userGroups: [] },
    });
    const response = await request(app).get('/servers');
    expect(response.body.isAdmin).toBe(true);
  });

  it('seeds the per-request memo so synchronous PEPs can decide', async () => {
    const response = await request(buildApp(buildRuntime({ role: userRole() }))).get('/servers');
    expect(response.body.memo).toMatchObject({ roleSlug: 'user', activated: true });
  });

  it('preserves the synthetic skip-auth administrator', async () => {
    const app = buildApp(buildRuntime({ role: userRole() }), {
      user: { username: 'guest', isAdmin: true, credentialEligible: false },
      authVia: 'skip-auth',
    });
    const response = await request(app).get('/servers');
    expect(response.body.isAdmin).toBe(true);
    // A skip-auth deployment has no authentication at all, so it is seeded as an
    // Administrator principal without consulting the role tables.
    expect(response.body.memo).toMatchObject({ roleSlug: 'administrator', roleId: null });
  });

  it('resolves a system bearer key through the protected Administrator role', async () => {
    const app = buildApp(buildRuntime({ role: userRole() }), {
      user: { username: 'system', isAdmin: true, credentialEligible: false },
      authVia: 'bearer',
      bearerKey: { kind: 'system' },
    });
    const response = await request(app).get('/servers');
    expect(response.body.isAdmin).toBe(true);
    // The authority comes from a real role row rather than a synthesized claim
    // with no role id and an empty permission list.
    expect(response.body.memo).toMatchObject({
      roleId: '00000000-0000-4000-9000-000000000001',
      roleSlug: 'administrator',
      isBuiltin: true,
    });
    expect(response.body.memo.permissions).toEqual(['server.list', 'settings.read']);
  });

  it('fails closed when a system key cannot resolve the Administrator role', async () => {
    const app = buildApp(buildRuntime({ role: userRole(), administratorRoleRow: null }), {
      user: { username: 'system', isAdmin: true, credentialEligible: false },
      authVia: 'bearer',
      bearerKey: { kind: 'system' },
    });
    const response = await request(app).get('/servers');
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('authorization-unavailable');
  });

  it('fails closed when the Administrator role lookup throws', async () => {
    const app = buildApp(buildRuntime({ role: userRole(), administratorRoleThrows: true }), {
      user: { username: 'system', isAdmin: true, credentialEligible: false },
      authVia: 'bearer',
      bearerKey: { kind: 'system' },
    });
    const response = await request(app).get('/servers');
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('authorization-unavailable');
  });

  it('refuses an Administrator row that is no longer marked built in', async () => {
    const app = buildApp(
      buildRuntime({
        role: userRole(),
        administratorRoleRow: {
          id: '00000000-0000-4000-9000-000000000001',
          slug: 'administrator',
          name: 'Administrator',
          description: null,
          isBuiltin: false,
          permissions: [],
          createdBy: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      }),
      {
        user: { username: 'system', isAdmin: true, credentialEligible: false },
        authVia: 'bearer',
        bearerKey: { kind: 'system' },
      },
    );
    const response = await request(app).get('/servers');
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('authorization-unavailable');
  });

  it('derives a user bearer key from its owner role', async () => {
    const app = buildApp(buildRuntime({ role: userRole() }), {
      user: { username: 'bob', isAdmin: true, credentialEligible: false },
      authVia: 'bearer',
      bearerKey: { kind: 'user' },
    });
    const response = await request(app).get('/servers');
    expect(response.body.isAdmin).toBe(false);
  });

  it('never promotes an unclassifiable bearer request to an operator', async () => {
    const app = buildApp(buildRuntime({ role: userRole() }), {
      user: { username: 'bob', isAdmin: true, credentialEligible: false },
      authVia: 'bearer',
    });
    const response = await request(app).get('/servers');
    expect(response.status).toBe(200);
    expect(response.body.isAdmin).toBe(false);
    expect(response.body.memo).toMatchObject({ roleSlug: 'user' });
  });

  describe('management invariants', () => {
    it('rejects an isAdmin write when creating a user', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }));
      const response = await request(app).post('/users').send({ username: 'x', isAdmin: true });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('is-admin-read-only');
    });

    it('allows creating a user whose submitted isAdmin matches the derived value', async () => {
      // AddUserForm always submits the whole form, including `isAdmin: false`.
      // A user being created has no role yet, so it derives to false.
      const app = buildApp(buildRuntime({ role: administratorRole() }));
      const response = await request(app).post('/users').send({ username: 'x', isAdmin: false });
      expect(response.status).toBe(200);
    });

    it('rejects an isAdmin write when updating a user', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole(), targetRole: administratorRole() }),
      );
      const response = await request(app).put('/users/bob').send({ isAdmin: false });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('is-admin-read-only');
    });

    it('rejects promoting a user who holds no Administrator role', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole(), targetRole: userRole() }));
      const response = await request(app).put('/users/bob').send({ isAdmin: true });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('is-admin-read-only');
    });

    it('allows an edit that submits the isAdmin the target already derives', async () => {
      // EditUserForm always submits `isAdmin`, even for an email-only edit, so
      // a matching value must not be refused.
      const app = buildApp(buildRuntime({ role: administratorRole(), targetRole: userRole() }));
      const response = await request(app)
        .put('/users/bob')
        .send({ email: 'bob@example.com', isAdmin: false });
      expect(response.status).toBe(200);
    });

    it('drops a matching isAdmin so the shared handler never writes the column', async () => {
      // The derived value is read without a row lock, so a role change landing
      // between that read and the handler's write could leave the column
      // disagreeing with the role. Removing the field closes the race.
      const app = buildApp(buildRuntime({ role: administratorRole(), targetRole: userRole() }));
      const response = await request(app)
        .put('/users/bob')
        .send({ email: 'bob@example.com', isAdmin: false });
      expect(response.status).toBe(200);
      expect(response.body.body).toEqual({ email: 'bob@example.com' });
    });

    it('drops a matching isAdmin when creating a user', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }));
      const response = await request(app)
        .post('/users')
        .send({ username: 'x', isAdmin: false });
      expect(response.status).toBe(200);
      expect(response.body.body).toEqual({ username: 'x' });
    });

    it('derives isAdmin from the payload target, never from the caller', async () => {
      // The caller is `admin` and the payload targets `carol`. Resolving the
      // caller's own role — by username or by leaking the caller's id — would
      // derive `true`, and the matching-value check would then refuse a
      // legitimate no-op; the stub throws on any such read, so this fails closed
      // with 403.
      const app = buildApp(
        buildRuntime({
          role: administratorRole(),
          targetRole: userRole(),
          targetUsername: 'carol',
        }),
        { user: { id: USER_ADMIN_ID, username: 'admin', isAdmin: true, userGroups: [] } },
      );
      const response = await request(app)
        .put('/users/carol')
        .send({ email: 'carol@example.com', isAdmin: false });
      expect(response.status).toBe(200);
      expect(runnerState.executorReads).toEqual([{ username: 'carol', userId: undefined }]);
    });

    it('refuses a malformed username encoding instead of hanging the request', async () => {
      // `decodeURIComponent('%')` throws, and Express 4 does not catch a
      // rejected async middleware, so the request would never be answered.
      const app = buildApp(buildRuntime({ role: administratorRole(), targetRole: userRole() }));
      const response = await request(app).put('/users/%').send({ isAdmin: false });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid-username');
    });

    it('refuses a malformed username encoding on a delete too', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }));
      const response = await request(app).delete('/users/%');
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid-username');
      expect(runnerState.lockQueries).toBe(0);
    });

    it('fails closed when the target role cannot be read', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole(), targetThrows: true }));
      const response = await request(app).put('/users/bob').send({ isAdmin: false });
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('authorization-unavailable');
    });

    it('leaves a non-boolean isAdmin to the shared controller validation', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole(), targetRole: userRole() }));
      const response = await request(app).put('/users/bob').send({ isAdmin: 'yes' });
      expect(response.status).toBe(200);
    });

    it('allows a user update that does not touch isAdmin', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }));
      const response = await request(app).put('/users/bob').send({ email: 'bob@example.com' });
      expect(response.status).toBe(200);
    });

    it('refuses to delete the last enabled Administrator', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: ADMIN_USERNAME_MAP }),
      );
      const response = await request(app).delete('/users/admin');
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('last-administrator');
      expect(runnerState.lockQueries).toBe(1);
    });

    it('refuses to disable the last enabled Administrator', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: ADMIN_USERNAME_MAP }),
      );
      const response = await request(app).put('/users/admin').send({ disabled: true });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('last-administrator');
    });

    it('allows deleting an Administrator while another survives', async () => {
      const app = buildApp(
        buildRuntime({
          role: administratorRole(),
          lastAdministrator: false,
          userIdByUsername: ADMIN_USERNAME_MAP,
        }),
      );
      const response = await request(app).delete('/users/admin');
      expect(response.status).toBe(200);
      expect(runnerState.lockQueries).toBe(1);
      // The guard must never open a connection of its own: a dedicated runner
      // would release the state-row lock before the shared handler commits.
      expect(runnerState.dataSourceCalls).toBe(1);
    });

    it('fails closed when the request is not inside a transaction', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: ADMIN_USERNAME_MAP }),
        { ambientTransaction: false },
      );
      const response = await request(app).delete('/users/admin');
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('authorization-unavailable');
      expect(runnerState.lockQueries).toBe(0);
    });

    it('lets the shared handler answer for an unknown username', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }));
      const response = await request(app).delete('/users/ghost');
      expect(response.status).toBe(200);
    });

    it('fails closed when the guard cannot reach the database', async () => {
      runnerState.failQuery = true;
      const app = buildApp(buildRuntime({ role: administratorRole() }));
      const response = await request(app).delete('/users/admin');
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('authorization-unavailable');
    });

    it('does not touch unrelated management routes', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }));
      const response = await request(app).post('/servers').send({ name: 's1' });
      expect(response.status).toBe(200);
      expect(runnerState.dataSourceCalls).toBe(0);
    });

    it('treats a protected synthetic identity as an operator authority', async () => {
      const app = buildApp(
        buildRuntime({ role: userRole(), lastAdministrator: false }),
        {
          user: { username: 'guest', isAdmin: true, credentialEligible: false },
          authVia: 'skip-auth',
        },
      );
      const response = await request(app).get('/servers');
      expect(response.status).toBe(200);
      expect(response.body.isAdmin).toBe(true);
      expect(response.body.memo).toMatchObject({ roleSlug: 'administrator', activated: true });
    });

    it('lets a protected synthetic identity reduce an Administrator', async () => {
      const app = buildApp(
        buildRuntime({
          role: userRole(),
          lastAdministrator: false,
          userIdByUsername: ADMIN_USERNAME_MAP,
        }),
        {
          user: { username: 'guest', isAdmin: true, credentialEligible: false },
          authVia: 'skip-auth',
        },
      );
      const response = await request(app).delete('/users/admin');
      expect(response.status).toBe(200);
    });

    it('refuses every user route while the state row reports an unactivated model', async () => {
      const role = { ...administratorRole(), activated: false };
      const app = buildApp(buildRuntime({ role }));
      const response = await request(app).post('/users').send({ username: 'x', isAdmin: true });
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('authorization-unavailable');
    });
  });

  describe('role assignment through the user routes', () => {
    const ROLE_ID = '33333333-3333-4333-8333-333333333333';
    const CAROL_ID = '44444444-4444-4444-8444-444444444444';

    it('assigns the submitted role when updating a user, in the same request', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
        { user: { id: USER_ADMIN_ID, username: 'admin', isAdmin: true, userGroups: [] } },
      );
      const response = await request(app)
        .put('/users/bob')
        .send({ email: 'bob@example.com', eeRoleId: ROLE_ID });

      expect(response.status).toBe(200);
      expect(runnerState.assignRoleCalls).toEqual([
        {
          userId: USER_BOB_ID,
          roleId: ROLE_ID,
          actorUserId: USER_ADMIN_ID,
          handlerRan: true,
        },
      ]);
      // The shared handler must never see the enterprise field.
      expect(response.body.body).toEqual({ email: 'bob@example.com' });
    });

    it('assigns the submitted role after the shared handler created the user', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole() }),
        {},
        (_req, res) => {
          // The user only exists once the shared handler has written it, so the
          // assignment has to run after the handler and before the commit.
          runnerState.userIds.carol = CAROL_ID;
          res.status(201).json({ success: true, data: { username: 'carol' } });
        },
      );
      const response = await request(app)
        .post('/users')
        .send({ username: 'carol', password: 'secret', eeRoleId: ROLE_ID });

      expect(response.status).toBe(201);
      expect(response.body).toEqual({ success: true, data: { username: 'carol' } });
      expect(runnerState.assignRoleCalls).toEqual([
        { userId: CAROL_ID, roleId: ROLE_ID, actorUserId: USER_BOB_ID, handlerRan: true },
      ]);
    });

    it('answers with the assignment failure instead of the handler response', async () => {
      runnerState.assignRoleError = new EeRbacError(
        409,
        'last-administrator',
        'Refusing to demote the last enabled Administrator',
      );
      const app = buildApp(
        buildRuntime({ role: administratorRole() }),
        {},
        (_req, res) => {
          runnerState.userIds.carol = CAROL_ID;
          res.status(201).json({ success: true, data: { username: 'carol' } });
        },
      );
      const response = await request(app)
        .post('/users')
        .send({ username: 'carol', eeRoleId: ROLE_ID });

      // A 4xx status makes the request transaction roll back, so the created
      // user never lands without a role.
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('last-administrator');
      expect(response.body.success).toBe(false);
    });

    it('fails closed when the created user cannot be resolved', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }), {}, (_req, res) => {
        res.status(201).json({ success: true });
      });
      const response = await request(app)
        .post('/users')
        .send({ username: 'carol', eeRoleId: ROLE_ID });

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('assignment-failed');
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('leaves a refused handler response alone', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }), {}, (_req, res) => {
        res.status(400).json({ success: false, message: 'Username already exists' });
      });
      const response = await request(app)
        .post('/users')
        .send({ username: 'carol', eeRoleId: ROLE_ID });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Username already exists');
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('refuses a role write from a caller that is not an Administrator', async () => {
      const app = buildApp(buildRuntime({ role: userRole(), userIdByUsername: { bob: USER_BOB_ID } }));
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('forbidden');
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('refuses a payload that also submits isAdmin', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole(), targetRole: userRole(), userIdByUsername: { bob: USER_BOB_ID } }),
      );
      const response = await request(app)
        .put('/users/bob')
        .send({ eeRoleId: ROLE_ID, isAdmin: true });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('is-admin-read-only');
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('refuses the enterprise field on a route that cannot honour it', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }));
      const response = await request(app).post('/servers').send({ name: 's1', eeRoleId: ROLE_ID });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('unknown-field');
      expect(runnerState.handlerRan).toBe(false);
    });

    it('refuses a create payload without a username to assign the role to', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }));
      const response = await request(app).post('/users').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid-body');
      expect(runnerState.handlerRan).toBe(false);
    });

    it('refuses a malformed role id through the assignment service', async () => {
      runnerState.assignRoleError = new EeRbacError(400, 'invalid-id', 'roleId must be a canonical UUID');
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: 'not-a-uuid' });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid-id');
    });

    it('fails closed when the role write is not inside a transaction', async () => {
      // Without the ambient transaction the assignment would commit on its own
      // connection, so a refused role would leave the handler's user behind.
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
        { ambientTransaction: false },
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('authorization-unavailable');
      expect(runnerState.assignRoleCalls).toEqual([]);
      expect(runnerState.handlerRan).toBe(false);
    });

    it('reports the isAdmin the assigned role derives in the handler response', async () => {
      runnerState.assignRoleResult = { roleSlug: 'administrator', roleIsBuiltin: true };
      const app = buildApp(buildRuntime({ role: administratorRole() }), {}, (_req, res) => {
        // The shared handler built this before the role existed, so it still
        // says `false` while the assignment has just written `true`.
        runnerState.userIds.carol = CAROL_ID;
        res.status(201).json({ success: true, data: { username: 'carol', isAdmin: false } });
      });
      const response = await request(app)
        .post('/users')
        .send({ username: 'carol', eeRoleId: ROLE_ID });

      expect(response.status).toBe(201);
      expect(response.body.data.isAdmin).toBe(true);
    });

    it('leaves a response that carries no isAdmin alone', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }), {}, (_req, res) => {
        runnerState.userIds.carol = CAROL_ID;
        res.status(201).json({ success: true, data: { username: 'carol' } });
      });
      const response = await request(app)
        .post('/users')
        .send({ username: 'carol', eeRoleId: ROLE_ID });

      expect(response.body).toEqual({ success: true, data: { username: 'carol' } });
    });

    it('applies the role when the handler ends the response directly', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }), {}, (_req, res) => {
        runnerState.userIds.carol = CAROL_ID;
        res.status(201).end();
      });
      const response = await request(app)
        .post('/users')
        .send({ username: 'carol', eeRoleId: ROLE_ID });

      expect(response.status).toBe(201);
      expect(runnerState.assignRoleCalls).toEqual([
        { userId: CAROL_ID, roleId: ROLE_ID, actorUserId: USER_BOB_ID, handlerRan: true },
      ]);
    });

    it('answers with the assignment failure when the handler ends directly', async () => {
      runnerState.assignRoleError = new EeRbacError(404, 'role-not-found', 'Role not found');
      const app = buildApp(buildRuntime({ role: administratorRole() }), {}, (_req, res) => {
        runnerState.userIds.carol = CAROL_ID;
        res.status(201).end();
      });
      const response = await request(app)
        .post('/users')
        .send({ username: 'carol', eeRoleId: ROLE_ID });

      expect(response.status).toBe(404);
      expect(response.body.code).toBe('role-not-found');
    });

    it('locks the state row before the shared handler writes the user', async () => {
      // The shared user service takes its own advisory lock inside the handler,
      // so a role write that reached the state row afterwards would invert the
      // order the disable/delete guard establishes and could deadlock.
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
      );
      const response = await request(app)
        .put('/users/bob')
        .send({ email: 'bob@example.com', eeRoleId: ROLE_ID });

      expect(response.status).toBe(200);
      expect(runnerState.events).toEqual(['state-lock', 'actor-recheck', 'handler', 'assign']);
    });

    it('refuses a deferred role write once the caller no longer holds the role', async () => {
      const app = buildApp(
        buildRuntime({
          role: administratorRole(),
          actorRoleAfterLock: userRole(),
          userIdByUsername: { bob: USER_BOB_ID },
        }),
      );
      const response = await request(app)
        .put('/users/bob')
        .send({ email: 'bob@example.com', eeRoleId: ROLE_ID });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('administrator-access-changed');
      expect(runnerState.events).toEqual(['state-lock', 'actor-recheck']);
      expect(runnerState.handlerRan).toBe(false);
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('re-validates the caller when a user is created with a role', async () => {
      // Creating a user has no shared actor re-read at all, so this is the only
      // in-lock check on that path.
      const app = buildApp(buildRuntime({ role: administratorRole(), actorRoleAfterLock: userRole() }));
      const response = await request(app)
        .post('/users')
        .send({ username: 'carol', password: 'Str0ng!pass', eeRoleId: ROLE_ID });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('administrator-access-changed');
      expect(runnerState.events).toEqual(['state-lock', 'actor-recheck']);
      expect(runnerState.handlerRan).toBe(false);
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('keeps applying a role write for a system bearer key', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
        {
          user: { username: 'system', isAdmin: true, credentialEligible: false },
          authVia: 'bearer',
          bearerKey: { kind: 'system' },
        },
      );
      const response = await request(app)
        .put('/users/bob')
        .send({ email: 'bob@example.com', eeRoleId: ROLE_ID });

      expect(response.status).toBe(200);
      expect(runnerState.events).toEqual(['state-lock', 'handler', 'assign']);
    });

    it('fails closed when the state row cannot be locked', async () => {
      runnerState.failQuery = true;
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
      );
      const response = await request(app)
        .put('/users/bob')
        .send({ email: 'bob@example.com', eeRoleId: ROLE_ID });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('authorization-unavailable');
      expect(runnerState.handlerRan).toBe(false);
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('fails closed when the executor cannot be resolved', async () => {
      // The scoped data source throws once the ambient transaction is aborted,
      // and an escaped throw in this middleware would never reach the client.
      runnerState.throwOnDataSource = true;
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
      );
      const response = await request(app)
        .put('/users/bob')
        .send({ email: 'bob@example.com', eeRoleId: ROLE_ID });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('authorization-unavailable');
      expect(runnerState.handlerRan).toBe(false);
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('applies an update whose only field is the role', async () => {
      // The shared controller refuses a payload with nothing left to update, so
      // the enterprise layer has to apply the role itself.
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        data: { username: 'bob', isAdmin: false },
        message: 'User updated successfully',
      });
      expect(runnerState.handlerRan).toBe(false);
      expect(runnerState.assignRoleCalls).toEqual([
        { userId: USER_BOB_ID, roleId: ROLE_ID, actorUserId: USER_BOB_ID, handlerRan: false },
      ]);
    });

    it('reports the isAdmin a role-only update derives', async () => {
      runnerState.assignRoleResult = { roleSlug: 'administrator', roleIsBuiltin: true };
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(200);
      expect(response.body.data.isAdmin).toBe(true);
    });

    it('answers 404 for a role-only update of an unknown user', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }));
      const response = await request(app).put('/users/ghost').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(404);
      expect(response.body.code).toBe('user-not-found');
      expect(runnerState.handlerRan).toBe(false);
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('answers with the assignment failure for a role-only update', async () => {
      runnerState.assignRoleError = new EeRbacError(
        409,
        'last-administrator',
        'Refusing to demote the last enabled Administrator',
      );
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('last-administrator');
      expect(runnerState.handlerRan).toBe(false);
    });

    it('re-validates the caller after taking the state lock', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(200);
      expect(runnerState.events).toEqual(['state-lock', 'actor-recheck', 'assign']);
    });

    it('re-validates a caller whose session carries no id', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
        { user: { username: 'bob', isAdmin: true, userGroups: [] } },
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(200);
      expect(runnerState.events).toEqual(['state-lock', 'actor-recheck', 'assign']);
    });

    it('refuses a role-only update once the caller no longer holds the role', async () => {
      // The shared update re-reads the actor inside its own lock and answers 409;
      // this path never reaches it, so the caller is re-resolved here instead.
      const app = buildApp(
        buildRuntime({
          role: administratorRole(),
          actorRoleAfterLock: userRole(),
          userIdByUsername: { bob: USER_BOB_ID },
        }),
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        success: false,
        code: 'administrator-access-changed',
        message: 'Administrator access changed',
      });
      expect(runnerState.events).toEqual(['state-lock', 'actor-recheck']);
      expect(runnerState.assignRoleCalls).toEqual([]);
      expect(runnerState.handlerRan).toBe(false);
    });

    it('refuses a role-only update once the caller is disabled', async () => {
      const app = buildApp(
        buildRuntime({
          role: administratorRole(),
          actorDisabledAfterLock: true,
          userIdByUsername: { bob: USER_BOB_ID },
        }),
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('administrator-access-changed');
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('fails closed when the caller cannot be re-validated', async () => {
      const app = buildApp(
        buildRuntime({
          role: administratorRole(),
          actorThrows: true,
          userIdByUsername: { bob: USER_BOB_ID },
        }),
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('authorization-unavailable');
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('fails closed when the caller account cannot be read', async () => {
      const app = buildApp(
        buildRuntime({
          role: administratorRole(),
          actorAccountThrows: true,
          userIdByUsername: { bob: USER_BOB_ID },
        }),
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('authorization-unavailable');
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('refuses a role-only update when the caller role can no longer be read', async () => {
      const app = buildApp(
        buildRuntime({
          role: administratorRole(),
          actorRoleAfterLock: null,
          userIdByUsername: { bob: USER_BOB_ID },
        }),
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('administrator-access-changed');
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('refuses a role-only update when the caller account row cannot be read', async () => {
      const app = buildApp(
        buildRuntime({
          role: administratorRole(),
          actorAccountGone: true,
          userIdByUsername: { bob: USER_BOB_ID },
        }),
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('administrator-access-changed');
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('refuses a role-only update when the caller account is gone', async () => {
      const app = buildApp(buildRuntime({ role: administratorRole() }), {
        user: { username: 'ghost', isAdmin: true, userGroups: [] },
      });
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('administrator-access-changed');
      expect(runnerState.events).toEqual(['state-lock']);
      expect(runnerState.assignRoleCalls).toEqual([]);
    });

    it('keeps applying the role for a synthetic operator', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
        { authVia: 'skip-auth' },
      );
      const response = await request(app).put('/users/bob').send({ eeRoleId: ROLE_ID });

      expect(response.status).toBe(200);
      expect(runnerState.events).toEqual(['state-lock', 'assign']);
    });

    it('still defers a role update that carries a profile field', async () => {
      const app = buildApp(
        buildRuntime({ role: administratorRole(), userIdByUsername: { bob: USER_BOB_ID } }),
      );
      const response = await request(app)
        .put('/users/bob')
        .send({ email: 'bob@example.com', eeRoleId: ROLE_ID });

      expect(response.status).toBe(200);
      expect(runnerState.handlerRan).toBe(true);
      expect(response.body.body).toEqual({ email: 'bob@example.com' });
    });
  });
});
