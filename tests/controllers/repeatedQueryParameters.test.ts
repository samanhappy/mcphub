import type { Request, Response } from 'express';

const mockSearchCloudServers = jest.fn();

jest.mock('../../src/services/cloudService.js', () => ({
  getCloudServers: jest.fn(),
  getCloudServerByName: jest.fn(),
  getCloudServerTools: jest.fn(),
  callCloudServerTool: jest.fn(),
  getCloudCategories: jest.fn(),
  getCloudTags: jest.fn(),
  searchCloudServers: (...args: unknown[]) => mockSearchCloudServers(...args),
  filterCloudServersByCategory: jest.fn(),
  filterCloudServersByTag: jest.fn(),
}));

import { searchCloudServersByQuery } from '../../src/controllers/cloudController.js';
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

  it('answers 400 for a repeated cloud search query instead of 500', async () => {
    await searchCloudServersByQuery({ query: { query: ['a', 'b'] } } as unknown as Request, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(mockSearchCloudServers).not.toHaveBeenCalled();
  });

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
