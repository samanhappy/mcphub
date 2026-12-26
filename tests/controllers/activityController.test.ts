import { Request, Response } from 'express';

const mockFindPaginated = jest.fn();
const mockFindById = jest.fn();
const mockGetStats = jest.fn();
const mockDeleteOlderThan = jest.fn();
const mockGetDistinctServers = jest.fn();
const mockGetDistinctTools = jest.fn();
const mockGetDistinctGroups = jest.fn();
const mockGetDistinctKeyNames = jest.fn();
const mockGetDistinctUsernames = jest.fn();

const mockActivityDao = {
  findPaginated: mockFindPaginated,
  findById: mockFindById,
  getStats: mockGetStats,
  deleteOlderThan: mockDeleteOlderThan,
  getDistinctServers: mockGetDistinctServers,
  getDistinctTools: mockGetDistinctTools,
  getDistinctGroups: mockGetDistinctGroups,
  getDistinctKeyNames: mockGetDistinctKeyNames,
  getDistinctUsernames: mockGetDistinctUsernames,
};

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getActivityDao: jest.fn(() => mockActivityDao),
  isActivityLoggingEnabled: jest.fn(() => true),
}));

import {
  getActivities,
  getActivityById,
  getActivityFilterOptions,
  getActivityStats,
  deleteOldActivities,
} from '../../src/controllers/activityController.js';

const makeRes = () =>
  ({
    json: jest.fn().mockReturnThis(),
    status: jest.fn().mockReturnThis(),
    setHeader: jest.fn(),
  }) as unknown as Response;

const makeReq = (overrides: Record<string, any> = {}) =>
  ({
    query: {},
    params: {},
    user: { username: 'admin', isAdmin: true },
    ...overrides,
  }) as unknown as Request;

