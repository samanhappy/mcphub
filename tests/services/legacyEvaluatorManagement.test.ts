import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: () => ({
    get: jest.fn(async () => ({ toolPolicies: [] })),
  }),
}));

import { legacyAuthorizationEvaluator } from '../../src/services/authorization/legacyEvaluator.js';
import type {
  AuthorizationAction,
  AuthorizationRequest,
  AuthorizationResource,
} from '../../src/services/authorization/types.js';

const principal = (username: string, isAdmin = false) => ({
  userId: `id-${username}`,
  username,
  isAdmin,
  userGroups: [] as string[],
  credentialEligible: true,
});

const request = (
  action: AuthorizationAction,
  subject: AuthorizationRequest['subject'],
  resource: Partial<AuthorizationResource> = {},
): AuthorizationRequest => ({
  subject,
  action,
  resource: { type: 'system', ...resource },
  context: { routeKind: 'dashboard_api' },
});

const admin = { authMethod: 'dashboard_jwt' as const, principal: principal('admin', true) };
const alice = { authMethod: 'dashboard_jwt' as const, principal: principal('alice') };
const bob = { authMethod: 'dashboard_jwt' as const, principal: principal('bob') };
const anonymous = { authMethod: 'anonymous' as const };

const ownedBy = (owner: string): Partial<AuthorizationResource> => ({
  type: 'group',
  id: 'group-1',
  name: 'group-1',
  legacy: { owner },
});

