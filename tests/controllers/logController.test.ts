import { Request, Response } from 'express';

const mockGetLogs = jest.fn();
const mockClearLogs = jest.fn();
const mockSubscribeToStream = jest.fn();

jest.mock('../../src/services/logService.js', () => ({
  __esModule: true,
  default: {
    getLogs: mockGetLogs,
    clearLogs: mockClearLogs,
    subscribeToStream: mockSubscribeToStream,
  },
}));

import { clearLogs, getAllLogs, streamLogs } from '../../src/controllers/logController.js';

const makeRes = () =>
  ({
    json: jest.fn().mockReturnThis(),
    status: jest.fn().mockReturnThis(),
    writeHead: jest.fn(),
    write: jest.fn(),
  }) as unknown as Response;

const makeReq = () =>
  ({
    user: { username: 'alice', isAdmin: false },
    on: jest.fn(),
  }) as unknown as Request;

describe('logController authorization', () => {
  it('rejects non-admin access to log read, clear, and stream endpoints', async () => {
    const handlers = [getAllLogs, clearLogs, streamLogs];

    for (const handler of handlers) {
      const res = makeRes();

      await handler(makeReq(), res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        success: false,
        message: 'Admin privileges required',
      });
    }

    expect(mockGetLogs).not.toHaveBeenCalled();
    expect(mockClearLogs).not.toHaveBeenCalled();
    expect(mockSubscribeToStream).not.toHaveBeenCalled();
  });
});

describe('logController server filter', () => {
  const makeAdminReq = (query: Record<string, unknown> = {}) =>
    ({
      user: { username: 'admin', isAdmin: true },
      query,
      on: jest.fn(),
    }) as unknown as Request;

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetLogs.mockReturnValue([]);
  });

  it('returns every log when no server is given', async () => {
    const res = makeRes();

    await getAllLogs(makeAdminReq(), res);

    expect(mockGetLogs).toHaveBeenCalledWith(undefined);
    expect(res.json).toHaveBeenCalledWith({ success: true, data: [] });
  });

  it('returns the logs of the requested server', async () => {
    const logs = [{ timestamp: 1, type: 'info', source: 'main', message: 'x', serverName: 'a' }];
    mockGetLogs.mockReturnValue(logs);
    const res = makeRes();

    await getAllLogs(makeAdminReq({ server: 'a' }), res);

    expect(mockGetLogs).toHaveBeenCalledWith('a');
    expect(res.json).toHaveBeenCalledWith({ success: true, data: logs });
  });

  it.each([
    ['repeated', ['a', 'b']],
    ['empty', ''],
  ])('rejects a %s server parameter instead of returning every log', async (_label, server) => {
    for (const handler of [getAllLogs, streamLogs]) {
      const res = makeRes();

      await handler(makeAdminReq({ server }), res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.writeHead).not.toHaveBeenCalled();
    }
    expect(mockGetLogs).not.toHaveBeenCalled();
    expect(mockSubscribeToStream).not.toHaveBeenCalled();
  });

  it('streams only the events of the requested server', async () => {
    mockGetLogs.mockReturnValue([{ message: 'earlier', serverName: 'a' }]);
    const res = makeRes();

    await streamLogs(makeAdminReq({ server: 'a' }), res);

    expect(mockGetLogs).toHaveBeenCalledWith('a');
    const listener = mockSubscribeToStream.mock.calls[0][0] as (event: unknown) => void;
    listener({ type: 'log', log: { message: 'mine', serverName: 'a' } });
    listener({ type: 'log', log: { message: 'other', serverName: 'b' } });
    listener({ type: 'log', log: { message: 'hub' } });
    listener({
      type: 'embedding-sync-progress',
      progress: { serverName: 'a', current: 1, total: 2, status: 'in_progress' },
    });
    listener({
      type: 'embedding-sync-progress',
      progress: { serverName: 'b', current: 1, total: 2, status: 'in_progress' },
    });

    const written = (res.write as jest.Mock).mock.calls.map(([chunk]) => String(chunk));
    expect(written).toHaveLength(3);
    expect(written[0]).toContain('"type":"initial"');
    expect(written[1]).toContain('"message":"mine"');
    expect(written[2]).toContain('"serverName":"a"');
  });

  it('streams every event when no server is given', async () => {
    const res = makeRes();

    await streamLogs(makeAdminReq(), res);

    const listener = mockSubscribeToStream.mock.calls[0][0] as (event: unknown) => void;
    listener({ type: 'log', log: { message: 'other', serverName: 'b' } });
    listener({ type: 'log', log: { message: 'hub' } });

    expect(res.write).toHaveBeenCalledTimes(3);
  });
});
