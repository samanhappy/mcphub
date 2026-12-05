import type { EntityManager, DataSource } from 'typeorm';
import {
  AuthorizationEngine,
  authorizationEngine,
  hasRegisteredAuthorizationEvaluators,
  listAuthorizationEvaluatorIds,
  registerAuthorizationAuditListener,
  registerAuthorizationEvaluator,
  resolveAuthorizationSubject,
  type AuthorizationAuditEvent,
  type AuthorizationDecision,
  type AuthorizationEvaluator,
  type AuthorizationRequest,
} from '../../src/services/authorization/index.js';
import { authorizationService } from '../../src/services/authorizationService.js';
import { extractVerifiedActorFromJwt } from '../../src/services/forwardAuthService.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { getToolPolicy } from '../../src/services/toolPolicyService.js';
import {
  registerServerIdRemapListener,
  remapServerIdReferences,
} from '../../src/utils/serverIdReferences.js';
import {
  getReplicaWatchedTables,
  installReplicaSchema,
  registerReplicaWatchedTable,
} from '../../src/db/replicaSchema.js';

const mockSystemConfigGet = jest.fn();
const mockSystemConfigUpdate = jest.fn();
const mockServerFindAll = jest.fn();
const mockGroupFindByName = jest.fn();
const mockGroupFindById = jest.fn();

jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: () => ({
    get: (...args: unknown[]) => mockSystemConfigGet(...args),
    update: (...args: unknown[]) => mockSystemConfigUpdate(...args),
  }),
  getServerDao: () => ({
    findAll: (...args: unknown[]) => mockServerFindAll(...args),
  }),
  getGroupDao: () => ({
    findByName: (...args: unknown[]) => mockGroupFindByName(...args),
    findById: (...args: unknown[]) => mockGroupFindById(...args),
  }),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getSystemConfigDao: () => ({
    get: (...args: unknown[]) => mockSystemConfigGet(...args),
    update: (...args: unknown[]) => mockSystemConfigUpdate(...args),
  }),
}));

const makeServerRequest = (overrides?: Partial<AuthorizationRequest>): AuthorizationRequest => ({
  subject: {
    authMethod: 'dashboard_jwt',
    principal: {
      userId: 'user-alice',
      username: 'alice',
      isAdmin: false,
      userGroups: ['team-a'],
      credentialEligible: true,
    },
  },
  action: 'server.invoke',
  resource: {
    type: 'server',
    id: 'srv-1',
    name: 'github',
    serverId: 'srv-1',
    serverName: 'github',
    legacy: {
      owner: 'bob',
      visibility: 'public',
    },
  },
  context: {
    routeKind: 'mcp_global',
  },
  ...overrides,
});

