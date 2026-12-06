import { apiGet } from '../utils/fetchInterceptor';

export type CapabilityState = 'allow' | 'scoped' | 'deny';
export type CapabilityMap = Record<string, CapabilityState>;

export interface CapabilitySnapshot {
  /** `null` until a report has loaded successfully. */
  capabilities: CapabilityMap | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
}

interface CapabilityResponse {
  success?: boolean;
  data?: { actions?: CapabilityMap };
}

let snapshot: CapabilitySnapshot = { capabilities: null, status: 'idle' };
let inFlight: Promise<CapabilitySnapshot> | null = null;
let generation = 0;
const listeners = new Set<() => void>();

const publish = (next: CapabilitySnapshot) => {
  if (snapshot === next) {
    return;
  }
  snapshot = next;
  listeners.forEach((listener) => listener());
};

export const subscribeCapabilities = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const getCapabilitiesSnapshot = (): CapabilitySnapshot => snapshot;

export const resetCapabilities = (): void => {
  generation += 1;
  inFlight = null;
  publish({ capabilities: null, status: 'idle' });
};

/**
 * Loads the caller's management capabilities once per session. A failed load is
 * reported as `error` rather than cached as an empty report, so a transient
 * failure never pins the session to "everything denied" and a later attempt can
 * still succeed. An absent report denies the entries that were already gated
 * before the report existed; the directory entries stay visible instead, because
 * hiding them would be a new failure mode and the API still enforces every route.
 */
export const loadCapabilities = async (): Promise<CapabilitySnapshot> => {
  if (snapshot.status === 'ready') {
    return snapshot;
  }
  if (!inFlight) {
    const requestGeneration = generation;
    publish({ capabilities: snapshot.capabilities, status: 'loading' });
    inFlight = apiGet<CapabilityResponse>('/auth/capabilities')
      .then((response) => {
        const actions = response?.success === true ? response.data?.actions : undefined;
        const next: CapabilitySnapshot = actions
          ? { capabilities: actions, status: 'ready' }
          : { capabilities: null, status: 'error' };
        // A response that outlived its session must not report another caller's
        // capabilities.
        if (requestGeneration === generation) {
          publish(next);
        }
        return next;
      })
      .catch(() => {
        const next: CapabilitySnapshot = { capabilities: null, status: 'error' };
        if (requestGeneration === generation) {
          publish(next);
        }
        return next;
      })
      .finally(() => {
        if (requestGeneration === generation) {
          inFlight = null;
        }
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