describe('legacy evaluator management policy (Community parity)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('owner-or-admin mutations', () => {
    it.each<[AuthorizationAction]>([['group.manage'], ['skill.manage'], ['server.manage']])(
      '%s allows the owner',
      (action) => {
        const decision = legacyAuthorizationEvaluator.evaluateSync(
          request(action, alice, ownedBy('alice')),
        );
        expect(decision.allowed).toBe(true);
      },
    );

    it.each<[AuthorizationAction]>([['group.manage'], ['skill.manage'], ['server.manage']])(
      '%s allows an admin on someone else’s resource',
      (action) => {
        const decision = legacyAuthorizationEvaluator.evaluateSync(
          request(action, admin, ownedBy('alice')),
        );
        expect(decision.allowed).toBe(true);
      },
    );

    it.each<[AuthorizationAction]>([['group.manage'], ['skill.manage'], ['server.manage']])(
      '%s denies a non-owner non-admin',
      (action) => {
        const decision = legacyAuthorizationEvaluator.evaluateSync(
          request(action, bob, ownedBy('alice')),
        );
        expect(decision.allowed).toBe(false);
      },
    );

    it.each<[AuthorizationAction]>([['group.manage'], ['skill.manage'], ['server.manage']])(
      '%s denies an anonymous subject',
      (action) => {
        const decision = legacyAuthorizationEvaluator.evaluateSync(
          request(action, anonymous, ownedBy('alice')),
        );
        expect(decision.allowed).toBe(false);
        expect(decision.reason).toBe('principal-missing');
      },
    );
  });

  describe('manage-all tiers are admin only', () => {
    it.each<[AuthorizationAction]>([
      ['group.manage.all'],
      ['server.manage.all'],
      ['skill.manage.all'],
    ])('%s allows an admin', (action) => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(request(action, admin, ownedBy('alice'))).allowed,
      ).toBe(true);
    });

    it.each<[AuthorizationAction]>([
      ['group.manage.all'],
      ['server.manage.all'],
      ['skill.manage.all'],
    ])('%s denies the owner', (action) => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(request(action, alice, ownedBy('alice'))).allowed,
      ).toBe(false);
    });
  });

  describe('protected administrator operations', () => {
    const protectedActions: AuthorizationAction[] = [
      'prompt.manage',
      'resource.manage',
      'policy.read',
      'policy.manage',
      'role.read',
      'role.manage',
      'binding.read',
      'binding.manage',
      'user.read',
      'user.manage',
      'audit.read',
      'audit.export',
      'audit.manage',
      'system.config.read',
      'system.config.manage',
      'credential.manage',
      'key.manage',
      'cloud.tool.invoke',
      'settings.safe.manage',
    ];

    it.each(protectedActions)('%s allows an admin', (action) => {
      expect(legacyAuthorizationEvaluator.evaluateSync(request(action, admin)).allowed).toBe(true);
    });

    it.each(protectedActions)('%s denies a non-admin', (action) => {
      expect(legacyAuthorizationEvaluator.evaluateSync(request(action, alice)).allowed).toBe(false);
    });

    it.each(protectedActions)('%s denies an anonymous subject', (action) => {
      expect(legacyAuthorizationEvaluator.evaluateSync(request(action, anonymous)).allowed).toBe(
        false,
      );
    });
  });

  describe('self-service tiers', () => {
    const userKeyOwnedBy = (owner: string, keyKind = 'user'): Partial<AuthorizationResource> => ({
      type: 'key',
      id: 'key-1',
      name: 'key-1',
      legacy: { owner, keyKind },
    });

    it('key.self.manage allows the owner of a user key', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(
          request('key.self.manage', alice, userKeyOwnedBy('alice')),
        ).allowed,
      ).toBe(true);
    });

    it('key.self.manage denies a non-owner', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(
          request('key.self.manage', bob, userKeyOwnedBy('alice')),
        ).allowed,
      ).toBe(false);
    });

    it('key.self.manage denies a system key that carries the caller’s username', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(
          request('key.self.manage', alice, userKeyOwnedBy('alice', 'system')),
        ).allowed,
      ).toBe(false);
    });

    it('key.self.manage allows an admin', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(
          request('key.self.manage', admin, userKeyOwnedBy('alice')),
        ).allowed,
      ).toBe(true);
    });

    it('oauth.client.self.manage allows the owner and denies a non-owner', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(
          request('oauth.client.self.manage', alice, ownedBy('alice')),
        ).allowed,
      ).toBe(true);
      expect(
        legacyAuthorizationEvaluator.evaluateSync(
          request('oauth.client.self.manage', bob, ownedBy('alice')),
        ).allowed,
      ).toBe(false);
    });

    // `/credentials/*` always addresses the caller's own bindings, so the
    // evaluator only has to confirm a principal exists.
    it('credential.self.manage allows any authenticated principal', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(request('credential.self.manage', bob)).allowed,
      ).toBe(true);
    });
  });

  describe('ownership-scoped denials are reported as scoped', () => {
    it.each<[AuthorizationAction]>([
      ['group.manage'],
      ['skill.manage'],
      ['server.manage'],
      ['key.self.manage'],
      ['oauth.client.self.manage'],
    ])('%s marks a non-owner denial as scoped', (action) => {
      const decision = legacyAuthorizationEvaluator.evaluateSync(
        request(action, bob, {
          type: 'group',
          id: 'group-1',
          name: 'group-1',
          legacy: { owner: 'alice', keyKind: 'user' },
        }),
      );
      expect(decision.allowed).toBe(false);
      expect(decision.scoped).toBe(true);
    });

    it('leaves a hard denial unscoped', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(request('user.manage', bob)).scoped,
      ).toBeUndefined();
      expect(
        legacyAuthorizationEvaluator.evaluateSync(request('group.manage', anonymous)).scoped,
      ).toBeUndefined();
    });
  });

  describe('skill ownership falls back to the built-in admin account', () => {
    it('skill.manage denies a non-owner', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(request('skill.manage', bob, ownedBy('alice')))
          .allowed,
      ).toBe(false);
    });

    it('skill.manage denies a non-admin when the skill has no owner', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(request('skill.manage', bob, ownedBy(undefined)))
          .allowed,
      ).toBe(false);
    });

    it('skill.manage allows an admin', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(request('skill.manage', admin, ownedBy('alice')))
          .allowed,
      ).toBe(true);
    });
  });

  describe('open authenticated operations keep Community behaviour', () => {
    const OPEN_ACTIONS: AuthorizationAction[] = [
      'group.create',
      'server.create',
      'skill.create',
      'template.import',
      'template.export',
      'key.self.create',
      'oauth.client.create',
      'credential.self.manage',
      'credential.self.read',
      'key.self.read',
      'oauth.client.read',
      'activity.read',
      'server.list',
      'prompt.list',
      'resource.list',
      'skill.list',
      'settings.read',
      'cost.read',
      'market.read',
      'cloud.read',
      'registry.read',
    ];

    it.each<[AuthorizationAction]>(OPEN_ACTIONS.map((action) => [action]))(
      '%s allows any authenticated principal',
      (action) => {
        expect(legacyAuthorizationEvaluator.evaluateSync(request(action, bob)).allowed).toBe(true);
      },
    );

    it.each<[AuthorizationAction]>(OPEN_ACTIONS.map((action) => [action]))(
      '%s denies an anonymous subject',
      (action) => {
        expect(legacyAuthorizationEvaluator.evaluateSync(request(action, anonymous)).allowed).toBe(
          false,
        );
      },
    );
  });

  describe('visibility-scoped reads', () => {
    it('group.read allows the owner', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(request('group.read', alice, ownedBy('alice')))
          .allowed,
      ).toBe(true);
    });

    it('group.read allows a public group for a non-owner', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(
          request('group.read', bob, {
            type: 'group',
            legacy: { owner: 'alice', visibility: 'public' },
          }),
        ).allowed,
      ).toBe(true);
    });

    it('group.read denies a private group for a non-owner', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(
          request('group.read', bob, {
            type: 'group',
            legacy: { owner: 'alice', visibility: 'private' },
          }),
        ).allowed,
      ).toBe(false);
    });

    it('group.read allows a group shared with the caller', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(
          request('group.read', bob, {
            type: 'group',
            legacy: { owner: 'alice', visibility: 'group', sharedWithUsers: ['bob'] },
          }),
        ).allowed,
      ).toBe(true);
    });
  });

  describe('fail-closed behaviour', () => {
    it('denies an unknown action', () => {
      const decision = legacyAuthorizationEvaluator.evaluateSync(
        request('nonsense.action' as AuthorizationAction, admin),
      );
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('unsupported-action');
    });
  });

  describe('data-plane actions are unchanged', () => {
    it('server.discover still uses visibility, not management policy', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(
          request('server.discover', bob, {
            type: 'server',
            legacy: { owner: 'alice', visibility: 'private' },
          }),
        ).allowed,
      ).toBe(false);
    });

    it('server.config.read still allows the owner', () => {
      expect(
        legacyAuthorizationEvaluator.evaluateSync(
          request('server.config.read', alice, {
            type: 'server',
            legacy: { owner: 'alice' },
          }),
        ).allowed,
      ).toBe(true);
    });
  });
});
