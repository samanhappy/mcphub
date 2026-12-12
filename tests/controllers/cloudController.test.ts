import express, { Request, Response } from 'express';
import request from 'supertest';
import { authenticatedRouteRateLimiter } from '../../src/utils/rateLimit.js';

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
      serverName: 'org/cloud-server',
      toolName: 'search/docs',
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
    const oversizedServer = `${'a'.repeat(300)}\0\n\r`;
    const oversizedTool = `bad\0\n${'t'.repeat(300)}`;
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
});

describe('cloudController Express route parameter decoding', () => {
  const createTestApp = (user: { username: string; isAdmin: boolean }) => {
    const app = express();
    app.use(express.json());
    app.use('/api', authenticatedRouteRateLimiter, (req, _res, next) => {
      (req as any).user = user;
      next();
    });
    app.post('/api/cloud/servers/:serverName/tools/:toolName/call', callCloudTool);
    return app;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockLogToolCall.mockResolvedValue(undefined);
  });

  it('preserves slashes, literal percent signs, and literal percent escapes decoded once by Express', async () => {
    mockCallCloudServerTool.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const app = createTestApp({ username: 'admin', isAdmin: true });

    const serverName = 'org/server%2Fprod';
    const toolName = 'calc_100%_rate%2Ftest';
    const res = await request(app)
      .post(
        `/api/cloud/servers/${encodeURIComponent(serverName)}/tools/${encodeURIComponent(toolName)}/call`,
      )
      .send({ arguments: { value: 42 } });

    expect(res.status).toBe(200);
    expect(mockCallCloudServerTool).toHaveBeenCalledWith(serverName, toolName, { value: 42 });
    expect(mockLogToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        server: `cloud:${serverName}`,
        tool: toolName,
        status: 'success',
        username: 'admin',
      }),
    );
  });

  it('preserves Express-decoded names with literal percent signs in denial audit logs', async () => {
    const app = createTestApp({ username: 'alice', isAdmin: false });
    const serverName = 'org/cloud%2Fserver';
    const toolName = 'calc_100%';

    const res = await request(app)
      .post(
        `/api/cloud/servers/${encodeURIComponent(serverName)}/tools/${encodeURIComponent(toolName)}/call`,
      )
      .send({ arguments: { secret: 'ignored' } });

    expect(res.status).toBe(403);
    expect(mockCallCloudServerTool).not.toHaveBeenCalled();
    expect(mockLogToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        server: `cloud:${serverName}`,
        tool: toolName,
        status: 'error',
        username: 'alice',
        policy: { decision: 'deny', reason: 'admin-required' },
      }),
    );
  });

  it('lets Express reject malformed wire percent-encoding with 400 before invoking callCloudServerTool', async () => {
    const app = createTestApp({ username: 'admin', isAdmin: true });

    const res = await request(app)
      .post('/api/cloud/servers/%E0%A4%A/tools/tool/call')
      .send({ arguments: {} });

    expect(res.status).toBe(400);
    expect(mockCallCloudServerTool).not.toHaveBeenCalled();
  });
});
