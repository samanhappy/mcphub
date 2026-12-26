import { canServeToolRequests, shouldAdvertiseServer } from '../../src/utils/serverAvailability.js';

const server = (fields: Record<string, unknown>) => ({ name: 's', tools: [], ...fields }) as any;

describe('canServeToolRequests', () => {
  it('accepts a connected server and an idle on-demand one', () => {
    expect(canServeToolRequests(server({ status: 'connected' }))).toBe(true);
    expect(
      canServeToolRequests(server({ status: 'disconnected', config: { startOnDemand: true } })),
    ).toBe(true);
  });

  it('rejects a disconnected server that cannot be woken, and any disabled server', () => {
    expect(canServeToolRequests(server({ status: 'disconnected', config: {} }))).toBe(false);
    expect(canServeToolRequests(server({ status: 'oauth_required' }))).toBe(false);
    expect(canServeToolRequests(server({ status: 'connected', enabled: false }))).toBe(false);
    expect(
      canServeToolRequests(
        server({ status: 'disconnected', enabled: false, config: { startOnDemand: true } }),
      ),
    ).toBe(false);
  });
});

describe('shouldAdvertiseServer', () => {
  it('advertises a connected server and a sleeping on-demand one', () => {
    expect(shouldAdvertiseServer(server({ status: 'connected', error: null }))).toBe(true);
    expect(
      shouldAdvertiseServer(
        server({ status: 'disconnected', error: null, config: { startOnDemand: true } }),
      ),
    ).toBe(true);
  });

  it('omits an on-demand server whose last start failed', () => {
    expect(
      shouldAdvertiseServer(
        server({
          status: 'disconnected',
          error: 'Failed to start on-demand server: spawn ENOENT',
          config: { startOnDemand: true },
        }),
      ),
    ).toBe(false);
  });

  it('omits disconnected, errored, OAuth-pending and disabled servers', () => {
    expect(shouldAdvertiseServer(server({ status: 'disconnected', error: null }))).toBe(false);
    expect(
      shouldAdvertiseServer(
        server({ status: 'disconnected', error: 'Keep-alive failed: timeout' }),
      ),
    ).toBe(false);
    expect(shouldAdvertiseServer(server({ status: 'oauth_required', error: null }))).toBe(false);
    expect(shouldAdvertiseServer(server({ status: 'connected', enabled: false }))).toBe(false);
    expect(
      shouldAdvertiseServer(
        server({ status: 'disconnected', enabled: false, config: { startOnDemand: true } }),
      ),
    ).toBe(false);
  });
});
