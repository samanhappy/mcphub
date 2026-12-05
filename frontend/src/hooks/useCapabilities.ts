import { useEffect, useSyncExternalStore } from 'react';
import { useAuth } from '../contexts/AuthContext';
import {
  canPerform,
  getCapabilitiesSnapshot,
  loadCapabilities,
  resetCapabilities,
  subscribeCapabilities,
  type CapabilityMap,
} from '../services/capabilityService';

export interface CapabilitiesState {
  capabilities: CapabilityMap | null;
  loading: boolean;
}

export const useCapabilities = (): CapabilitiesState => {
  const { auth } = useAuth();
  const isAuthenticated = auth.isAuthenticated;

  const capabilities = useSyncExternalStore(
    subscribeCapabilities,
    getCapabilitiesSnapshot,
    getCapabilitiesSnapshot,
  );

  useEffect(() => {
    if (!isAuthenticated) {
      resetCapabilities();
      return;
    }
    void loadCapabilities();
  }, [isAuthenticated]);

  return { capabilities, loading: isAuthenticated && capabilities === null };
};

export const useCanPerform = (action: string): boolean => {
  const { auth } = useAuth();
  const { capabilities } = useCapabilities();
  if (!auth.isAuthenticated || !auth.user) {
    return false;
  }
  if (auth.user.isAdmin) {
    return true;
  }
  return canPerform(action, capabilities);
};
