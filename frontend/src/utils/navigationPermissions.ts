import { canPerform, type CapabilityMap } from '../services/capabilityService';
import { PERMISSIONS } from '../constants/permissions';

export type NavigationUser =
  | {
      isAdmin?: boolean;
      permissions?: string[];
    }
  | null
  | undefined;

export const canViewSystemLogs = (
  user: NavigationUser,
  capabilities?: CapabilityMap | null,
): boolean => Boolean(user?.isAdmin) || canPerform('diagnostics.read', capabilities ?? null);

export const canViewActivity = (
  user: NavigationUser,
  capabilities?: CapabilityMap | null,
): boolean => Boolean(user) && (Boolean(user?.isAdmin) || canPerform('activity.read', capabilities ?? null));

export const canViewAudit = (
  user: NavigationUser,
  capabilities?: CapabilityMap | null,
): boolean => Boolean(user?.isAdmin) || canPerform('audit.read', capabilities ?? null);

export const canManageSkills = (
  user: NavigationUser,
  capabilities?: CapabilityMap | null,
): boolean => Boolean(user) && (Boolean(user?.isAdmin) || canPerform('skill.list', capabilities ?? null));

export const canManageUsers = (
  user: NavigationUser,
  capabilities?: CapabilityMap | null,
): boolean =>
  Boolean(user?.isAdmin) || canPerform(PERMISSIONS.USERS_MANAGE, capabilities ?? null);
