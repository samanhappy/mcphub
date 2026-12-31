import express from 'express';
import request from 'supertest';
import { jest } from '@jest/globals';

interface GateRequest {
  action: string;
  method: string;
  path: string;
}

const mockGate = {
  deny: false,
  requests: [] as GateRequest[],
};

jest.mock('../../src/middlewares/managementPermission.js', () => ({
  requireManagementPermission:
    (action: string) =>
    (req: express.Request, res: express.Response, next: () => void): void => {
      mockGate.requests.push({ action, method: req.method, path: `${req.baseUrl}${req.path}` });
      if (mockGate.deny) {
        res.status(403).json({ success: false, code: 'forbidden', message: 'Forbidden' });
        return;
      }
      next();
    },
}));

jest.mock('../../src/services/auditService.js', () => ({
  recordAuditEvent: async () => null,
}));

import { createRbacRouter } from '../../src/features/rbac/routes.js';
import type { EeRbacRuntime } from '../../src/features/rbac/index.js';

const implementations = {
  getStatus: async () => ({ activated: true }),
  runPreflight: async () => ({ ok: true, issues: [] }),
  listRoles: async () => [],
  createRole: async () => ({ id: 'role-1' }),
  updateRole: async () => ({ id: 'role-1' }),
  deleteRole: async () => ({ deleted: true }),
  listAssignments: async () => [],
  assignRole: async () => ({ userId: 'user-1' }),
};

const service = {
  getStatus: jest.fn(implementations.getStatus),
  runPreflight: jest.fn(implementations.runPreflight),
  listRoles: jest.fn(implementations.listRoles),
  createRole: jest.fn(implementations.createRole),
  updateRole: jest.fn(implementations.updateRole),
  deleteRole: jest.fn(implementations.deleteRole),
  listAssignments: jest.fn(implementations.listAssignments),
  assignRole: jest.fn(implementations.assignRole),
};

const runtime = { service } as unknown as EeRbacRuntime;

const buildApp = (getRuntime: () => EeRbacRuntime | null) => {
  const app = express();
  app.use(express.json());
  app.use('/ee/rbac', createRbacRouter({ getRuntime }));
  return app;
};

interface RouteCase {
  method: 'get' | 'post' | 'put' | 'delete';
  path: string;
  action: string;
  status: number;
  service: keyof typeof service | null;
  args: unknown[];
  body?: Record<string, unknown>;
}

const ROLE_CREATE_BODY = { slug: 'auditor', name: 'Auditor', permissions: [] };
const ROLE_UPDATE_BODY = { name: 'Auditor' };
const AUDIT_CONTEXT = expect.objectContaining({ recordAudit: expect.any(Function) });

const ROUTES: RouteCase[] = [
  { method: 'get', path: '/catalog', action: 'role.read', status: 200, service: null, args: [] },
  {
    method: 'get',
    path: '/status',
    action: 'role.read',
    status: 200,
    service: 'getStatus',
    args: [],
  },
  {
    method: 'get',
    path: '/preflight',
    action: 'role.read',
    status: 200,
    service: 'runPreflight',
    args: [],
  },
  {
    method: 'get',
    path: '/roles',
    action: 'role.read',
    status: 200,
    service: 'listRoles',
    args: [],
  },
  {
    method: 'post',
    path: '/roles',
    action: 'role.manage',
    status: 201,
    service: 'createRole',
    args: [ROLE_CREATE_BODY, AUDIT_CONTEXT],
    body: ROLE_CREATE_BODY,
  },
  {
    method: 'put',
    path: '/roles/role-1',
    action: 'role.manage',
    status: 200,
    service: 'updateRole',
    args: ['role-1', ROLE_UPDATE_BODY, AUDIT_CONTEXT],
    body: ROLE_UPDATE_BODY,
  },
  {
    method: 'delete',
    path: '/roles/role-1',
    action: 'role.manage',
    status: 200,
    service: 'deleteRole',
    args: ['role-1', AUDIT_CONTEXT],
  },
  {
    method: 'get',
    path: '/assignments',
    action: 'role.read',
    status: 200,
    service: 'listAssignments',
    args: [],
  },
  {
    method: 'put',
    path: '/assignments/user-1',
    action: 'role.manage',
    status: 200,
    service: 'assignRole',
    args: ['user-1', 'role-1', AUDIT_CONTEXT],
    body: { roleId: 'role-1' },
  },
];

const send = (app: express.Application, route: RouteCase) => {
  const call = request(app)[route.method](`/ee/rbac${route.path}`);
  return route.body ? call.send(route.body) : call;
};

beforeEach(() => {
  mockGate.deny = false;
  mockGate.requests.length = 0;
  for (const [name, fn] of Object.entries(service)) {
    fn.mockReset();
    fn.mockImplementation(implementations[name as keyof typeof implementations]);
  }
});

describe('enterprise RBAC router', () => {
  it.each(ROUTES)('refuses $method $path without $action', async (route) => {
    mockGate.deny = true;

    const response = await send(
      buildApp(() => runtime),
      route,
    );

    expect(response.status).toBe(403);
    expect(mockGate.requests).toEqual([
      {
        action: route.action,
        method: route.method.toUpperCase(),
        path: `/ee/rbac${route.path}`,
      },
    ]);
    for (const fn of Object.values(service)) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it.each(ROUTES)('serves $method $path behind $action', async (route) => {
    const response = await send(
      buildApp(() => runtime),
      route,
    );

    expect(response.status).toBe(route.status);
    expect(response.body.success).toBe(true);
    expect(mockGate.requests).toEqual([
      {
        action: route.action,
        method: route.method.toUpperCase(),
        path: `/ee/rbac${route.path}`,
      },
    ]);
    if (route.service) {
      expect(service[route.service].mock.calls).toEqual([route.args]);
    }
  });

  it.each(['/status', '/preflight', '/roles', '/assignments'])(
    'answers 503 for %s when the store is unavailable',
    async (path) => {
      const response = await request(buildApp(() => null)).get(`/ee/rbac${path}`);

      expect(response.status).toBe(503);
      expect(response.body.code).toBe('unavailable');
    },
  );

  it.each([
    {
      method: 'post' as const,
      path: '/roles',
      body: { ...ROLE_CREATE_BODY, isBuiltin: true },
      target: 'createRole' as const,
    },
    {
      method: 'put' as const,
      path: '/roles/role-1',
      body: { ...ROLE_UPDATE_BODY, slug: 'renamed' },
      target: 'updateRole' as const,
    },
    {
      method: 'put' as const,
      path: '/assignments/user-1',
      body: { roleId: 'role-1', userId: 'user-2' },
      target: 'assignRole' as const,
    },
  ])('rejects an unknown field on $method $path', async ({ method, path, body, target }) => {
    const agent = request(buildApp(() => runtime));
    const response = await agent[method](`/ee/rbac${path}`).send(body);

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('unknown-field');
    expect(service[target]).not.toHaveBeenCalled();
  });

  it('rejects a body that is not a JSON object', async () => {
    const response = await request(buildApp(() => runtime))
      .post('/ee/rbac/roles')
      .set('Content-Type', 'application/json')
      .send('[1,2]');

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid-body');
    expect(service.createRole).not.toHaveBeenCalled();
  });

  it('answers with an internal error instead of leaking a read failure', async () => {
    service.listRoles.mockRejectedValueOnce(new Error('database down'));

    const response = await request(buildApp(() => runtime)).get('/ee/rbac/roles');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      success: false,
      code: 'internal-error',
      message: 'Internal error',
    });
    expect(service.listRoles).toHaveBeenCalledTimes(1);
  });
});