describe('AuthorizationEngine & Multi-Strategy SPI', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    jest.clearAllMocks();
    mockSystemConfigGet.mockResolvedValue({ toolPolicies: [] });
    mockSystemConfigUpdate.mockResolvedValue({});
    mockServerFindAll.mockResolvedValue([
      { id: 'srv-1', name: 'github', owner: 'bob', visibility: 'public' },
    ]);
    mockGroupFindByName.mockResolvedValue({ id: 'grp-1', name: 'team-a', servers: ['github'] });
    mockGroupFindById.mockResolvedValue(null);
    RequestContextService.getInstance().clearRequestContext();
    UserContextService.getInstance().clearCurrentUser();
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    RequestContextService.getInstance().clearRequestContext();
    UserContextService.getInstance().clearCurrentUser();
  });

  describe('evaluator registry', () => {
    it('enforces unique non-empty IDs, reserves legacy, and supports idempotent unregister', () => {
      const dummy: AuthorizationEvaluator = {
        id: 'custom-rbac',
        applies: () => false,
        evaluate: async () => ({
          allowed: false,
          effect: 'deny',
          reason: 'denied',
          mode: 'managed',
        }),
      };

      expect(() => registerAuthorizationEvaluator({ ...dummy, id: '   ' })).toThrow(/non-empty/);
      expect(() => registerAuthorizationEvaluator({ ...dummy, id: ' padded ' })).toThrow(
        /whitespace/,
      );
      expect(() => registerAuthorizationEvaluator({ ...dummy, id: 'legacy' })).toThrow(/reserved/);

      const unregister = registerAuthorizationEvaluator(dummy);
      cleanups.push(unregister);
      expect(hasRegisteredAuthorizationEvaluators()).toBe(true);
      expect(listAuthorizationEvaluatorIds()).toContain('custom-rbac');

      expect(() => registerAuthorizationEvaluator({ ...dummy })).toThrow(/already registered/);

      unregister();
      unregister(); // idempotent
      expect(hasRegisteredAuthorizationEvaluators()).toBe(false);

      // Re-registering with the same ID after unregister works, and calling the stale
      // unregister closure must not remove the replacement instance.
      const replacement: AuthorizationEvaluator = { ...dummy };
      const unregisterReplacement = registerAuthorizationEvaluator(replacement);
      cleanups.push(unregisterReplacement);
      unregister();
      expect(listAuthorizationEvaluatorIds()).toContain('custom-rbac');
    });
  });

  describe('evaluation, ambiguity fail-closed, and error isolation', () => {
    it('falls back to LegacyEvaluator when no custom evaluator applies', async () => {
      const decision = await authorizationEngine.evaluate(makeServerRequest());
      expect(decision).toMatchObject({
        allowed: true,
        effect: 'allow',
        mode: 'legacy',
        evaluatorId: 'legacy',
      });
    });

    it('delegates to a uniquely matching custom evaluator and preserves decision metadata', async () => {
      const unregister = registerAuthorizationEvaluator({
        id: 'scoped-rbac',
        applies: (req) => req.resource.serverId === 'srv-1',
        evaluate: async () => ({
          allowed: false,
          effect: 'deny',
          reason: 'default-deny-no-binding',
          matchedBindingIds: ['bind-1'],
          policyRevision: 'rev-42',
          mode: 'managed',
        }),
      });
      cleanups.push(unregister);

      const decision = await authorizationEngine.evaluate(makeServerRequest());
      expect(decision).toEqual({
        allowed: false,
        effect: 'deny',
        reason: 'default-deny-no-binding',
        matchedBindingIds: ['bind-1'],
        policyRevision: 'rev-42',
        mode: 'managed',
        evaluatorId: 'scoped-rbac',
      });
    });

    it('fails closed when multiple custom evaluators apply to the same request', async () => {
      cleanups.push(
        registerAuthorizationEvaluator({
          id: 'eval-a',
          applies: () => true,
          evaluate: async () => ({
            allowed: true,
            effect: 'allow',
            reason: 'allow-a',
            mode: 'managed',
          }),
        }),
      );
      cleanups.push(
        registerAuthorizationEvaluator({
          id: 'eval-b',
          applies: () => true,
          evaluate: async () => ({
            allowed: true,
            effect: 'allow',
            reason: 'allow-b',
            mode: 'managed',
          }),
        }),
      );

      const decision = await authorizationEngine.evaluate(makeServerRequest());
      expect(decision).toMatchObject({
        allowed: false,
        effect: 'deny',
        reason: 'ambiguous-evaluators',
        mode: 'managed',
      });
    });

    it('fails closed when an evaluator throws in applies() or evaluate() or returns malformed data', async () => {
      const u1 = registerAuthorizationEvaluator({
        id: 'throws-applies',
        applies: () => {
          throw new Error('boom');
        },
        evaluate: async () => ({ allowed: true, effect: 'allow', reason: 'ok', mode: 'managed' }),
      });
      cleanups.push(u1);
      expect(await authorizationEngine.evaluate(makeServerRequest())).toMatchObject({
        allowed: false,
        effect: 'deny',
        reason: 'evaluator-error',
      });
      u1();

      const u2 = registerAuthorizationEvaluator({
        id: 'throws-eval',
        applies: () => true,
        evaluate: async () => {
          throw new Error('db down');
        },
      });
      cleanups.push(u2);
      expect(await authorizationEngine.evaluate(makeServerRequest())).toMatchObject({
        allowed: false,
        effect: 'deny',
        reason: 'evaluator-error',
      });
      u2();

      const u3 = registerAuthorizationEvaluator({
        id: 'malformed',
        applies: () => true,
        evaluate: async () =>
          ({ allowed: true, effect: 'deny', reason: 'contradiction', mode: 'managed' }) as unknown as AuthorizationDecision,
      });
      cleanups.push(u3);
      expect(await authorizationEngine.evaluate(makeServerRequest())).toMatchObject({
        allowed: false,
        effect: 'deny',
        reason: 'invalid-evaluator-decision',
      });
      u3();

      const u4 = registerAuthorizationEvaluator({
        id: 'bad-mode-and-spoof',
        applies: () => true,
        evaluate: async () =>
          ({
            allowed: true,
            effect: 'allow',
            reason: 'ok',
            mode: 'unknown',
            evaluatorId: 'legacy',
          }) as unknown as AuthorizationDecision,
      });
      cleanups.push(u4);
      expect(await authorizationEngine.evaluate(makeServerRequest())).toMatchObject({
        allowed: false,
        effect: 'deny',
        reason: 'invalid-evaluator-decision',
        evaluatorId: 'bad-mode-and-spoof',
      });
      u4();

      const u5 = registerAuthorizationEvaluator({
        id: 'spoof-id-and-bad-rules',
        applies: () => true,
        evaluate: async () =>
          ({
            allowed: true,
            effect: 'allow',
            reason: 'ok',
            mode: 'managed',
            evaluatorId: 'legacy',
            matchedRuleIds: { length: 1 },
          }) as unknown as AuthorizationDecision,
      });
      cleanups.push(u5);
      expect(await authorizationEngine.evaluate(makeServerRequest())).toMatchObject({
        allowed: false,
        effect: 'deny',
        reason: 'invalid-evaluator-decision',
        evaluatorId: 'spoof-id-and-bad-rules',
      });
      u5();

      const u6 = registerAuthorizationEvaluator({
        id: 'stamp-real-id',
        applies: () => true,
        evaluate: async () => ({
          allowed: true,
          effect: 'allow',
          reason: 'ok',
          mode: 'managed',
          evaluatorId: 'legacy',
        }),
      });
      cleanups.push(u6);
      expect(await authorizationEngine.evaluate(makeServerRequest())).toMatchObject({
        allowed: true,
        evaluatorId: 'stamp-real-id',
      });
    });

    it('reports scoped only for an ownership-shaped deny and fails closed on a malformed flag', async () => {
      const denyScoped = registerAuthorizationEvaluator({
        id: 'scoped-deny',
        applies: () => true,
        evaluate: async () => ({
          allowed: false,
          effect: 'deny' as const,
          reason: 'not-owner',
          mode: 'managed' as const,
          scoped: true,
        }),
      });
      cleanups.push(denyScoped);
      expect(await authorizationEngine.evaluate(makeServerRequest())).toMatchObject({
        allowed: false,
        scoped: true,
      });
      denyScoped();

      // An allow must never present itself as conditionally allowed.
      const allowScoped = registerAuthorizationEvaluator({
        id: 'scoped-allow',
        applies: () => true,
        evaluate: async () => ({
          allowed: true,
          effect: 'allow' as const,
          reason: 'ok',
          mode: 'managed' as const,
          scoped: true,
        }),
      });
      cleanups.push(allowScoped);
      const allowed = await authorizationEngine.evaluate(makeServerRequest());
      expect(allowed.allowed).toBe(true);
      expect(allowed.scoped).toBeUndefined();
      allowScoped();

      const malformedScoped = registerAuthorizationEvaluator({
        id: 'scoped-malformed',
        applies: () => true,
        evaluate: async () =>
          ({
            allowed: false,
            effect: 'deny',
            reason: 'not-owner',
            mode: 'managed',
            scoped: 'yes',
          }) as unknown as AuthorizationDecision,
      });
      cleanups.push(malformedScoped);
      const malformed = await authorizationEngine.evaluate(makeServerRequest());
      expect(malformed).toMatchObject({
        allowed: false,
        effect: 'deny',
        reason: 'invalid-evaluator-decision',
      });
      expect(malformed.scoped).toBeUndefined();
      malformedScoped();
    });

    it('fails closed on synchronous evaluateSync when an async-only evaluator is registered', () => {
      cleanups.push(
        registerAuthorizationEvaluator({
          id: 'async-only',
          applies: () => true,
          evaluate: async () => ({
            allowed: true,
            effect: 'allow',
            reason: 'ok',
            mode: 'managed',
          }),
        }),
      );

      const decision = authorizationEngine.evaluateSync(makeServerRequest());
      expect(decision).toMatchObject({
        allowed: false,
        effect: 'deny',
        reason: 'evaluator-sync-unsupported',
      });
      expect(
        authorizationService.can(
          'server.invoke',
          { id: 'srv-1', owner: 'bob', visibility: 'public' },
          { username: 'alice', isAdmin: false },
        ),
      ).toBe(false);
    });

    it('supports synchronous custom evaluators via appliesSync + evaluateSync', () => {
      cleanups.push(
        registerAuthorizationEvaluator({
          id: 'sync-capable',
          applies: () => true,
          evaluate: async () => ({
            allowed: false,
            effect: 'deny',
            reason: 'sync-denied',
            mode: 'managed',
          }),
          appliesSync: () => true,
          evaluateSync: () => ({
            allowed: false,
            effect: 'deny',
            reason: 'sync-denied',
            mode: 'managed',
          }),
        }),
      );

      expect(
        authorizationService.can(
          'server.invoke',
          { id: 'srv-1', owner: 'bob', visibility: 'public' },
          { username: 'alice', isAdmin: false },
        ),
      ).toBe(false);
    });
  });

  describe('batch evaluation', () => {
    it('groups requests by evaluator, preserves index order, and fails closed on length mismatch', async () => {
      const batchSpy = jest.fn(async (reqs: readonly AuthorizationRequest[]) =>
        reqs.map((r) => ({
          allowed: r.resource.name !== 'delete_repo',
          effect: (r.resource.name !== 'delete_repo' ? 'allow' : 'deny') as 'allow' | 'deny',
          reason: r.resource.name !== 'delete_repo' ? 'rbac-allow' : 'rbac-deny',
          mode: 'managed' as const,
        })),
      );

      cleanups.push(
        registerAuthorizationEvaluator({
          id: 'batch-eval',
          applies: (req) => req.resource.serverId === 'srv-1',
          evaluate: async () => ({
            allowed: true,
            effect: 'allow',
            reason: 'single',
            mode: 'managed',
          }),
          evaluateBatch: batchSpy,
        }),
      );

      const reqs = [
        makeServerRequest({
          action: 'tool.discover',
          resource: { type: 'tool', serverId: 'srv-1', serverName: 'github', name: 'list_repos' },
        }),
        makeServerRequest({
          action: 'server.invoke',
          resource: {
            type: 'server',
            id: 'srv-2',
            serverId: 'srv-2',
            legacy: { owner: 'bob', visibility: 'public' },
          },
        }),
        makeServerRequest({
          action: 'tool.discover',
          resource: { type: 'tool', serverId: 'srv-1', serverName: 'github', name: 'delete_repo' },
        }),
      ];

      const decisions = await new AuthorizationEngine().evaluateBatch(reqs);
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(decisions[0]).toMatchObject({ allowed: true, reason: 'rbac-allow', evaluatorId: 'batch-eval' });
      expect(decisions[1]).toMatchObject({ allowed: true, mode: 'legacy', evaluatorId: 'legacy' });
      expect(decisions[2]).toMatchObject({ allowed: false, reason: 'rbac-deny', evaluatorId: 'batch-eval' });

      // Mismatched batch return length fails closed
      batchSpy.mockResolvedValueOnce([]);
      const badBatch = await authorizationEngine.evaluateBatch([reqs[0], reqs[2]]);
      expect(badBatch.every((d) => !d.allowed && d.reason === 'invalid-evaluator-decision')).toBe(
        true,
      );

      // Sparse arrays with matching length must fail closed for every empty slot
      const sparse = new Array<AuthorizationDecision>(2);
      batchSpy.mockResolvedValueOnce(sparse);
      const sparseBatch = await authorizationEngine.evaluateBatch([reqs[0], reqs[2]]);
      expect(
        sparseBatch.every((d) => d && !d.allowed && d.reason === 'invalid-evaluator-decision'),
      ).toBe(true);
    });
  });

  describe('audit listener redaction and error isolation', () => {
    it('emits structured redacted audit events and isolates sync and async listener errors', async () => {
      const events: AuthorizationAuditEvent[] = [];
      const unhandledRejections: unknown[] = [];
      const onUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandledRejection);
      cleanups.push(() => {
        process.off('unhandledRejection', onUnhandledRejection);
      });

      cleanups.push(
        registerAuthorizationAuditListener(() => {
          throw new Error('sink offline');
        }),
      );
      cleanups.push(
        registerAuthorizationAuditListener(async () => {
          throw new Error('async sink offline');
        }),
      );
      cleanups.push(
        registerAuthorizationAuditListener((event) => {
          events.push(event);
        }),
      );

      const decision = await authorizationEngine.evaluate(
        makeServerRequest({
          subject: {
            authMethod: 'forward_auth',
            principal: {
              userId: 'u-1',
              username: 'alice',
              isAdmin: false,
              userGroups: ['team-a'],
              credentialEligible: true,
            },
            actor: {
              type: 'oidc_client',
              id: 'agent-client-1',
              issuer: 'https://idp.example.com',
              scopes: ['mcp:read'],
            },
            credential: { keyId: 'k-1', keyKind: 'user' },
          },
        }),
      );

      await new Promise((resolve) => setImmediate(resolve));

      expect(decision.allowed).toBe(true);
      expect(unhandledRejections).toEqual([]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        action: 'server.invoke',
        decision: 'allow',
        mode: 'legacy',
        evaluatorId: 'legacy',
        subject: {
          authMethod: 'forward_auth',
          userId: 'u-1',
          username: 'alice',
          keyId: 'k-1',
          keyKind: 'user',
          actorType: 'oidc_client',
          actorId: 'agent-client-1',
          actorIssuer: 'https://idp.example.com',
        },
        resource: {
          type: 'server',
          id: 'srv-1',
          name: 'github',
        },
      });
    });
  });

  describe('request-scoped memoization in getToolPolicy', () => {
    it('deduplicates DAO reads within a single RequestContext and resets across fresh memo scopes', async () => {
      mockSystemConfigGet.mockResolvedValue({
        toolPolicies: [
          { id: 'deny-write', effect: 'deny', username: 'alice', serverId: 'srv-1', tool: 'write' },
        ],
      });

      const rcs = RequestContextService.getInstance();
      const ucs = UserContextService.getInstance();

      await ucs.runWithContext(async () => {
        await rcs.runWithCustomRequestContext({ headers: {} }, async () => {
          const p1 = await getToolPolicy('team-a');
          const p2 = await getToolPolicy('team-a');
          const p3 = await getToolPolicy('team-a');

          expect(p1.active).toBe(true);
          expect(p2.authorize('github', 'write').decision).toBe('deny');
          expect((await p3.authorizeAsync('github', 'read')).decision).toBe('allow');
          // Memoized across all three calls in the same request context
          expect(mockSystemConfigGet).toHaveBeenCalledTimes(1);
          expect(mockServerFindAll).toHaveBeenCalledTimes(1);
          expect(mockGroupFindByName).toHaveBeenCalledTimes(1);

          // Code mode nested calls use runWithFreshAuthorizationMemo to see policy updates immediately
          mockSystemConfigGet.mockResolvedValueOnce({
            toolPolicies: [
              { id: 'deny-all', effect: 'deny', username: 'alice', serverId: 'srv-1' },
            ],
          });
          await rcs.runWithFreshAuthorizationMemo(async () => {
            const nested = await getToolPolicy('team-a');
            expect((await nested.authorizeAsync('github', 'read')).decision).toBe('deny');
          });
          expect(mockSystemConfigGet).toHaveBeenCalledTimes(2);

          // Outer context memo remained untouched
          const outerAgain = await getToolPolicy('team-a');
          expect((await outerAgain.authorizeAsync('github', 'read')).decision).toBe('allow');
          expect(mockSystemConfigGet).toHaveBeenCalledTimes(2);
        });
      }, { id: 'u-1', username: 'alice', password: '', isAdmin: false });
    });
  });

  describe('verifiedActor & subject resolution', () => {
    it('extracts VerifiedActor from verified JWT claims without leaking raw tokens', () => {
      expect(
        extractVerifiedActorFromJwt(
          { sub: '123', azp: 'cli-app', scope: 'openid mcp:tools' },
          'https://idp.example.com',
        ),
      ).toEqual({
        type: 'oidc_client',
        id: 'cli-app',
        issuer: 'https://idp.example.com',
        scopes: ['openid', 'mcp:tools'],
      });

      expect(
        extractVerifiedActorFromJwt(
          { sub: '123', client_id: 'svc-client', scp: ['read', 'write'] },
          'https://idp.example.com',
        ),
      ).toEqual({
        type: 'oidc_client',
        id: 'svc-client',
        issuer: 'https://idp.example.com',
        scopes: ['read', 'write'],
      });

      expect(
        extractVerifiedActorFromJwt(
          { sub: '123', azp: 'entra-app', scp: 'Files.Read User.Read' },
          'https://login.microsoftonline.com/tenant/v2.0',
        ),
      ).toEqual({
        type: 'oidc_client',
        id: 'entra-app',
        issuer: 'https://login.microsoftonline.com/tenant/v2.0',
        scopes: ['Files.Read', 'User.Read'],
      });

      expect(extractVerifiedActorFromJwt({ sub: '123' }, 'https://idp.example.com')).toBeUndefined();
    });

    it('isolates explicit null and alternate principals from ambient RequestContext actor, credential, and memo', async () => {
      const rcs = RequestContextService.getInstance();
      const ucs = UserContextService.getInstance();
      const observedRequests: AuthorizationRequest[] = [];

      cleanups.push(
        registerAuthorizationEvaluator({
          id: 'inspect-isolation',
          applies: () => true,
          evaluate: async (req) => {
            observedRequests.push(req);
            return {
              allowed: false,
              effect: 'deny',
              reason: 'inspected',
              mode: 'managed',
            };
          },
        }),
      );

      await ucs.runWithContext(
        async () => {
          await rcs.runWithCustomRequestContext({ headers: {} }, async () => {
            rcs.setAuthMethod('forward_auth');
            rcs.setVerifiedActor({
              type: 'oidc_client',
              id: 'agent-1',
              issuer: 'https://idp.example.com',
              scopes: ['mcp:admin'],
            });
            rcs.setBearerKeyContext('k-1', 'Key 1');
            rcs.setUsernameContext('admin');
            rcs.getAuthorizationMemo()?.set('admin-secret-cache', true);

            const ambient = resolveAuthorizationSubject();
            expect(ambient.authMethod).toBe('forward_auth');
            expect(ambient.principal?.username).toBe('admin');
            expect(ambient.actor?.id).toBe('agent-1');
            expect(ambient.credential?.keyId).toBe('k-1');

            const anonymous = resolveAuthorizationSubject({ principal: null });
            expect(anonymous.authMethod).toBe('anonymous');
            expect(anonymous.principal).toBeUndefined();
            expect(anonymous.actor).toBeUndefined();
            expect(anonymous.credential).toBeUndefined();

            const bobSubject = resolveAuthorizationSubject({
              principal: { id: 'u-bob', username: 'bob', isAdmin: false, userGroups: ['team-b'] },
            });
            expect(bobSubject.authMethod).toBe('dashboard_jwt');
            expect(bobSubject.principal?.username).toBe('bob');
            expect(bobSubject.actor).toBeUndefined();
            expect(bobSubject.credential).toBeUndefined();

            await authorizationService.evaluate(
              'server.invoke',
              { id: 'srv-1', owner: 'bob', visibility: 'public' },
              undefined,
            );
            await authorizationService.evaluate(
              'server.invoke',
              { id: 'srv-1', owner: 'bob', visibility: 'public' },
              null,
            );
            await authorizationService.evaluate(
              'server.invoke',
              { id: 'srv-1', owner: 'bob', visibility: 'public' },
              { id: 'u-bob', username: 'bob', isAdmin: false },
            );

            // Ambient admin receives admin's memo; explicit null and explicit bob do NOT.
            expect(observedRequests[0].context.memo?.get('admin-secret-cache')).toBe(true);
            expect(observedRequests[1].context.memo).toBeUndefined();
            expect(observedRequests[2].context.memo).toBeUndefined();
            expect(observedRequests[2].subject.actor).toBeUndefined();
            expect(observedRequests[2].subject.credential).toBeUndefined();
          });
        },
        { id: 'u-admin', username: 'admin', password: '', isAdmin: true },
      );
    });
  });

  describe('upstream extension hooks', () => {
    it('invokes serverId remap listeners inside the caller transaction even when systemConfig has no changes', async () => {
      const listener = jest.fn();
      expect(() => registerServerIdRemapListener('  ', listener)).toThrow(/non-empty/);

      const unregister = registerServerIdRemapListener('custom-bindings', listener);
      cleanups.push(unregister);
      expect(() => registerServerIdRemapListener('custom-bindings', listener)).toThrow(
        /already registered/,
      );

      const fakeRepo = { findOne: jest.fn().mockResolvedValue({ id: 'default' }), update: jest.fn() };
      const fakeManager = { getRepository: jest.fn().mockReturnValue(fakeRepo) } as unknown as EntityManager;

      await remapServerIdReferences('legacy-srv-id', 'uuid-srv-id', fakeManager);

      expect(fakeRepo.update).not.toHaveBeenCalled();
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith('legacy-srv-id', 'uuid-srv-id', fakeManager);

      unregister();
      unregister();
      await remapServerIdReferences('uuid-srv-id', 'uuid-srv-id-2', fakeManager);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('validates and installs replica triggers for registered extra watched tables with stale-unregister safety', async () => {
      expect(() => registerReplicaWatchedTable('custom_roles; DROP TABLE users;--')).toThrow(
        /Invalid replica watched table name/,
      );
      expect(() => registerReplicaWatchedTable('mcphub_revision')).toThrow(
        /Invalid replica watched table name/,
      );

      const unregisterA = registerReplicaWatchedTable('custom_role_bindings');
      cleanups.push(unregisterA);
      expect(getReplicaWatchedTables()).toContain('custom_role_bindings');

      const queries: Array<{ sql: string; params?: unknown[] }> = [];
      const fakeSource = {
        transaction: async (cb: (manager: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<void>) =>
          cb({
            query: async (sql: string, params?: unknown[]) => {
              queries.push({ sql, params });
              if (sql.includes('to_regclass')) {
                return [{ exists: params?.[0] === 'custom_role_bindings' }];
              }
              return [];
            },
          }),
      } as unknown as DataSource;

      await installReplicaSchema(fakeSource);
      expect(
        queries.some(
          (q) =>
            q.sql.includes('CREATE TRIGGER mcphub_revision_changed') &&
            q.sql.includes('"custom_role_bindings"'),
        ),
      ).toBe(true);

      // Re-registering before stale unregister must not lose the active registration
      unregisterA();
      expect(getReplicaWatchedTables()).not.toContain('custom_role_bindings');
      const unregisterB = registerReplicaWatchedTable('custom_role_bindings');
      cleanups.push(unregisterB);
      unregisterA(); // stale closure from caller A
      expect(getReplicaWatchedTables()).toContain('custom_role_bindings');
      unregisterB();
      expect(getReplicaWatchedTables()).not.toContain('custom_role_bindings');
    });
  });
});
