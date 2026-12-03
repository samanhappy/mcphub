import { Request, Response } from 'express';

const mockCallCloudServerTool = jest.fn();
const mockLogToolCall = jest.fn();

jest.mock('../../src/services/cloudService.js', () => ({
  getCloudServers: jest.fn(),
  getCloudServerByName: jest.fn(),
  getCloudServerTools: jest.fn(),
  callCloudServerTool: (...args: unknown[]) => mockCallCloudServerTool(...args),
  getCloudCategories: jest.fn(),
  getCloudTags: jest.fn(),
  searchCloudServers: jest.fn(),
  filterCloudServersByCategory: jest.fn(),
  filterCloudServersByTag: jest.fn(),
}));

jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: () => ({
    logToolCall: (...args: unknown[]) => mockLogToolCall(...args),
  }),
}));

import { callCloudTool } from '../../src/controllers/cloudController.js';

const makeRes = () => {
  const res = {
    json: jest.fn().mockReturnThis(),
    status: jest.fn().mockReturnThis(),
  };
  return res as unknown as Response;
};

const makeReq = (overrides: Record<string, unknown> = {}) =>
  ({
    params: {
      serverName: 'org%2Fcloud-server',
      toolName: 'search%2Fdocs',
    },
    body: {
      arguments: { query: 'mcp' },
    },
    ip: '127.0.0.1',
    user: { username: 'alice', isAdmin: false },
    ...overrides,
  }) as unknown as Request;

describe('cloudController callCloudTool authorization and audit', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLogToolCall.mockResolvedValue(undefined);
  });

  it('rejects non-admin callers with 403 without invoking MCPRouter and records a deny audit entry', async () => {
    const res = makeRes();
    await callCloudTool(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: 'Admin privileges required',
    });
    expect(mockCallCloudServerTool).not.toHaveBeenCalled();
    expect(mockLogToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        server: 'cloud:org/cloud-server',
        tool: 'search/docs',
        status: 'error',
        username: 'alice',
        sourceIp: '127.0.0.1',
        policy: { decision: 'deny', reason: 'admin-required' },
        errorMessage: 'Admin privileges required',
      }),
    );
    expect(mockLogToolCall.mock.calls[0][0].input).toBeUndefined();
  });

  it('rejects unauthenticated callers with 403 without invoking MCPRouter', async () => {
    const res = makeRes();
    await callCloudTool(makeReq({ user: undefined }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockCallCloudServerTool).not.toHaveBeenCalled();
  });

  it('allows admin callers and records a success activity log with caller identity', async () => {
    mockCallCloudServerTool.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const res = makeRes();

    await callCloudTool(
      makeReq({
        user: { username: 'admin', isAdmin: true },
        bearerKey: { id: 'key-1', name: 'OpsKey' },
      }),
      res,
    );

    expect(mockCallCloudServerTool).toHaveBeenCalledWith('org/cloud-server', 'search/docs', {
      query: 'mcp',
    });
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: { content: [{ type: 'text', text: 'ok' }] },
    });
    expect(mockLogToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        server: 'cloud:org/cloud-server',
        tool: 'search/docs',
        status: 'success',
        input: { query: 'mcp' },
        output: { content: [{ type: 'text', text: 'ok' }] },
        username: 'admin',
        keyId: 'key-1',
        keyName: 'OpsKey',
        sourceIp: '127.0.0.1',
      }),
    );
  });

  it('records an error activity log when an admin cloud tool call fails upstream', async () => {
    mockCallCloudServerTool.mockRejectedValue(new Error('Upstream timeout'));
    const res = makeRes();

    await callCloudTool(
      makeReq({
        user: { username: 'admin', isAdmin: true },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(500);
    expect(mockLogToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        server: 'cloud:org/cloud-server',
        tool: 'search/docs',
        status: 'error',
        input: { query: 'mcp' },
        username: 'admin',
        sourceIp: '127.0.0.1',
        errorMessage: expect.stringContaining('Upstream timeout'),
      }),
    );
  });

  it('records an error activity log when MCPRouter returns a tool-level isError result', async () => {
    mockCallCloudServerTool.mockResolvedValue({
      isError: true,
      content: [{ type: 'text', text: 'tool failed' }],
    });
    const res = makeRes();

    await callCloudTool(
      makeReq({
        user: { username: 'admin', isAdmin: true },
      }),
      res,
    );

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: {
        isError: true,
        content: [{ type: 'text', text: 'tool failed' }],
      },
    });
    expect(mockLogToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        server: 'cloud:org/cloud-server',
        tool: 'search/docs',
        status: 'error',
        errorMessage: 'Tool returned error response',
      }),
    );
  });

  it('sanitizes control characters and clamps oversized audit identifiers on denied calls', async () => {
    const oversizedServer = `${'a'.repeat(300)}%00%0a%0d`;
    const oversizedTool = `bad%00%0a${'t'.repeat(300)}`;
    const res = makeRes();

    await callCloudTool(
      makeReq({
        params: {
          serverName: oversizedServer,
          toolName: oversizedTool,
        },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockCallCloudServerTool).not.toHaveBeenCalled();
    expect(mockLogToolCall).toHaveBeenCalledTimes(1);
    const auditEntry = mockLogToolCall.mock.calls[0][0];
    expect(auditEntry.server.startsWith('cloud:')).toBe(true);
    expect(auditEntry.server.length).toBe(255);
    expect(auditEntry.tool.length).toBe(255);
    const hasControlChars = (value: string) =>
      [...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
    expect(hasControlChars(auditEntry.server)).toBe(false);
    expect(hasControlChars(auditEntry.tool)).toBe(false);
    expect(auditEntry.tool.startsWith('badttt')).toBe(true);
  });

  it('returns 400 on malformed percent-encoded parameters for admins', async () => {
    const res = makeRes();

    await callCloudTool(
      makeReq({
        user: { username: 'admin', isAdmin: true },
        params: { serverName: '%E0%A4%A', toolName: 'tool' },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockCallCloudServerTool).not.toHaveBeenCalled();
  });
});
