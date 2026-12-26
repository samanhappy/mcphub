import type { Request, Response } from 'express';

const mockGenerateOpenAPISpec = jest.fn();
const mockGetGroupByIdOrName = jest.fn();

jest.mock('../../src/services/openApiGeneratorService.js', () => ({
  generateOpenAPISpec: (...args: unknown[]) => mockGenerateOpenAPISpec(...args),
  getAvailableServers: jest.fn(),
  getToolStats: jest.fn(),
}));

jest.mock('../../src/services/mcpService.js', () => ({
  getServerByName: jest.fn(),
}));

jest.mock('../../src/services/groupService.js', () => ({
  getGroupByIdOrName: (...args: unknown[]) => mockGetGroupByIdOrName(...args),
}));

jest.mock('../../src/config/index.js', () => ({
  __esModule: true,
  default: { basePath: '', port: 3000 },
  getNameSeparator: () => '-',
}));

import { getGroupOpenAPISpec, getOpenAPISpec } from '../../src/controllers/openApiController.js';

const createRes = () =>
  ({
    setHeader: jest.fn(),
    send: jest.fn(),
    json: jest.fn(),
    status: jest.fn().mockReturnThis(),
  }) as unknown as Response;

describe('OpenAPI Controller - repeated query parameters', () => {
  beforeEach(() => {
    mockGenerateOpenAPISpec.mockReset();
    mockGenerateOpenAPISpec.mockResolvedValue({
      openapi: '3.0.3',
      info: { title: 'MCPHub API', version: '1.0.0' },
      paths: {},
    });
    mockGetGroupByIdOrName.mockReset();
  });

  it('serves the spec when servers is repeated instead of answering 500', async () => {
    const req = {
      path: '/api/openapi.json',
      query: {
        servers: ['a', 'b'],
        title: ['x', 'y'],
        serverUrl: ['http://a', 'http://b'],
        group: ['g1', 'g2'],
      },
    } as unknown as Request;
    const res = createRes();

    await getOpenAPISpec(req, res);

    expect(res.status).not.toHaveBeenCalled();
    expect(mockGenerateOpenAPISpec).toHaveBeenCalledWith(
      expect.objectContaining({
        title: undefined,
        serverUrl: undefined,
        groupFilter: undefined,
        serverFilter: undefined,
      }),
    );
  });

  it('still splits a single comma-separated servers value', async () => {
    const req = {
      path: '/api/openapi.json',
      query: { servers: 'a,b', title: 'Custom' },
    } as unknown as Request;
    const res = createRes();

    await getOpenAPISpec(req, res);

    expect(mockGenerateOpenAPISpec).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Custom', serverFilter: ['a', 'b'] }),
    );
  });

  it('uses the default group title when title is repeated', async () => {
    mockGetGroupByIdOrName.mockResolvedValue({ id: 'g1', name: 'tools' });
    const req = {
      path: '/api/tools/openapi.json',
      params: { name: 'tools' },
      query: { title: ['x', 'y'], version: ['1', '2'] },
    } as unknown as Request;
    const res = createRes();

    await getGroupOpenAPISpec(req, res);

    expect(mockGenerateOpenAPISpec).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'tools Group MCP API', version: undefined }),
    );
  });
});
