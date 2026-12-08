const mockAxiosPost = jest.fn();
jest.mock('axios', () => ({
  post: mockAxiosPost,
}));
jest.mock('../../src/dao/index.js', () => ({
  getSystemConfigDao: () => ({
    get: jest.fn().mockResolvedValue({ mcpRouter: { apiKey: 'test-key' } }),
  }),
}));

import { getCloudServers, getCloudServerTools } from '../../src/services/cloudService.js';

describe('cloudService MCPRouter catalog requests', () => {
  beforeEach(() => {
    mockAxiosPost.mockReset();
  });

  // axios waits forever by default (timeout 0), so a stalled MCPRouter would hang the cloud market.
  it('sets a request timeout on list-servers', async () => {
    mockAxiosPost.mockResolvedValue({ data: { code: 0, data: { servers: [] } } });

    await getCloudServers();

    expect(mockAxiosPost.mock.calls[0][0]).toMatch(/\/list-servers$/);
    expect(mockAxiosPost.mock.calls[0][2]).toMatchObject({ timeout: expect.any(Number) });
    expect(mockAxiosPost.mock.calls[0][2].timeout).toBeGreaterThan(0);
  });

  it('sets a request timeout on list-tools', async () => {
    mockAxiosPost.mockResolvedValue({ data: { code: 0, data: { tools: [] } } });

    await getCloudServerTools('server-key');

    expect(mockAxiosPost.mock.calls[0][0]).toMatch(/\/list-tools$/);
    expect(mockAxiosPost.mock.calls[0][2]).toMatchObject({ timeout: expect.any(Number) });
    expect(mockAxiosPost.mock.calls[0][2].timeout).toBeGreaterThan(0);
  });
});
