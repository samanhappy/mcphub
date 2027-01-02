import express from 'express';
import request from 'supertest';
import { jest } from '@jest/globals';

jest.mock('../../src/middlewares/managementPermission.js', () => ({
  requireManagementPermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

jest.mock('../../src/services/auditService.js', () => ({
  recordAuditEvent: async () => null,
}));

import { createRbacRouter } from '../../src/features/rbac/routes.js';
import type { EeRbacRuntime } from '../../src/features/rbac/index.js';

const roles = [
  { id: 'role-1', slug: 'administrator', name: 'Administrator', isBuiltin: true },
  { id: 'role-2', slug: 'auditor', name: 'Auditor', isBuiltin: false },
];
const assignments = [
  { userId: 'user-1', username: 'bob', roleId: 'role-2', roleSlug: 'auditor', roleName: 'Auditor' },
];

const buildApp = (listRoles: jest.Mock, listAssignments: jest.Mock) => {
  const runtime = {
    service: { listRoles, listAssignments },
  } as unknown as EeRbacRuntime;
  const app = express();
  app.use(express.json());
  app.use('/ee/rbac', createRbacRouter({ getRuntime: () => runtime }));
  return app;
};

describe('enterprise RBAC user role options', () => {
  it('answers with the roles and the assignments in one response', async () => {
    const listRoles = jest.fn(async () => roles);
    const listAssignments = jest.fn(async () => assignments);

    const response = await request(buildApp(listRoles, listAssignments)).get('/ee/rbac/user-roles');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, data: { roles, assignments } });
    expect(listRoles).toHaveBeenCalledTimes(1);
    expect(listAssignments).toHaveBeenCalledTimes(1);
  });

  it('reports an unavailable store instead of an empty role list', async () => {
    const app = express();
    app.use(express.json());
    app.use('/ee/rbac', createRbacRouter({ getRuntime: () => null }));
    const unavailable = await request(app).get('/ee/rbac/user-roles');

    expect(unavailable.status).toBe(503);
    expect(unavailable.body.code).toBe('unavailable');
  });

  it('fails instead of answering with an empty role list when a read fails', async () => {
    const listRoles = jest.fn(async () => {
      throw new Error('database down');
    });
    const listAssignments = jest.fn(async () => assignments);

    const response = await request(buildApp(listRoles, listAssignments)).get('/ee/rbac/user-roles');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      success: false,
      code: 'internal-error',
      message: 'Internal error',
    });
  });
});
