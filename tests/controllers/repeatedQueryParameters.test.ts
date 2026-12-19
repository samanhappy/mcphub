import type { Request, Response } from 'express';

import {
  getRegistryServerVersion,
  getRegistryServerVersions,
} from '../../src/controllers/registryController.js';

// Express parses ?name=a&name=b into an array.
describe('repeated query parameters', () => {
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
    ['getRegistryServerVersions', getRegistryServerVersions, { serverName: ['a', 'b'] }],
    [
      'getRegistryServerVersion',
      getRegistryServerVersion,
      { serverName: ['a', 'b'], version: '1.0.0' },
    ],
    [
      'getRegistryServerVersion (version)',
      getRegistryServerVersion,
      { serverName: 'io.example/server', version: ['1.0.0', '2.0.0'] },
    ],
  ])('%s answers 400 for a repeated name or version', async (_name, handler, query) => {
    await handler({ query } as unknown as Request, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(upstream).not.toHaveBeenCalled();
  });
});
