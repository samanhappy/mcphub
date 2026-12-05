import {
  canManageSkills,
  canManageUsers,
  canViewActivity,
  canViewAudit,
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
});
