import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: () => ({
    get: jest.fn(async () => ({ toolPolicies: [] })),
  }),
}));

import type { NextFunction, Request, Response } from 'express';
import { requireManagementPermission } from '../../src/middlewares/managementPermission.js';
import { authorizationEngine } from '../../src/services/authorization/index.js';
import { registerAuthorizationEvaluator } from '../../src/services/authorization/engine.js';
import type { AuthorizationAction } from '../../src/services/authorization/types.js';

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
};

const makeReq = (user?: Record<string, unknown>) =>
  ({ user, params: {}, body: {} }) as unknown as Request;

const principal = (username: string, isAdmin = false) => ({
  id: `id-${username}`,
  username,
  isAdmin,
  userGroups: [],
  credentialEligible: true,
});

describe('requireManagementPermission', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  describe('protected administrator operations', () => {
    it('allows an admin', async () => {
      const res = makeRes();
      const next = jest.fn() as unknown as NextFunction;
      await requireManagementPermission('user.manage')(makeReq(principal('admin', true)), res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(200);
    });

    it('denies a non-admin with a generic 403 body', async () => {
      const res = makeRes();
      const next = jest.fn() as unknown as NextFunction;
      await requireManagementPermission('user.manage')(makeReq(principal('alice')), res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      expect(res.body).toEqual({ success: false, message: 'Forbidden' });
    });

    it('denies an unauthenticated request', async () => {
      const res = makeRes();
      const next = jest.fn() as unknown as NextFunction;
      await requireManagementPermission('user.manage')(makeReq(undefined), res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
    });
  });

  describe('owner-scoped operations', () => {
    const withOwner = (owner: string) => ({
      resolveResource: () => ({ type: 'group' as const, id: 'g1', legacy: { owner } }),
    });

    it('allows the owner', async () => {
      const res = makeRes();
      const next = jest.fn() as unknown as NextFunction;
      await requireManagementPermission('group.manage', withOwner('alice'))(
        makeReq(principal('alice')),
        res,
        next,
      );
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('denies a non-owner', async () => {
      const res = makeRes();
      const next = jest.fn() as unknown as NextFunction;
      await requireManagementPermission('group.manage', withOwner('alice'))(
        makeReq(principal('bob')),
        res,
        next,
      );
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
    });

    it('allows an admin on another owner’s resource', async () => {
      const res = makeRes();
      const next = jest.fn() as unknown as NextFunction;
      await requireManagementPermission('group.manage', withOwner('alice'))(
        makeReq(principal('admin', true)),
        res,
        next,
      );
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('rejects a resource-scoped action that has no resolver', () => {
      expect(() => requireManagementPermission('group.manage')).toThrow(
        "Management action 'group.manage' requires a resource resolver",
      );
      expect(() => requireManagementPermission('server.manage')).toThrow(
        "Management action 'server.manage' requires a resource resolver",
      );
      expect(() => requireManagementPermission('skill.manage')).toThrow(
        "Management action 'skill.manage' requires a resource resolver",
      );
    });

    it('answers 404 when the resolver finds no target', async () => {
      const res = makeRes();
      const next = jest.fn() as unknown as NextFunction;
      await requireManagementPermission('group.manage', {
        resolveResource: () => undefined,
      })(makeReq(principal('alice')), res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });

    it('fails closed when the resolver throws', async () => {
      const res = makeRes();
      const next = jest.fn() as unknown as NextFunction;
      await requireManagementPermission('group.manage', {
        resolveResource: () => {
          throw new Error('dao unavailable');
        },
      })(makeReq(principal('alice')), res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
    });
  });

  describe('open authenticated operations', () => {
    it('allows any authenticated principal', async () => {
      const res = makeRes();
      const next = jest.fn() as unknown as NextFunction;
      await requireManagementPermission('template.import')(makeReq(principal('bob')), res, next);
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  describe('fail-closed behaviour', () => {
    it('denies an unknown action', async () => {
      const res = makeRes();
      const next = jest.fn() as unknown as NextFunction;
      await requireManagementPermission('nonsense.action' as AuthorizationAction)(
        makeReq(principal('admin', true)),
        res,
        next,
      );
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
    });

    it('denies when the authorization engine throws', async () => {
      jest.spyOn(authorizationEngine, 'evaluate').mockImplementation(async () => {
        throw new Error('engine unavailable');
      });
      const res = makeRes();
      const next = jest.fn() as unknown as NextFunction;
      await requireManagementPermission('user.manage')(makeReq(principal('admin', true)), res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      expect(res.body).toEqual({ success: false, message: 'Forbidden' });
    });
  });

  describe('evaluators without synchronous support', () => {
    it('lets an asynchronous evaluator govern the gate', async () => {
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
        const next = jest.fn() as unknown as NextFunction;
        await requireManagementPermission('user.manage')(makeReq(principal('alice')), res, next);
        expect(next).toHaveBeenCalledTimes(1);
      } finally {
        unregister();
      }
    });
  });
});
