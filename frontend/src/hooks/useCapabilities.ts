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
  failed: boolean;
}

const RETRY_DELAY_MS = 5000;

export const useCapabilities = (): CapabilitiesState => {
  const { auth } = useAuth();
  const isAuthenticated = auth.isAuthenticated;

  const snapshot = useSyncExternalStore(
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

  const failed = isAuthenticated && snapshot.status === 'error';

  useEffect(() => {
    if (!failed) {
      return;
    }
    // A transient failure must not pin the session to "everything denied".
    const timer = setTimeout(() => {
      void loadCapabilities();
    }, RETRY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [failed, snapshot]);

  return {
    capabilities: snapshot.capabilities,
    loading: isAuthenticated && (snapshot.status === 'idle' || snapshot.status === 'loading'),
    failed,
  };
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
