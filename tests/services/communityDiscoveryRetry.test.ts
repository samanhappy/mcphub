import {
  discoveryFailureKind,
  retryToolDiscovery,
} from '../../src/services/communityDiscoveryRetry.js';
import { revalidateUpstreamList } from '../../src/services/upstreamListRefresh.js';

const failure = (status: number) => Object.assign(new Error('synthetic'), { status });
const options = () => ({ current: () => true, pause: jest.fn().mockResolvedValue(undefined) });

describe('bounded modern tools/list retry', () => {
  it.each([408, 500, 502, 503, 504])('recovers HTTP %s once', async (status) => {
    const list = jest.fn().mockRejectedValueOnce(failure(status)).mockResolvedValueOnce({ tools: [] });
    const opts = options();
    expect(await retryToolDiscovery(list, opts)).toEqual({ tools: [] });
    expect(list).toHaveBeenCalledTimes(2);
    expect(opts.pause).toHaveBeenCalledWith(250);
  });

  it.each([400, 401, 403, 404, 409, 422, 429])('does not retry HTTP %s', async (status) => {
    const error = failure(status);
    const list = jest.fn().mockRejectedValue(error);
    await expect(retryToolDiscovery(list, options())).rejects.toBe(error);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('handles network reset and keeps raw errors out of diagnostics', async () => {
    const error = Object.assign(new Error('private data'), { cause: { code: 'ECONNRESET' } });
    const list = jest.fn().mockRejectedValueOnce(error).mockResolvedValue('fresh');
    const onRetry = jest.fn();
    expect(await retryToolDiscovery(list, { ...options(), onRetry })).toBe('fresh');
    expect(onRetry).toHaveBeenCalledWith('transient-network');
    expect(discoveryFailureKind(error)).toBe('transient-network');
  });

  it('does not retry cancellations or unclassified errors', async () => {
    for (const error of [
      Object.assign(new Error(), { name: 'AbortError' }),
      Object.assign(new Error(), { code: 'INVALID_RESULT' }),
      Object.assign(new Error(), { status: 401, cause: { code: 'ECONNRESET' } }),
      new Error('HTTP 503 in untrusted message'),
    ]) {
      const list = jest.fn().mockRejectedValue(error);
      await expect(retryToolDiscovery(list, options())).rejects.toBe(error);
      expect(list).toHaveBeenCalledTimes(1);
    }
  });

  it('fails closed after a persistent transient error', async () => {
    const error = failure(503);
    const list = jest.fn().mockRejectedValue(error);
    await expect(retryToolDiscovery(list, options())).rejects.toBe(error);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('does not retry when runtime identity changed during the delay', async () => {
    const error = failure(503);
    const list = jest.fn().mockRejectedValue(error);
    let current = true;
    await expect(retryToolDiscovery(list, {
      current: () => current,
      pause: async () => { current = false; },
    })).rejects.toBe(error);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('does not start a new attempt past the time gate', async () => {
    const list = jest.fn().mockRejectedValue(failure(503));
    let now = 0;
    await expect(retryToolDiscovery(list, {
      current: () => true, now: () => now,
      pause: async () => { now = 8000; },
    })).rejects.toThrow('synthetic');
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('coalesces same-client refreshes, never different identities', async () => {
    const clientA = {};
    const clientB = {};
    const listA = jest.fn().mockRejectedValueOnce(failure(503)).mockResolvedValue(undefined);
    const listB = jest.fn().mockResolvedValue(undefined);
    const a = () => retryToolDiscovery(listA, options());
    const b = () => retryToolDiscovery(listB, options());
    await Promise.all([
      revalidateUpstreamList(clientA, 'tools', a),
      revalidateUpstreamList(clientA, 'tools', a),
      revalidateUpstreamList(clientB, 'tools', b),
    ]);
    expect(listA).toHaveBeenCalledTimes(2);
    expect(listB).toHaveBeenCalledTimes(1);
  });
});
