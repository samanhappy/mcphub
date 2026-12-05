import React from 'react';
import { useAuth } from '../contexts/AuthContext';
import { useCapabilities } from '../hooks/useCapabilities';
import { canPerform } from '../services/capabilityService';

interface PermissionCheckerProps {
  permissions: string | string[];
  fallback?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * Permission checker component for conditional rendering
 * @param permissions Required management actions, supports a single action or an array
 * @param fallback Content to show when permission is denied, defaults to null
 * @param children Content to show when permission is granted
 */
export const PermissionChecker: React.FC<PermissionCheckerProps> = ({
  permissions,
  fallback = null,
  children,
}) => {
  const hasPermission = usePermissionCheck(permissions);

  return hasPermission ? <>{children}</> : <>{fallback}</>;
};

/**
 * Permission check hook
 * @param requiredPermissions Management actions to check
 * @returns Whether user has permission
 */
export const usePermissionCheck = (requiredPermissions: string | string[]): boolean => {
  const { auth } = useAuth();
  const { capabilities } = useCapabilities();

  if (!auth.isAuthenticated || !auth.user) {
    return false;
  }

  if (auth.user.isAdmin) {
    return true;
  }

  const permissionsToCheck = Array.isArray(requiredPermissions)
    ? requiredPermissions
    : [requiredPermissions];

  return permissionsToCheck.some((permission) => canPerform(permission, capabilities));
};

/**
 * Permission check hook - requires all permissions
 * @param requiredPermissions Management actions to check
 * @returns Whether user has all permissions
 */
export const usePermissionCheckAll = (requiredPermissions: string[]): boolean => {
  const { auth } = useAuth();
  const { capabilities } = useCapabilities();

  if (!auth.isAuthenticated || !auth.user) {
    return false;
  }

  if (auth.user.isAdmin) {
    return true;
  }

  return requiredPermissions.every((permission) => canPerform(permission, capabilities));
};

export default PermissionChecker;
