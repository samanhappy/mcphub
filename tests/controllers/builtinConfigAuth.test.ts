import { Request, Response } from 'express';

// ── Mock DAO layer ───────────────────────────────────────────────
const mockPromptDao = {
  findAll: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  delete: jest.fn(),
};
const mockResourceDao = {
  findByUri: jest.fn(),
  findAll: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  delete: jest.fn(),
};
const mockGroupDao = {
  findAll: jest.fn(),
  findById: jest.fn(),
  findByName: jest.fn(),
};
const mockHandleReadResourceRequest = jest.fn();

jest.mock('../../src/dao/index.js', () => ({
  getBuiltinPromptDao: () => mockPromptDao,
  getBuiltinResourceDao: () => mockResourceDao,
  getGroupDao: () => mockGroupDao,
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getGroupDao: () => mockGroupDao,
}));

jest.mock('../../src/services/mcpService.js', () => ({
  broadcastPromptListChanged: jest.fn(),
  broadcastResourceListChanged: jest.fn(),
  handleReadResourceRequest: (...args: unknown[]) => mockHandleReadResourceRequest(...args),
}));

import {
  setBuiltinPromptGroupLink,
  createBuiltinPrompt,
  updateBuiltinPrompt,
  deleteBuiltinPrompt,
  listBuiltinPrompts,
  getBuiltinPrompt,
} from '../../src/controllers/builtinPromptController.js';
import {
  readResource,
  setBuiltinResourceGroupLink,
  createBuiltinResource,
  updateBuiltinResource,
  deleteBuiltinResource,
  listBuiltinResources,
  getBuiltinResource,
} from '../../src/controllers/builtinResourceController.js';

const makeRes = () => {
  const res = {
    json: jest.fn().mockReturnThis(),
    status: jest.fn().mockReturnThis(),
  };
  return res as unknown as Response;
};

const makeReq = (overrides: Record<string, any> = {}) =>
  ({
    body: {},
    params: {},
    user: { username: 'alice', isAdmin: false },
    ...overrides,
  }) as unknown as Request;

describe('built-in prompt/resource write authorization (GHSA-6cvf)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('builtinPromptController writes', () => {
    it('rejects create for a non-admin without touching the DAO', async () => {
      const res = makeRes();
      await createBuiltinPrompt(
        makeReq({ body: { name: 'p', template: 't' } }),
        res,
      );
      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockPromptDao.create).not.toHaveBeenCalled();
    });

    it('rejects update for a non-admin', async () => {
      const res = makeRes();
      await updateBuiltinPrompt(makeReq({ params: { id: '1' }, body: { title: 'x' } }), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockPromptDao.update).not.toHaveBeenCalled();
    });

    it('rejects delete for a non-admin', async () => {
      const res = makeRes();
      await deleteBuiltinPrompt(makeReq({ params: { id: '1' } }), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockPromptDao.delete).not.toHaveBeenCalled();
    });

    it('allows create/update/delete for an admin', async () => {
      mockPromptDao.create.mockResolvedValue({ id: '1' });
      mockPromptDao.update.mockResolvedValue({ id: '1' });
      mockPromptDao.delete.mockResolvedValue(true);

      const resCreate = makeRes();
      await createBuiltinPrompt(
        makeReq({
          user: { username: 'admin', isAdmin: true },
          body: { name: 'p', template: 't' },
        }),
        resCreate,
      );
      expect(resCreate.status).toHaveBeenCalledWith(201);

      const resUpdate = makeRes();
      await updateBuiltinPrompt(
        makeReq({
          user: { username: 'admin', isAdmin: true },
          params: { id: '1' },
          body: { title: 'x' },
        }),
        resUpdate,
      );
      expect(resUpdate.json).toHaveBeenCalled();

      const resDelete = makeRes();
      await deleteBuiltinPrompt(
        makeReq({ user: { username: 'admin', isAdmin: true }, params: { id: '1' } }),
        resDelete,
      );
      expect(resDelete.json).toHaveBeenCalled();
    });

    it('keeps reads open to non-admins', async () => {
      mockPromptDao.findAll.mockResolvedValue([]);
      const res = makeRes();
      await listBuiltinPrompts(makeReq(), res);
      expect(res.json).toHaveBeenCalled();
    });
  });

  describe('builtinResourceController writes', () => {
    it('rejects create for a non-admin without touching the DAO', async () => {
      const res = makeRes();
      await createBuiltinResource(
        makeReq({ body: { uri: 'file:///a', content: 'c' } }),
        res,
      );
      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockResourceDao.create).not.toHaveBeenCalled();
    });

    it('rejects update for a non-admin', async () => {
      const res = makeRes();
      await updateBuiltinResource(makeReq({ params: { id: '1' }, body: { content: 'x' } }), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockResourceDao.update).not.toHaveBeenCalled();
    });

    it('rejects delete for a non-admin', async () => {
      const res = makeRes();
      await deleteBuiltinResource(makeReq({ params: { id: '1' } }), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockResourceDao.delete).not.toHaveBeenCalled();
    });

    it('allows create for an admin', async () => {
      mockResourceDao.create.mockResolvedValue({ id: '1' });
      const res = makeRes();
      await createBuiltinResource(
        makeReq({
          user: { username: 'admin', isAdmin: true },
          body: { uri: 'file:///a', content: 'c' },
        }),
        res,
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });
  });
});

