import {
  canManageSkills,
  canManageUsers,
  canViewActivity,
  canViewAudit,
  canViewGroups,
  canViewMarket,
  canViewPrompts,
  canViewResources,
  canViewServers,
  canViewSystemLogs,
} from '../../frontend/src/utils/navigationPermissions';
import type { CapabilityMap } from '../../frontend/src/services/capabilityService';

const allow = (actions: string[]): CapabilityMap =>
  Object.fromEntries(actions.map((action) => [action, 'allow'])) as CapabilityMap;

describe('navigationPermissions', () => {
  describe('canViewSystemLogs', () => {
    it('allows admins to access the system logs menu', () => {
      expect(
        canViewSystemLogs({
          isAdmin: true,
        }),
      ).toBe(true);
    });

    it('hides the system logs menu from ordinary users', () => {
      expect(
        canViewSystemLogs({
          isAdmin: false,
        }),
      ).toBe(false);
    });

    it('shows the system logs menu when diagnostics.read is delegated', () => {
      expect(canViewSystemLogs({ isAdmin: false }, allow(['diagnostics.read']))).toBe(true);
    });

    it('hides the system logs menu when no user is signed in', () => {
      expect(canViewSystemLogs(null)).toBe(false);
    });
  });

  describe('canManageUsers', () => {
    it('allows admins', () => {
      expect(canManageUsers({ isAdmin: true, permissions: ['*', 'x'] })).toBe(true);
    });

    it('allows a delegated user.manage capability', () => {
      expect(canManageUsers({ isAdmin: false }, allow(['user.manage']))).toBe(true);
    });

    it('denies an ordinary user and an anonymous visitor', () => {
      expect(canManageUsers({ isAdmin: false, permissions: [] })).toBe(false);
      expect(canManageUsers(null)).toBe(false);
    });
  });

  describe('canViewActivity & canManageSkills', () => {
    it('allows authenticated users with the delegated module capability', () => {
      const capabilities = allow(['activity.read', 'skill.list']);
      expect(canViewActivity({ isAdmin: true }, capabilities)).toBe(true);
      expect(canViewActivity({ isAdmin: false }, capabilities)).toBe(true);
      expect(canViewActivity(null, capabilities)).toBe(false);

      expect(canManageSkills({ isAdmin: true }, capabilities)).toBe(true);
      expect(canManageSkills({ isAdmin: false }, capabilities)).toBe(true);
      expect(canManageSkills(undefined, capabilities)).toBe(false);
    });

    it('fails closed while capabilities are still unknown', () => {
      expect(canViewActivity({ isAdmin: false })).toBe(false);
      expect(canManageSkills({ isAdmin: false })).toBe(false);
    });
  });

  describe('canViewAudit', () => {
    it('allows admins to view audit trail and hides it from ordinary users or guests', () => {
      expect(canViewAudit({ isAdmin: true })).toBe(true);
      expect(canViewAudit({ isAdmin: false })).toBe(false);
      expect(canViewAudit(null)).toBe(false);
      expect(canViewAudit(undefined)).toBe(false);
    });

    it('shows the audit trail when audit.read is delegated', () => {
      expect(canViewAudit({ isAdmin: false }, allow(['audit.read']))).toBe(true);
    });
  });

  describe('directory entries', () => {
    const entries = [
      [canViewServers, 'server.list'],
      [canViewGroups, 'group.read'],
      [canViewPrompts, 'prompt.list'],
      [canViewResources, 'resource.list'],
    ] as const;

    it.each(entries)('follows its own capability', (canView, action) => {
      expect(canView({ isAdmin: false }, allow([action]))).toBe(true);
      expect(canView({ isAdmin: false }, { [action]: 'scoped' } as CapabilityMap)).toBe(true);
      expect(canView({ isAdmin: false }, { [action]: 'deny' } as CapabilityMap)).toBe(false);
      expect(canView({ isAdmin: false }, allow(['audit.read']))).toBe(false);
      expect(canView({ isAdmin: true }, { [action]: 'deny' } as CapabilityMap)).toBe(true);
      expect(canView(null, allow([action]))).toBe(false);
    });

    it('keeps every directory entry visible while no report is available', () => {
      for (const [canView] of entries) {
        expect(canView({ isAdmin: false })).toBe(true);
        expect(canView({ isAdmin: false }, null)).toBe(true);
      }
      expect(canViewMarket({ isAdmin: false }, null)).toBe(true);
    });

    it('opens the market for any of the three catalogs it browses', () => {
      for (const action of ['market.read', 'cloud.read', 'registry.read']) {
        expect(canViewMarket({ isAdmin: false }, allow([action]))).toBe(true);
      }
      expect(
        canViewMarket({ isAdmin: false }, {
          'market.read': 'deny',
          'cloud.read': 'deny',
          'registry.read': 'deny',
        } as CapabilityMap),
      ).toBe(false);
      expect(canViewMarket(null, allow(['market.read']))).toBe(false);
    });
  });
});
