import type { Request, Response } from 'express';
import {
  getAllRegistryServers,
  getRegistryServerVersion,
  getRegistryServerVersions,
} from '../../src/controllers/registryController.js';

describe('official Registry proxy', () => {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const res = { json, status } as unknown as Response;
  let upstream: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    upstream = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ servers: [] }),
    } as globalThis.Response);
  });

  afterEach(() => upstream.mockRestore());

  it.each([
    ['10', '10'],
    ['0', null],
    ['10abc', null],
    ['1.5', null],
  ])('forwards limit=%s only for positive integers', async (limit, expected) => {
    await getAllRegistryServers({ query: { limit } } as unknown as Request, res);

    const url = new URL(upstream.mock.calls[0][0]);
    expect(url.searchParams.get('limit')).toBe(expected);
  });

  it.each([
    ['getAllRegistryServers', getAllRegistryServers, {}],
    ['getRegistryServerVersions', getRegistryServerVersions, { serverName: 'io.example/server' }],
    [
      'getRegistryServerVersion',
      getRegistryServerVersion,
      { serverName: 'io.example/server', version: '1.0.0' },
    ],
  ])('%s gives the upstream request a deadline', async (_name, handler, query) => {
    await handler({ query } as unknown as Request, res);

    expect(upstream).toHaveBeenCalledTimes(1);
    const [, init] = upstream.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeDefined();
    expect(json).toHaveBeenCalledWith({ success: true, data: { servers: [] } });
  });

  it('answers with an error when the Registry does not respond in time', async () => {
    upstream.mockRejectedValue(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    );

    await getAllRegistryServers({ query: {} } as unknown as Request, res);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
  });
});