it.each([setBuiltinPromptGroupLink, setBuiltinResourceGroupLink])('requires an administrator to change group publication', async handler => {
  const res = makeRes();
  await handler(makeReq({ params: { id: 'item', groupId: 'group' }, body: { linked: true } }), res);
  expect(res.status).toHaveBeenCalledWith(403);
});

it('retains dashboard URI reads for admins on group-scoped or unpublished resources', async () => {
  const uri = 'catalog://guide';
  mockResourceDao.findByUri.mockResolvedValue({ uri, content: 'guide', groupIds: [] });
  const res = makeRes();
  await readResource(makeReq({ user: { username: 'admin', isAdmin: true }, body: { uri } }), res);
  expect(res.json).toHaveBeenCalledWith({
    success: true,
    data: { contents: [{ uri, mimeType: 'text/plain', text: 'guide' }] },
  });
  expect(mockHandleReadResourceRequest).not.toHaveBeenCalled();
});

describe('built-in prompt/resource dashboard read isolation', () => {
  const groups = [
    { id: 'g-alice', name: 'AliceG', owner: 'alice', visibility: 'private', servers: [] },
    { id: 'g-public', name: 'PublicG', owner: 'bob', visibility: 'public', servers: [] },
    {
      id: 'g-shared',
      name: 'SharedG',
      owner: 'bob',
      visibility: 'group',
      sharedWithUserGroups: ['team-a'],
      servers: [],
    },
    { id: 'g-bob', name: 'BobPrivateG', owner: 'bob', visibility: 'private', servers: [] },
    { id: 'g-legacy', name: 'LegacyG', owner: 'admin', servers: [] },
  ];

  const prompts = [
    { id: 'p-global', name: 'global', template: 'global', enabled: true, groupIds: null },
    { id: 'p-disabled', name: 'disabled', template: 'secret', enabled: false, groupIds: null },
    { id: 'p-unpub', name: 'unpub', template: 'draft', enabled: true, groupIds: [] },
    { id: 'p-bob', name: 'bob', template: 'bob-secret', enabled: true, groupIds: ['g-bob'] },
    {
      id: 'p-mixed',
      name: 'mixed',
      template: 'shared',
      enabled: true,
      groupIds: ['g-shared', 'g-bob'],
    },
    { id: 'p-legacy', name: 'legacy', template: 'legacy', enabled: true, groupIds: ['g-legacy'] },
  ];

  const resources = [
    { id: 'r-global', uri: 'builtin://global', content: 'global', enabled: true, groupIds: null },
    { id: 'r-disabled', uri: 'builtin://disabled', content: 'off', enabled: false, groupIds: null },
    { id: 'r-unpub', uri: 'builtin://unpub', content: 'draft', enabled: true, groupIds: [] },
    { id: 'r-bob', uri: 'builtin://bob', content: 'bob-secret', enabled: true, groupIds: ['g-bob'] },
    {
      id: 'r-mixed',
      uri: 'builtin://mixed',
      content: 'shared',
      enabled: true,
      groupIds: ['g-alice', 'g-bob'],
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    mockGroupDao.findAll.mockResolvedValue(groups);
    mockPromptDao.findAll.mockResolvedValue(prompts);
    mockResourceDao.findAll.mockResolvedValue(resources);
    mockHandleReadResourceRequest.mockResolvedValue({
      contents: [{ uri: 'builtin://bob', mimeType: 'text/plain', text: 'Error: Resource not found: builtin://bob' }],
    });
  });

  it('admins list and get all built-in prompts and resources unfiltered', async () => {
    const adminReq = makeReq({ user: { username: 'admin', isAdmin: true } });

    const listPRes = makeRes();
    await listBuiltinPrompts(adminReq, listPRes);
    expect(listPRes.json).toHaveBeenCalledWith({ success: true, data: prompts });

    mockPromptDao.findById.mockResolvedValue(prompts[3]);
    const getPRes = makeRes();
    await getBuiltinPrompt(makeReq({ user: { username: 'admin', isAdmin: true }, params: { id: 'p-bob' } }), getPRes);
    expect(getPRes.json).toHaveBeenCalledWith({ success: true, data: prompts[3] });

    const listRRes = makeRes();
    await listBuiltinResources(adminReq, listRRes);
    expect(listRRes.json).toHaveBeenCalledWith({ success: true, data: resources });

    mockResourceDao.findById.mockResolvedValue(resources[3]);
    const getRRes = makeRes();
    await getBuiltinResource(makeReq({ user: { username: 'admin', isAdmin: true }, params: { id: 'r-bob' } }), getRRes);
    expect(getRRes.json).toHaveBeenCalledWith({ success: true, data: resources[3] });
  });

  it('non-admins only list enabled global or visible-group built-in prompts with hidden groupIds stripped', async () => {
    const aliceReq = makeReq({ user: { username: 'alice', isAdmin: false, userGroups: ['team-a'] } });
    const res = makeRes();
    await listBuiltinPrompts(aliceReq, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: [
        prompts[0],
        { ...prompts[4], groupIds: ['g-shared'] },
      ],
    });
  });

  it('non-admins get 404 for disabled, unpublished, or private-group built-in prompts', async () => {
    const aliceUser = { username: 'alice', isAdmin: false, userGroups: ['team-a'] };

    for (const hiddenPrompt of [prompts[1], prompts[2], prompts[3], prompts[5]]) {
      mockPromptDao.findById.mockResolvedValue(hiddenPrompt);
      const res = makeRes();
      await getBuiltinPrompt(makeReq({ user: aliceUser, params: { id: hiddenPrompt.id } }), res);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ success: false, message: 'Built-in prompt not found' });
    }

    mockPromptDao.findById.mockResolvedValue(prompts[4]);
    const okRes = makeRes();
    await getBuiltinPrompt(makeReq({ user: aliceUser, params: { id: 'p-mixed' } }), okRes);
    expect(okRes.json).toHaveBeenCalledWith({
      success: true,
      data: { ...prompts[4], groupIds: ['g-shared'] },
    });
  });

  it('non-admins only list enabled global or visible-group built-in resources with hidden groupIds stripped', async () => {
    const aliceReq = makeReq({ user: { username: 'alice', isAdmin: false, userGroups: ['team-a'] } });
    const res = makeRes();
    await listBuiltinResources(aliceReq, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: [
        resources[0],
        { ...resources[4], groupIds: ['g-alice'] },
      ],
    });
  });

  it('non-admins get 404 for disabled, unpublished, or private-group built-in resources', async () => {
    const aliceUser = { username: 'alice', isAdmin: false };

    for (const hiddenResource of [resources[1], resources[2], resources[3]]) {
      mockResourceDao.findById.mockResolvedValue(hiddenResource);
      const res = makeRes();
      await getBuiltinResource(makeReq({ user: aliceUser, params: { id: hiddenResource.id } }), res);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ success: false, message: 'Built-in resource not found' });
    }

    mockResourceDao.findById.mockResolvedValue(resources[4]);
    const okRes = makeRes();
    await getBuiltinResource(makeReq({ user: aliceUser, params: { id: 'r-mixed' } }), okRes);
    expect(okRes.json).toHaveBeenCalledWith({
      success: true,
      data: { ...resources[4], groupIds: ['g-alice'] },
    });
  });

  it('POST /resources/read does not leak unpublished or private-group built-in resources to non-admins', async () => {
    const aliceUser = { username: 'alice', isAdmin: false };

    for (const hiddenResource of [resources[1], resources[2], resources[3]]) {
      mockHandleReadResourceRequest.mockClear();
      mockResourceDao.findByUri.mockResolvedValue(hiddenResource);
      const res = makeRes();
      await readResource(makeReq({ user: aliceUser, body: { uri: hiddenResource.uri } }), res);
      expect(mockHandleReadResourceRequest).toHaveBeenCalledWith({ params: { uri: hiddenResource.uri } }, {});
    }
  });

  it('POST /resources/read allows non-admins to read enabled global or visible-group built-in resources', async () => {
    const aliceUser = { username: 'alice', isAdmin: false };

    for (const visibleResource of [resources[0], resources[4]]) {
      mockHandleReadResourceRequest.mockClear();
      mockResourceDao.findByUri.mockResolvedValue(visibleResource);
      const res = makeRes();
      await readResource(makeReq({ user: aliceUser, body: { uri: visibleResource.uri } }), res);
      expect(mockHandleReadResourceRequest).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: {
          contents: [
            {
              uri: visibleResource.uri,
              mimeType: 'text/plain',
              text: visibleResource.content,
            },
          ],
        },
      });
    }
  });

  it('fails closed when req.user is missing', async () => {
    const listRes = makeRes();
    await listBuiltinPrompts(makeReq({ user: undefined }), listRes);
    expect(listRes.json).toHaveBeenCalledWith({ success: true, data: [] });

    mockResourceDao.findById.mockResolvedValue(resources[0]);
    const getRes = makeRes();
    await getBuiltinResource(makeReq({ user: undefined, params: { id: 'r-global' } }), getRes);
    expect(getRes.status).toHaveBeenCalledWith(404);

    mockHandleReadResourceRequest.mockClear();
    mockResourceDao.findByUri.mockResolvedValue(resources[0]);
    const readRes = makeRes();
    await readResource(makeReq({ user: undefined, body: { uri: resources[0].uri } }), readRes);
    expect(readRes.status).toHaveBeenCalledWith(401);
    expect(mockHandleReadResourceRequest).not.toHaveBeenCalled();
  });
});
