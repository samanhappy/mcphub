const apiGet = jest.fn();
jest.mock('../../frontend/src/utils/fetchInterceptor', () => ({
  apiGet: (...args: unknown[]) => apiGet(...args),
}));
import {
  canPerform,
  getCapabilitiesSnapshot,
  loadCapabilities,
  resetCapabilities,
} from '../../frontend/src/services/capabilityService';

beforeEach(() => {
  apiGet.mockReset();
  resetCapabilities();
});

it('caches a successful report for the session', async () => {
  const actions = { 'user.manage': 'deny', 'skill.list': 'allow' };
  apiGet.mockResolvedValue({ success: true, data: { actions } });

  await loadCapabilities();
  await loadCapabilities();

  expect(apiGet).toHaveBeenCalledTimes(1);
  expect(getCapabilitiesSnapshot()).toEqual({ capabilities: actions, status: 'ready' });
  expect(canPerform('skill.list', getCapabilitiesSnapshot().capabilities)).toBe(true);
  expect(canPerform('user.manage', getCapabilitiesSnapshot().capabilities)).toBe(false);
});

it('reports a failed load as an error instead of caching an empty report', async () => {
  apiGet.mockResolvedValue({ success: false, message: 'network error' });

  await loadCapabilities();

  expect(getCapabilitiesSnapshot()).toEqual({ capabilities: null, status: 'error' });
  expect(canPerform('skill.list', getCapabilitiesSnapshot().capabilities)).toBe(false);
});

it('recovers on a later attempt after a failed load', async () => {
  const actions = { 'skill.list': 'allow' };
  apiGet
    .mockResolvedValueOnce({ success: false })
    .mockResolvedValue({ success: true, data: { actions } });

  await loadCapabilities();
  expect(getCapabilitiesSnapshot().status).toBe('error');

  await loadCapabilities();

  expect(apiGet).toHaveBeenCalledTimes(2);
  expect(getCapabilitiesSnapshot()).toEqual({ capabilities: actions, status: 'ready' });
});

it('treats a rejected request as a recoverable failure', async () => {
  apiGet.mockRejectedValue(new Error('offline'));

  await loadCapabilities();

  expect(getCapabilitiesSnapshot()).toEqual({ capabilities: null, status: 'error' });
});

it('ignores a response that outlived its session', async () => {
  let resolveRequest: (value: unknown) => void = () => {};
  apiGet.mockReturnValue(
    new Promise((resolve) => {
      resolveRequest = resolve;
    }),
  );

  const pending = loadCapabilities();
  resetCapabilities();
  resolveRequest({ success: true, data: { actions: { 'user.manage': 'allow' } } });
  await pending;

  expect(getCapabilitiesSnapshot()).toEqual({ capabilities: null, status: 'idle' });
});
