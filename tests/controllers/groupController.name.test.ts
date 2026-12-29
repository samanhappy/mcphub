import { Request, Response } from 'express';

jest.mock('../../src/dao/index.js', () => ({
  getGroupDao: jest.fn(),
  getUserDao: jest.fn(),
}));

jest.mock('../../src/services/groupService.js', () => ({
  createGroup: jest.fn(async (name: string, description: string, servers: unknown) => ({
    id: 'g1',
    name,
    description,
    servers,
  })),
  updateGroup: jest.fn(async (id: string, data: object) => ({ id, name: id, ...data })),
  updateGroupServers: jest.fn(async (id: string, servers: unknown) => ({ id, name: id, servers })),
  presentGroup: jest.fn(async (group: unknown) => group),
}));

import {
  batchCreateGroups,
  createNewGroup,
  updateExistingGroup,
  updateGroupServersBatch,
} from '../../src/controllers/groupController.js';
import { createGroup, updateGroup, updateGroupServers } from '../../src/services/groupService.js';

const mockResponse = () => {
  const res = {} as Response;
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const MESSAGE = 'Group name must be a non-empty string';
const INVALID_NAMES: Array<[string, unknown]> = [
  ['an empty string', ''],
  ['whitespace only', '   '],
  ['a number', 42],
  ['an object', { en: 'g' }],
];

describe('groupController name validation', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(INVALID_NAMES)('rejects %s on create', async (_label, name) => {
    const res = mockResponse();
    await createNewGroup({ body: { name } } as Request, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: MESSAGE });
    expect(createGroup).not.toHaveBeenCalled();
  });

  it('still reports a missing name on create', async () => {
    const res = mockResponse();
    await createNewGroup({ body: {} } as Request, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: 'Group name is required' });
    expect(createGroup).not.toHaveBeenCalled();
  });

  it('stores the trimmed name on create', async () => {
    const res = mockResponse();
    await createNewGroup({ body: { name: '  team  ' } } as Request, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect((createGroup as jest.Mock).mock.calls[0][0]).toBe('team');
  });

  it.each(INVALID_NAMES)('rejects %s on update', async (_label, name) => {
    const res = mockResponse();
    await updateExistingGroup({ params: { id: 'g1' }, body: { name } } as unknown as Request, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: MESSAGE });
    expect(updateGroup).not.toHaveBeenCalled();
  });

  it('stores the trimmed name on rename', async () => {
    const res = mockResponse();
    await updateExistingGroup(
      { params: { id: 'g1' }, body: { name: '  renamed ' } } as unknown as Request,
      res,
    );

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(updateGroup).toHaveBeenCalledWith('g1', { name: 'renamed' });
  });

  it('leaves the name alone when an update omits it', async () => {
    const res = mockResponse();
    await updateExistingGroup(
      { params: { id: 'g1' }, body: { description: 'd' } } as unknown as Request,
      res,
    );

    expect(updateGroup).toHaveBeenCalledWith('g1', { description: 'd' });
  });

  it('reports a missing name in a batch create as required', async () => {
    const res = mockResponse();
    await batchCreateGroups({ body: { groups: [{}, { name: null }] } } as Request, res);

    const body = (res.json as jest.Mock).mock.calls[0][0];
    expect(body.results).toEqual([
      { name: 'unknown', success: false, message: 'Group name is required' },
      { name: 'unknown', success: false, message: 'Group name is required' },
    ]);
    expect(createGroup).not.toHaveBeenCalled();
  });

  it('rejects whitespace-only names and trims valid ones in a batch create', async () => {
    const res = mockResponse();
    await batchCreateGroups(
      { body: { groups: [{ name: '  ok  ' }, { name: '   ' }] } } as Request,
      res,
    );

    const body = (res.json as jest.Mock).mock.calls[0][0];
    expect(body.results).toEqual([
      { name: 'ok', success: true, message: 'Group created successfully' },
      { name: 'unknown', success: false, message: MESSAGE },
    ]);
    expect(createGroup).toHaveBeenCalledTimes(1);
    expect((createGroup as jest.Mock).mock.calls[0][0]).toBe('ok');
  });

  it('reports a non-object entry in a batch create as a failed item', async () => {
    const res = mockResponse();
    await batchCreateGroups(
      { body: { groups: [{ name: 'ok' }, null, 'team'] } } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(207);
    const body = (res.json as jest.Mock).mock.calls[0][0];
    expect(body.results).toEqual([
      { name: 'ok', success: true, message: 'Group created successfully' },
      { name: 'unknown', success: false, message: 'Group entry must be an object' },
      { name: 'unknown', success: false, message: 'Group entry must be an object' },
    ]);
    expect(createGroup).toHaveBeenCalledTimes(1);
  });

  it('rejects non-object server entries in a batch create like a single create', async () => {
    const res = mockResponse();
    await batchCreateGroups(
      { body: { groups: [{ name: 'team', servers: ['fetch', null] }] } } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    const body = (res.json as jest.Mock).mock.calls[0][0];
    expect(body.results).toEqual([
      {
        name: 'team',
        success: false,
        message: 'Group server entries must be strings or objects',
      },
    ]);
    expect(createGroup).not.toHaveBeenCalled();
  });

  it.each([
    ['null', [null]],
    ['a number', [123]],
    ['a boolean', [true]],
    ['a mixed array containing null', ['fetch', null]],
  ])(
    'rejects %s in updateGroupServersBatch instead of passing it through',
    async (_label, servers) => {
      const res = mockResponse();
      await updateGroupServersBatch(
        { params: { id: 'g1' }, body: { servers } } as unknown as Request,
        res,
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        success: false,
        message: 'Group server entries must be strings or objects',
      });
      expect(updateGroupServers).not.toHaveBeenCalled();
    },
  );

  it('rejects an empty server name in updateGroupServersBatch without writing', async () => {
    const res = mockResponse();
    await updateGroupServersBatch(
      { params: { id: 'g1' }, body: { servers: [''] } } as unknown as Request,
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(updateGroupServers).not.toHaveBeenCalled();
  });

  it('allows an empty array to clear the group in updateGroupServersBatch', async () => {
    const res = mockResponse();
    await updateGroupServersBatch(
      { params: { id: 'g1' }, body: { servers: [] } } as unknown as Request,
      res,
    );

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(updateGroupServers).toHaveBeenCalledWith('g1', []);
  });

  it('accepts valid string and object entries in updateGroupServersBatch', async () => {
    const res = mockResponse();
    const servers = ['fetch', { name: 'github', tools: 'all' }];
    await updateGroupServersBatch(
      { params: { id: 'g1' }, body: { servers } } as unknown as Request,
      res,
    );

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(updateGroupServers).toHaveBeenCalledWith('g1', servers);
  });
});
