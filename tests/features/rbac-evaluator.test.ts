import {
  RbacEvaluator,
  evaluateRbacRequest,
  type EePrincipalRole,
} from '../../src/features/rbac/index.js';
import {
  authorizationEngine,
  registerAuthorizationEvaluator,
  type AuthorizationAction,
  type AuthorizationRequest,
} from '../../src/services/authorization/index.js';

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';

const buildRequest = (
  action: AuthorizationAction,
  overrides: Partial<AuthorizationRequest> = {},
): AuthorizationRequest => ({
  subject: {
    authMethod: 'dashboard_jwt',
    principal: {
      userId: ADMIN_ID,
      username: 'alice',
      isAdmin: false,
      userGroups: [],
      credentialEligible: true,
    },
  },
  action,
  resource: { type: 'system' },
  context: { routeKind: 'dashboard_api' },
  ...overrides,
});

const role = (permissions: AuthorizationAction[], slug = 'custom'): EePrincipalRole => ({
  activated: true,
  roleId: '99999999-9999-4999-8999-999999999999',
  roleSlug: slug,
  roleName: slug,
  isBuiltin: false,
  permissions,
});

const administrator = (): EePrincipalRole => ({
  activated: true,
  roleId: '00000000-0000-4000-9000-000000000001',
  roleSlug: 'administrator',
  roleName: 'Administrator',
  isBuiltin: true,
  permissions: [],
});

const inactive = (): EePrincipalRole => ({
  ...role([]),
  activated: false,
});

const stubEvaluator = (): RbacEvaluator =>
  new RbacEvaluator({} as never, {
    resolveRole: async () => null,
  });

