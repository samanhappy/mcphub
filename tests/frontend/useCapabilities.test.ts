const mockApiGet = jest.fn();
jest.mock('../../frontend/src/utils/fetchInterceptor', () => ({
  apiGet: (...args: unknown[]) => mockApiGet(...args),
}));

let mockIsAuthenticated = true;
jest.mock('../../frontend/src/contexts/AuthContext', () => ({
  useAuth: () => ({
    auth: {
      isAuthenticated: mockIsAuthenticated,
      user: { username: 'alice', isAdmin: false },
    },
  }),
}));

interface EffectSlot {
  deps?: unknown[];
  cleanup?: () => void;
}
const mockSlots: EffectSlot[] = [];
let mockCursor = 0;
jest.mock('react', () => ({
  useEffect: (callback: () => void | (() => void), deps?: unknown[]) => {
    const slot = mockSlots[mockCursor] ?? (mockSlots[mockCursor] = {});
    mockCursor += 1;
    const previous = slot.deps;
    const changed =
      previous === undefined ||
      deps === undefined ||
      previous.length !== deps.length ||
      deps.some((dep, index) => !Object.is(dep, previous[index]));
    if (changed) {
      slot.cleanup?.();
      const cleanup = callback();
      slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
      slot.deps = deps;
    }
  },
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));

import { useCapabilities } from '../../frontend/src/hooks/useCapabilities';
import {
  getCapabilitiesSnapshot,
  resetCapabilities,
} from '../../frontend/src/services/capabilityService';

const render = () => {
  mockCursor = 0;
  return useCapabilities();
};

beforeEach(() => {
  jest.useFakeTimers();
  mockApiGet.mockReset();
  mockIsAuthenticated = true;
  mockSlots.length = 0;
  resetCapabilities();
});
afterEach(() => jest.useRealTimers());

it('retries a failed capability report until it succeeds', async () => {
  const actions = { 'skill.list': 'allow' };
  mockApiGet
    .mockResolvedValueOnce({ success: false })
    .mockResolvedValue({ success: true, data: { actions } });

  render();
  await jest.advanceTimersByTimeAsync(0);
  expect(getCapabilitiesSnapshot().status).toBe('error');

  expect(render()).toEqual({ capabilities: null, loading: false, failed: true });
  expect(mockApiGet).toHaveBeenCalledTimes(1);

  await jest.advanceTimersByTimeAsync(5000);

  expect(mockApiGet).toHaveBeenCalledTimes(2);
  expect(getCapabilitiesSnapshot()).toEqual({ capabilities: actions, status: 'ready' });
});

it('drops the report when the session ends', async () => {
  mockApiGet.mockResolvedValue({ success: true, data: { actions: { 'user.manage': 'allow' } } });

  render();
  await jest.advanceTimersByTimeAsync(0);
  expect(getCapabilitiesSnapshot().status).toBe('ready');

  mockIsAuthenticated = false;
  render();

  expect(getCapabilitiesSnapshot()).toEqual({ capabilities: null, status: 'idle' });
});