describe('activityController', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindPaginated.mockResolvedValue({
      data: [],
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 0,
    });
    mockGetDistinctServers.mockResolvedValue(['server-a']);
    mockGetDistinctTools.mockResolvedValue(['tool-a']);
    mockGetDistinctGroups.mockResolvedValue(['group-a']);
    mockGetDistinctKeyNames.mockResolvedValue(['key-a']);
    mockGetDistinctUsernames.mockResolvedValue(['alice']);
    mockFindById.mockResolvedValue(null);
    mockGetStats.mockResolvedValue({ total: 0 });
    mockDeleteOlderThan.mockResolvedValue(0);
  });

  it('passes username filters through to the activity DAO', async () => {
    const req = makeReq({
      query: {
        page: '1',
        limit: '20',
        username: 'alice',
      },
    });
    const res = makeRes();

    await getActivities(req, res);

    expect(mockFindPaginated).toHaveBeenCalledWith(
      1,
      20,
      expect.objectContaining({
        username: 'alice',
      }),
      undefined,
    );
  });

  it('includes usernames in filter options', async () => {
    const req = makeReq();
    const res = makeRes();

    await getActivityFilterOptions(req, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: {
        servers: ['server-a'],
        tools: ['tool-a'],
        groups: ['group-a'],
        keyNames: ['key-a'],
        usernames: ['alice'],
      },
    });
  });

  it('uses the authenticated account for personal activity queries', async () => {
    const id = 'e50f1a15-441c-43db-aea9-1ea8169e64ac';
    const req = makeReq({
      user: { id, username: 'alice', isAdmin: false },
      query: { username: 'admin', ownerId: 'other', server: 'echo' },
      params: { id: 'activity-1' },
    });
    const detail = makeRes();

    await getActivities(req, makeRes());
    await getActivityStats(req, makeRes());
    await getActivityFilterOptions(req, makeRes());
    await getActivityById(req, detail);
    await deleteOldActivities(req, makeRes());

    expect(mockFindPaginated).toHaveBeenCalledWith(1, 20, { server: 'echo' }, id);
    expect(mockGetStats).toHaveBeenCalledWith({ server: 'echo' }, id);
    for (const getDistinct of [
      mockGetDistinctServers,
      mockGetDistinctTools,
      mockGetDistinctGroups,
      mockGetDistinctKeyNames,
    ]) {
      expect(getDistinct).toHaveBeenCalledWith(id);
    }
    expect(mockGetDistinctUsernames).not.toHaveBeenCalled();
    expect(mockFindById).toHaveBeenCalledWith('activity-1', id);
    expect(detail.status).toHaveBeenCalledWith(404);
    expect(mockDeleteOlderThan).not.toHaveBeenCalled();
  });

  it('rejects non-admin access to every sensitive activity endpoint', async () => {
    const handlers = [
      [getActivities, { query: {}, params: {} }],
      [getActivityById, { query: {}, params: { id: 'activity-1' } }],
      [getActivityStats, { query: {}, params: {} }],
      [getActivityFilterOptions, { query: {}, params: {} }],
      [deleteOldActivities, { query: {}, params: {} }],
    ] as const;

    for (const [handler, overrides] of handlers) {
      const req = makeReq({
        ...overrides,
        user: { username: 'alice', isAdmin: false },
      });
      const res = makeRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        success: false,
        message: 'Admin privileges required',
      });
    }

    expect(mockFindPaginated).not.toHaveBeenCalled();
    expect(mockFindById).not.toHaveBeenCalled();
    expect(mockGetStats).not.toHaveBeenCalled();
    expect(mockDeleteOlderThan).not.toHaveBeenCalled();
    expect(mockGetDistinctServers).not.toHaveBeenCalled();
  });

  it('rejects an unparseable startDate on the activity list with 400', async () => {
    const req = makeReq({ query: { startDate: 'not-a-date' } });
    const res = makeRes();

    await getActivities(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: 'Invalid startDate' });
    expect(mockFindPaginated).not.toHaveBeenCalled();
  });

  it('rejects an unparseable endDate on the activity list with 400', async () => {
    const req = makeReq({ query: { endDate: 'not-a-date' } });
    const res = makeRes();

    await getActivities(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: 'Invalid endDate' });
    expect(mockFindPaginated).not.toHaveBeenCalled();
  });

  it('ignores an empty startDate on the activity list', async () => {
    const req = makeReq({ query: { startDate: '' } });
    const res = makeRes();

    await getActivities(req, res);

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(mockFindPaginated).toHaveBeenCalledWith(1, 20, {}, undefined);
  });

  it('rejects an unparseable startDate on the activity stats with 400', async () => {
    const req = makeReq({ query: { startDate: 'not-a-date' } });
    const res = makeRes();

    await getActivityStats(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockGetStats).not.toHaveBeenCalled();
  });

  describe('activity list pagination', () => {
    it.each([
      ['0', '20'],
      ['abc', '20'],
      ['1.5', '20'],
      ['-1', '20'],
    ])('rejects page=%p limit=%p with 400 instead of querying page 1', async (page, limit) => {
      const req = makeReq({ query: { page, limit } });
      const res = makeRes();

      await getActivities(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        success: false,
        message: 'Page number must be greater than 0',
      });
      expect(mockFindPaginated).not.toHaveBeenCalled();
    });

    it.each([
      ['1', '0'],
      ['1', 'abc'],
      ['1', '1.5'],
      ['1', '-5'],
      ['1', '101'],
    ])(
      'rejects page=%p limit=%p with 400 instead of querying the default page size',
      async (page, limit) => {
        const req = makeReq({ query: { page, limit } });
        const res = makeRes();

        await getActivities(req, res);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          success: false,
          message: 'Limit must be between 1 and 100',
        });
        expect(mockFindPaginated).not.toHaveBeenCalled();
      },
    );

    it.each([{}, { page: '', limit: '' }])(
      'keeps the default page and limit when they are omitted (%j)',
      async (query) => {
        const req = makeReq({ query });
        const res = makeRes();

        await getActivities(req, res);

        expect(res.status).not.toHaveBeenCalledWith(400);
        expect(mockFindPaginated).toHaveBeenCalledWith(1, 20, {}, undefined);
      },
    );

    it('passes a valid page and limit through to the activity DAO', async () => {
      const req = makeReq({ query: { page: '3', limit: '50' } });
      const res = makeRes();

      await getActivities(req, res);

      expect(res.status).not.toHaveBeenCalledWith(400);
      expect(mockFindPaginated).toHaveBeenCalledWith(3, 50, {}, undefined);
    });
  });

  it('passes valid date filters through to the activity DAO', async () => {
    const req = makeReq({
      query: { startDate: '2026-12-01T00:00:00.000Z', endDate: '2026-12-07T00:00:00.000Z' },
    });
    const res = makeRes();

    await getActivities(req, res);

    expect(mockFindPaginated).toHaveBeenCalledWith(
      1,
      20,
      {
        startDate: new Date('2026-12-01T00:00:00.000Z'),
        endDate: new Date('2026-12-07T00:00:00.000Z'),
      },
      undefined,
    );
  });

  describe('deleteOldActivities daysOld', () => {
    it.each(['0', 'abc', '1.5', '-3', ' '])(
      'rejects daysOld=%p with 400 instead of deleting with a default',
      async (daysOld) => {
        const res = makeRes();

        await deleteOldActivities(makeReq({ query: { daysOld } }), res);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          success: false,
          message: 'daysOld must be a positive integer',
        });
        expect(mockDeleteOlderThan).not.toHaveBeenCalled();
      },
    );

    it.each(['9007199254740991', '3000000', '800000'])(
      'rejects daysOld=%p whose cutoff date is invalid or before year 1',
      async (daysOld) => {
        const res = makeRes();

        await deleteOldActivities(makeReq({ query: { daysOld } }), res);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({ success: false, message: 'daysOld is too large' });
        expect(mockDeleteOlderThan).not.toHaveBeenCalled();
      },
    );

    it.each([
      [undefined, 30],
      ['', 30],
      ['7', 7],
      ['700000', 700000],
    ])('deletes activities older than daysOld=%p (%i days)', async (daysOld, expectedDays) => {
      jest.useFakeTimers({ now: new Date('2026-12-09T12:00:00.000Z') });
      try {
        const res = makeRes();

        await deleteOldActivities(
          makeReq({ query: daysOld === undefined ? {} : { daysOld } }),
          res,
        );

        const expected = new Date('2026-12-09T12:00:00.000Z');
        expected.setDate(expected.getDate() - expectedDays);
        expect(mockDeleteOlderThan).toHaveBeenCalledWith(expected);
        expect(res.status).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
