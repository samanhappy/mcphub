import React from 'react';
import { Navigate, Outlet } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useCapabilities } from '../hooks/useCapabilities';
import type { CapabilityMap } from '../services/capabilityService';
import type { NavigationUser } from '../utils/navigationPermissions';
import AppLoading from './ui/AppLoading';

interface ProtectedRouteProps {
  redirectPath?: string;
  canAccess?: (user: NavigationUser, capabilities: CapabilityMap | null) => boolean;
  unauthorizedRedirectPath?: string;
}

// Fail closed when an access check throws (for example, an extension-provided check).
const isAllowed = (
  canAccess: (user: NavigationUser, capabilities: CapabilityMap | null) => boolean,
  user: NavigationUser,
  capabilities: CapabilityMap | null,
) => {
  try {
    return canAccess(user, capabilities);
  } catch {
    return false;
  }
};

const ProtectedRoute: React.FC<ProtectedRouteProps> = ({
  redirectPath = '/login',
  canAccess,
  unauthorizedRedirectPath = '/',
}) => {
  const { auth } = useAuth();
  const { capabilities, loading } = useCapabilities();

  if (auth.loading || (canAccess && loading)) {
    return <AppLoading fullScreen />;
  }

  if (!auth.isAuthenticated) {
    return <Navigate to={redirectPath} replace />;
  }

  if (canAccess && !isAllowed(canAccess, auth.user, capabilities)) {
    return <Navigate to={unauthorizedRedirectPath} replace />;
  }

  return <Outlet />;
};

export default ProtectedRoute;
