import type { Request, Response } from 'express';

const mockGetServerByName = jest.fn();
const mockHandleCallToolRequest = jest.fn();
const mockFindBearerScopeGroup = jest.fn();

jest.mock('../../src/services/mcpService.js', () => ({
  getServerByName: (...args: unknown[]) => mockGetServerByName(...args),
  handleCallToolRequest: (...args: unknown[]) => mockHandleCallToolRequest(...args),
}));
jest.mock('../../src/services/openApiGeneratorService.js', () => ({}));
jest.mock('../../src/services/groupService.js', () => ({}));
jest.mock('../../src/config/index.js', () => ({ getNameSeparator: () => '-' }));
jest.mock('../../src/services/sseService.js', () => ({
  findBearerScopeGroup: (...args: unknown[]) => mockFindBearerScopeGroup(...args),
}));
jest.mock('../../src/dao/index.js', () => ({
  getServerDao: () => ({ findById: async () => null }),
  getSystemConfigDao: () => ({ get: async () => ({ routing: {} }) }),
}));
jest.mock('../../src/utils/groupAccess.js', () => ({ canAccessGroupRoute: () => true }));

import { executeToolViaOpenAPI } from '../../src/controllers/openApiController.js';

// Express decodes route params once, so these are the values a client gets by
// encoding each name once, as the generated OpenAPI spec does.
const callTool = async (params: Record<string, string>) => {
  const req = { method: 'POST', params, body: {}, headers: {} } as unknown as Request;
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;
  await executeToolViaOpenAPI(req, res);
  return res;
};

describe('executeToolViaOpenAPI route names', () => {
  const result = { content: [{ type: 'text', text: 'ok' }] };

  beforeEach(() => {
    jest.clearAllMocks();
    mockHandleCallToolRequest.mockResolvedValue(result);
  });

  it('looks up a group whose name contains a percent-escape by that name', async () => {
    const group = { id: 'group-1', name: 'a%41', servers: [{ name: 'example', tools: 'all' }] };
    mockFindBearerScopeGroup.mockImplementation(async (name: string) =>
      name === 'a%41' ? group : undefined,
    );
    mockGetServerByName.mockReturnValue({ tools: [{ name: 'example-lookup' }] });

    const res = await callTool({ name: 'a%41', serverName: 'example', toolName: 'lookup' });

    expect(mockFindBearerScopeGroup).toHaveBeenCalledWith('a%41');
    expect(res.status).not.toHaveBeenCalled();
    expect(mockHandleCallToolRequest).toHaveBeenCalledWith(
      { params: { name: 'example-lookup', arguments: {} } },
      { sessionId: expect.stringMatching(/^rest-/), server: 'example', headers: {} },
      'group-1',
    );
    expect(res.json).toHaveBeenCalledWith(result);
  });

  it('calls a tool whose name contains a literal percent sign', async () => {
    mockGetServerByName.mockReturnValue({ tools: [{ name: 'example-100%' }] });

    const res = await callTool({ serverName: 'example', toolName: '100%' });

    expect(res.status).not.toHaveBeenCalled();
    expect(mockHandleCallToolRequest).toHaveBeenCalledWith(
      { params: { name: 'example-100%', arguments: {} } },
      { sessionId: expect.stringMatching(/^rest-/), server: 'example', headers: {} },
    );
    expect(res.json).toHaveBeenCalledWith(result);
  });

  it('calls a tool on a server whose name contains a literal percent sign', async () => {
    // Express decodes the server-name route param once, so a server literally
    // named "50%off" reaches the handler as "50%off". Decoding it a second time
    // throws URIError ("%of" is not a valid escape) and turns the call into a 500.
    mockGetServerByName.mockReturnValue({ tools: [{ name: '50%off-lookup' }] });

    const res = await callTool({ serverName: '50%off', toolName: 'lookup' });

    expect(res.status).not.toHaveBeenCalled();
    expect(mockGetServerByName).toHaveBeenCalledWith('50%off');
    expect(mockHandleCallToolRequest).toHaveBeenCalledWith(
      { params: { name: '50%off-lookup', arguments: {} } },
      { sessionId: expect.stringMatching(/^rest-/), server: '50%off', headers: {} },
    );
    expect(res.json).toHaveBeenCalledWith(result);
  });
});
