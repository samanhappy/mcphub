import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: () => ({
    get: jest.fn(async () => ({ toolPolicies: [] })),
  }),
}));

import type { Request, Response } from 'express';
import { getCapabilities } from '../../src/controllers/capabilityController.js';
import { MANAGEMENT_ACTIONS } from '../../src/services/authorization/catalog.js';
import { registerAuthorizationEvaluator } from '../../src/services/authorization/engine.js';

const makeRes = () => {
  const res = {
    body: undefined as unknown,
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { body: { success: boolean; data: { actions: Record<string, string> } } };
};

const makeReq = (user?: Record<string, unknown>) => ({ user }) as unknown as Request;

const principal = (username: string, isAdmin = false) => ({
  id: `id-${username}`,
  username,
  isAdmin,
  userGroups: [],
  credentialEligible: true,
});

describe('getCapabilities', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('reports every management action for an administrator', async () => {
    const res = makeRes();
    await getCapabilities(makeReq(principal('admin', true)), res);
    const { actions } = res.body.data;
    expect(Object.keys(actions).sort()).toEqual([...MANAGEMENT_ACTIONS].sort());
    expect(Object.values(actions).every((state) => state === 'allow')).toBe(true);
  });

  it('denies privileged actions and scopes owner-scoped ones for a regular user', async () => {
    const res = makeRes();
    await getCapabilities(makeReq(principal('alice')), res);
    const { actions } = res.body.data;
    expect(actions['user.manage']).toBe('deny');
    expect(actions['audit.read']).toBe('deny');
    expect(actions['system.config.manage']).toBe('deny');
    expect(actions['group.manage']).toBe('scoped');
    expect(actions['server.manage']).toBe('scoped');
    expect(actions['key.self.manage']).toBe('scoped');
    expect(actions['group.read']).toBe('allow');
    expect(actions['server.list']).toBe('allow');
  });

  it('reports a hard denial on a resource-scoped action as deny, not scoped', async () => {
    const unregister = registerAuthorizationEvaluator({
      id: 'test-hard-deny',
      applies: (request) => request.action === 'group.manage',
      evaluate: async () => ({
        allowed: false,
        effect: 'deny' as const,
        reason: 'no-role',
        mode: 'managed' as const,
      }),
    });
    try {
      const res = makeRes();
      await getCapabilities(makeReq(principal('alice')), res);
      expect(res.body.data.actions['group.manage']).toBe('deny');
      expect(res.body.data.actions['server.manage']).toBe('scoped');
    } finally {
      unregister();
    }
  });

  it('denies everything for an unauthenticated request', async () => {
    const res = makeRes();
    await getCapabilities(makeReq(undefined), res);
    const { actions } = res.body.data;
    expect(Object.values(actions).every((state) => state === 'deny')).toBe(true);
  });

  it('reports an asynchronous evaluator’s decisions', async () => {
    const unregister = registerAuthorizationEvaluator({
      id: 'test-async-only',
      applies: (request) => request.action === 'user.manage',
      evaluate: async () => ({
        allowed: true,
        effect: 'allow' as const,
        reason: 'test-async-only',
        mode: 'managed' as const,
      }),
    });
    try {
      const res = makeRes();
      await getCapabilities(makeReq(principal('alice')), res);
      expect(res.body.data.actions['user.manage']).toBe('allow');
      expect(res.body.data.actions['audit.read']).toBe('deny');
    } finally {
      unregister();
    }
  });
});