describe('RBAC evaluator policy', () => {
  it('denies when no role could be resolved', () => {
    const decision = evaluateRbacRequest(buildRequest('server.list'), null);
    expect(decision).toMatchObject({ allowed: false, reason: 'rbac-role-unavailable' });
  });

  it('denies when the request carries no principal', () => {
    const decision = evaluateRbacRequest(
      buildRequest('server.list', {
        subject: { authMethod: 'anonymous' },
      }),
      role(['server.list']),
    );
    expect(decision).toMatchObject({ allowed: false, reason: 'principal-missing' });
  });

  it('allows every action for the protected Administrator role', () => {
    for (const action of ['user.manage', 'policy.manage', 'server.manage.all', 'server.list'] as const) {
      const decision = evaluateRbacRequest(buildRequest(action), administrator());
      expect(decision).toMatchObject({ allowed: true, reason: 'rbac-administrator' });
    }
  });

  it('keeps every non-delegatable management action protected', () => {
    const protectedActions: AuthorizationAction[] = [
      'user.manage',
      'policy.read',
      'policy.manage',
      'role.read',
      'role.manage',
      'binding.read',
      'binding.manage',
      'audit.manage',
      'diagnostics.read',
      'diagnostics.manage',
      'system.config.read',
      'system.config.manage',
      'system.config.export',
      'credential.manage',
      'key.manage',
      'oauth.client.manage',
      'cloud.tool.invoke',
      'server.manage.all',
      'server.secret.read',
      // The shared user handlers still require the stored `isAdmin` flag, which
      // this model derives as false for every custom role, so a delegated
      // `user.read` grant could never be exercised.
      'user.read',
    ];
    for (const action of protectedActions) {
      const decision = evaluateRbacRequest(buildRequest(action), role(['server.list']));
      expect(decision).toMatchObject({
        allowed: false,
        reason: 'rbac-protected-action',
      });
      expect(decision.scoped).toBeUndefined();
    }
  });

  it('denies a delegated user.read grant that no shared handler can honour', () => {
    const decision = evaluateRbacRequest(buildRequest('user.read'), role(['user.read']));
    expect(decision).toMatchObject({
      allowed: false,
      reason: 'rbac-protected-action',
    });
    expect(decision.scoped).toBeUndefined();
  });

  it('allows audit.export when delegated with audit.read and denies it without the grant', () => {
    expect(
      evaluateRbacRequest(buildRequest('audit.export'), role(['audit.read', 'audit.export'])),
    ).toMatchObject({
      allowed: true,
      reason: 'rbac-permission-granted',
    });
    expect(
      evaluateRbacRequest(buildRequest('audit.export'), role(['audit.read'])),
    ).toMatchObject({
      allowed: false,
      reason: 'rbac-permission-missing',
    });
  });

  it('denies a catalog action the role does not grant', () => {
    const decision = evaluateRbacRequest(buildRequest('audit.read'), role(['server.list']));
    expect(decision).toMatchObject({
      allowed: false,
      reason: 'rbac-permission-missing',
    });
    expect(decision.scoped).toBeUndefined();
  });

  it('allows a granted module action', () => {
    const decision = evaluateRbacRequest(buildRequest('settings.read'), role(['settings.read']));
    expect(decision).toMatchObject({ allowed: true, reason: 'rbac-permission-granted' });
  });

  it('allows a cross-owner tier without an ownership check', () => {
    const decision = evaluateRbacRequest(
      buildRequest('group.manage.all', {
        resource: { type: 'group', id: 'g1', legacy: { owner: 'someone-else' } },
      }),
      role(['group.read', 'group.manage', 'group.manage.all']),
    );
    expect(decision).toMatchObject({ allowed: true, reason: 'rbac-all-tier' });
  });

  it('allows an owner-scoped action on a resource the caller owns', () => {
    const decision = evaluateRbacRequest(
      buildRequest('server.manage', {
        resource: { type: 'server', name: 's1', legacy: { owner: 'alice' } },
      }),
      role(['server.list', 'server.config.read', 'server.manage']),
    );
    expect(decision).toMatchObject({ allowed: true, reason: 'rbac-owner-allow' });
  });

  it('reports an ownership-shaped denial as scoped, never as a hard deny', () => {
    const decision = evaluateRbacRequest(
      buildRequest('server.manage', {
        resource: { type: 'server', name: 's1', legacy: { owner: 'bob' } },
      }),
      role(['server.list', 'server.config.read', 'server.manage']),
    );
    expect(decision).toMatchObject({
      allowed: false,
      reason: 'rbac-owner-required',
      scoped: true,
    });
  });

  it('mirrors the Community effective-owner rule for unowned servers and skills', () => {
    const serverDecision = evaluateRbacRequest(
      buildRequest('server.manage', { resource: { type: 'server', name: 's1', legacy: {} } }),
      role(['server.list', 'server.config.read', 'server.manage']),
    );
    expect(serverDecision.allowed).toBe(false);

    const adminOwned = evaluateRbacRequest(
      buildRequest('server.manage', {
        subject: {
          authMethod: 'dashboard_jwt',
          principal: {
            userId: ADMIN_ID,
            username: 'admin',
            isAdmin: false,
            userGroups: [],
            credentialEligible: true,
          },
        },
        resource: { type: 'server', name: 's1', legacy: {} },
      }),
      role(['server.list', 'server.config.read', 'server.manage']),
    );
    expect(adminOwned).toMatchObject({ allowed: true, reason: 'rbac-owner-allow' });
  });

  it('keeps the strict owner rule for groups', () => {
    const decision = evaluateRbacRequest(
      buildRequest('group.manage', {
        resource: { type: 'group', id: 'g1', legacy: { owner: undefined } },
      }),
      role(['group.read', 'group.manage']),
    );
    expect(decision).toMatchObject({ allowed: false, reason: 'rbac-owner-required' });
  });

  it('never claims data-plane or self-service requests', () => {
    const evaluator = stubEvaluator();
    const delegated: AuthorizationAction[] = [
      'server.discover',
      'server.invoke',
      'tool.invoke',
      'prompt.get',
      'resource.read',
      'skill.read',
      'group.connect',
      'credential.self.manage',
      'key.self.manage',
      'oauth.client.self.manage',
      'activity.read',
    ];
    for (const action of delegated) {
      expect(evaluator.applies(buildRequest(action))).toBe(false);
      expect(evaluator.appliesSync(buildRequest(action))).toBe(false);
    }
  });

  it('claims every management action', () => {
    const evaluator = stubEvaluator();
    expect(evaluator.applies(buildRequest('server.list'))).toBe(true);
    expect(evaluator.applies(buildRequest('user.manage'))).toBe(true);
  });

  it('claims a management action even when the state row reports an unactivated model', () => {
    // Registration implies activation, so gating on the flag would hand a
    // management action back to the Community evaluator whenever the row and
    // the runtime disagree.
    const evaluator = stubEvaluator();
    const memo = new Map<string, unknown>([['ee-rbac:principal', inactive()]]);
    expect(
      evaluator.applies(buildRequest('server.list', { context: { routeKind: 'dashboard_api', memo } })),
    ).toBe(true);
  });

  it('denies a synchronous management decision that has no resolved role', () => {
    const evaluator = stubEvaluator();
    const decision = evaluator.evaluateSync(buildRequest('settings.read'));
    expect(decision).toMatchObject({
      allowed: false,
      reason: 'rbac-role-unavailable',
      evaluatorId: 'ee-rbac',
    });
  });

  it('uses the per-request memo for synchronous decisions', () => {
    const evaluator = stubEvaluator();
    const memo = new Map<string, unknown>([
      ['ee-rbac:principal', role(['settings.read'])],
    ]);
    const request = buildRequest('settings.read', { context: { routeKind: 'dashboard_api', memo } });
    expect(evaluator.evaluateSync(request)).toMatchObject({ allowed: true });
  });

  it('denies a management decision when the state row reports an unactivated model', async () => {
    const evaluator = stubEvaluator();
    const memo = new Map<string, unknown>([['ee-rbac:principal', inactive()]]);
    for (const action of ['settings.read', 'user.manage'] as const) {
      await expect(
        evaluator.evaluate(buildRequest(action, { context: { routeKind: 'dashboard_api', memo } })),
      ).resolves.toMatchObject({
        allowed: false,
        reason: 'rbac-not-activated',
        evaluatorId: 'ee-rbac',
      });
    }
  });

  it('denies a synchronous decision when the state row reports an unactivated model', () => {
    const evaluator = stubEvaluator();
    const memo = new Map<string, unknown>([['ee-rbac:principal', inactive()]]);
    expect(
      evaluator.evaluateSync(
        buildRequest('settings.read', { context: { routeKind: 'dashboard_api', memo } }),
      ),
    ).toMatchObject({ allowed: false, reason: 'rbac-not-activated' });
  });

  it('resolves the role from the database when no memo is present', async () => {
    const evaluator = new RbacEvaluator({} as never, {
      resolveRole: async () => role(['audit.read']),
    });
    await expect(evaluator.evaluate(buildRequest('audit.read'))).resolves.toMatchObject({
      allowed: true,
    });
    await expect(evaluator.evaluate(buildRequest('user.manage'))).resolves.toMatchObject({
      allowed: false,
      reason: 'rbac-protected-action',
    });
  });

  it('fails closed when the role lookup throws', async () => {
    const evaluator = new RbacEvaluator({} as never, {
      resolveRole: async () => {
        throw new Error('database down');
      },
    });
    await expect(evaluator.evaluate(buildRequest('audit.read'))).resolves.toMatchObject({
      allowed: false,
      reason: 'rbac-role-unavailable',
    });
  });

  it('evaluates a mixed batch without leaking a management action to legacy', async () => {
    const evaluator = new RbacEvaluator({} as never, {
      resolveRole: async () => role(['settings.read']),
    });
    const decisions = await evaluator.evaluateBatch([
      buildRequest('settings.read'),
      buildRequest('user.manage'),
      buildRequest('tool.invoke'),
    ]);
    expect(decisions[0]).toMatchObject({ allowed: true });
    expect(decisions[1]).toMatchObject({ allowed: false, reason: 'rbac-protected-action' });
    // Data plane keeps the Community decision, never a role decision.
    expect(decisions[2]).toMatchObject({ evaluatorId: 'legacy' });
  });

  it('denies a batch entry whose memo reports an unactivated model', async () => {
    const evaluator = new RbacEvaluator({} as never, {
      resolveRole: async () => role(['settings.read']),
    });
    const memo = new Map<string, unknown>([['ee-rbac:principal', inactive()]]);
    const decisions = await evaluator.evaluateBatch([
      buildRequest('settings.read', { context: { routeKind: 'dashboard_api', memo } }),
    ]);
    expect(decisions[0]).toMatchObject({
      allowed: false,
      reason: 'rbac-not-activated',
    });
  });

  it('registers through the upstream SPI and restores legacy behaviour on unregister', async () => {
    const unregister = registerAuthorizationEvaluator(
      new RbacEvaluator({} as never, {
        resolveRole: async () => role([]),
      }),
    );
    try {
      const denied = await authorizationEngine.evaluate(buildRequest('settings.read'));
      expect(denied).toMatchObject({ allowed: false, evaluatorId: 'ee-rbac' });
    } finally {
      unregister();
    }
    const legacy = await authorizationEngine.evaluate(buildRequest('settings.read'));
    expect(legacy).toMatchObject({ allowed: true, evaluatorId: 'legacy' });
  });
});
