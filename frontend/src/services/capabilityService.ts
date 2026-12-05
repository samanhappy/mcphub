import { apiGet } from '../utils/fetchInterceptor';

export type CapabilityState = 'allow' | 'scoped' | 'deny';
export type CapabilityMap = Record<string, CapabilityState>;

interface CapabilityResponse {
  success: boolean;
  data?: { actions: CapabilityMap };
}

let capabilities: CapabilityMap | null = null;
let inFlight: Promise<CapabilityMap> | null = null;
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((listener) => listener());

export const subscribeCapabilities = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const getCapabilitiesSnapshot = (): CapabilityMap | null => capabilities;

export const resetCapabilities = (): void => {
  capabilities = null;
  inFlight = null;
  notify();
};

/**
 * Loads the caller's management capabilities once per session. `null` means
 * "not known yet"; callers must treat an unknown capability as denied.
 */
export const loadCapabilities = async (): Promise<CapabilityMap> => {
  if (capabilities) {
    return capabilities;
  }
  if (!inFlight) {
    inFlight = apiGet<CapabilityResponse>('/auth/capabilities')
      .then((response) => {
        const actions = response?.data?.actions ?? {};
        capabilities = actions;
        return actions;
      })
      .catch(() => {
        // Fail closed: an unavailable capability report must never widen the UI.
        capabilities = {};
        return capabilities;
      })
      .finally(() => {
        inFlight = null;
        notify();
      });
  }
  return inFlight;
};

export const canPerform = (action: string, map: CapabilityMap | null): boolean => {
  if (!map) {
    return false;
  }
  const state = map[action];
  return state === 'allow' || state === 'scoped';
};
