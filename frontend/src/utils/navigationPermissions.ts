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

/**
 * Directory entries every authenticated caller could open before the capability
 * report existed. An absent report — still loading, or a failed fetch — keeps
 * them visible instead of collapsing the sidebar; the API still enforces every
 * route, so a menu entry is never the authorization decision.
 */
const anyCapability = (
  capabilities: CapabilityMap | null | undefined,
  actions: readonly string[],
): boolean =>
  capabilities == null || actions.some((action) => canPerform(action, capabilities));

export const canViewServers = (user: NavigationUser, capabilities?: CapabilityMap | null): boolean =>
  Boolean(user) && (Boolean(user?.isAdmin) || anyCapability(capabilities, ['server.list']));

export const canViewGroups = (user: NavigationUser, capabilities?: CapabilityMap | null): boolean =>
  Boolean(user) && (Boolean(user?.isAdmin) || anyCapability(capabilities, ['group.read']));

// The market page browses three catalogs, so any one of them keeps the entry.
// The API still gates each catalog, so a caller holding only one of them may
// see a page whose other requests are refused.
export const canViewMarket = (user: NavigationUser, capabilities?: CapabilityMap | null): boolean =>
  Boolean(user) &&
  (Boolean(user?.isAdmin) ||
    anyCapability(capabilities, ['market.read', 'cloud.read', 'registry.read']));

export const canViewPrompts = (user: NavigationUser, capabilities?: CapabilityMap | null): boolean =>
  Boolean(user) && (Boolean(user?.isAdmin) || anyCapability(capabilities, ['prompt.list']));

export const canViewResources = (
  user: NavigationUser,
  capabilities?: CapabilityMap | null,
): boolean =>
  Boolean(user) && (Boolean(user?.isAdmin) || anyCapability(capabilities, ['resource.list']));
