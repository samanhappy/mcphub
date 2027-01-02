import { Request, Response } from 'express';
import type { IUser } from '../../src/types/index.js';
import {
  registerAuthorizationEvaluator,
  type AuthorizationRequest,
} from '../../src/services/authorization/index.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { UserContextService } from '../../src/services/userContextService.js';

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
    headers: {},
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

    it('allows create/update/delete for a non-admin granted delegated prompt.manage', async () => {
      const unregister = registerAuthorizationEvaluator({
        id: 'test-delegated-prompt-manage',
        applies: ({ action }) => action === 'prompt.manage',
        evaluate: async (req: AuthorizationRequest) => ({
          allowed:
            req.subject.principal?.username === 'delegate' &&
            (req.action === 'prompt.manage' ||
              req.action === 'prompt.list' ||
              req.action === 'prompt.discover' ||
              req.action === 'prompt.get'),
          effect:
            req.subject.principal?.username === 'delegate' &&
            (req.action === 'prompt.manage' ||
              req.action === 'prompt.list' ||
              req.action === 'prompt.discover' ||
              req.action === 'prompt.get')
              ? 'allow'
              : 'deny',
          reason: 'delegated-role',
          mode: 'managed',
        }),
      });
      try {
        mockPromptDao.create.mockResolvedValue({ id: 'p-1', enabled: true });
        mockPromptDao.update.mockResolvedValue({ id: 'p-1', enabled: true });
        mockPromptDao.delete.mockResolvedValue(true);

        const delegateUser = { username: 'delegate', isAdmin: false };
        const resCreate = makeRes();
        await createBuiltinPrompt(
          makeReq({ user: delegateUser, body: { name: 'published', template: 't' } }),
          resCreate,
        );
        expect(resCreate.status).toHaveBeenCalledWith(201);

        const resUpdate = makeRes();
        await updateBuiltinPrompt(
          makeReq({ user: delegateUser, params: { id: 'p-1' }, body: { title: 'Updated' } }),
          resUpdate,
        );
        expect(resUpdate.json).toHaveBeenCalledWith({
          success: true,
          data: { id: 'p-1', enabled: true },
        });

        const resDelete = makeRes();
        await deleteBuiltinPrompt(
          makeReq({ user: delegateUser, params: { id: 'p-1' } }),
          resDelete,
        );
        expect(resDelete.json).toHaveBeenCalledWith({
          success: true,
          message: 'Built-in prompt deleted',
        });
      } finally {
        unregister();
      }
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

    it('allows create/update/delete for a non-admin granted delegated resource.manage', async () => {
      const unregister = registerAuthorizationEvaluator({
        id: 'test-delegated-resource-manage',
        applies: ({ action }) => action === 'resource.manage',
        evaluate: async (req: AuthorizationRequest) => ({
          allowed:
            req.subject.principal?.username === 'delegate' &&
            (req.action === 'resource.manage' ||
              req.action === 'resource.list' ||
              req.action === 'resource.discover' ||
              req.action === 'resource.read'),
          effect:
            req.subject.principal?.username === 'delegate' &&
            (req.action === 'resource.manage' ||
              req.action === 'resource.list' ||
              req.action === 'resource.discover' ||
              req.action === 'resource.read')
              ? 'allow'
              : 'deny',
          reason: 'delegated-role',
          mode: 'managed',
        }),
      });
      try {
        mockResourceDao.create.mockResolvedValue({ id: 'r-1', enabled: false });
        mockResourceDao.update.mockResolvedValue({ id: 'r-1', enabled: false });
        mockResourceDao.delete.mockResolvedValue(true);

        const delegateUser = { username: 'delegate', isAdmin: false };
        const resCreate = makeRes();
        await createBuiltinResource(
          makeReq({ user: delegateUser, body: { uri: 'file:///draft', content: 'c', enabled: false } }),
          resCreate,
        );
        expect(resCreate.status).toHaveBeenCalledWith(201);

        const resUpdate = makeRes();
        await updateBuiltinResource(
          makeReq({ user: delegateUser, params: { id: 'r-1' }, body: { content: 'c2' } }),
          resUpdate,
        );
        expect(resUpdate.json).toHaveBeenCalled();

        const resDelete = makeRes();
        await deleteBuiltinResource(
          makeReq({ user: delegateUser, params: { id: 'r-1' } }),
          resDelete,
        );
        expect(resDelete.json).toHaveBeenCalled();
      } finally {
        unregister();
      }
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

describe('dashboard built-in content action authorization', () => {
  const prompt = { id: 'p-guide', name: 'guide', template: 'prompt secret', enabled: true };
  const resource = {
    id: 'r-guide',
    uri: 'builtin://guide',
    content: 'resource secret',
    enabled: true,
  };
  const surfaces = [
    {
      type: 'prompt',
      item: prompt,
      dao: mockPromptDao,
      list: listBuiltinPrompts,
      get: getBuiltinPrompt,
      discover: 'prompt.discover',
      read: 'prompt.get',
      name: prompt.name,
    },
    {
      type: 'resource',
      item: resource,
      dao: mockResourceDao,
      list: listBuiltinResources,
      get: getBuiltinResource,
      discover: 'resource.discover',
      read: 'resource.read',
      name: resource.uri,
    },
  ] as const;
  let unregister: () => void;
  let allowed: (request: AuthorizationRequest) => boolean;
  let seen: AuthorizationRequest[];
  const invoke = (handler: typeof listBuiltinPrompts, req = makeReq({ authVia: 'jwt' })) => {
    const res = makeRes();
    return UserContextService.getInstance().runWithContext(
      async () => {
        await handler(req, res);
        return res;
      },
      (req as Request & { user?: IUser }).user ?? null,
    );
  };

  beforeEach(() => {
    seen = [];
    allowed = () => true;
    mockGroupDao.findAll.mockResolvedValue([
      { id: 'visible', name: 'Visible', visibility: 'public', owner: 'bob', servers: [] },
      { id: 'private', name: 'Private', visibility: 'private', owner: 'bob', servers: [] },
    ]);
    mockResourceDao.findByUri.mockResolvedValue(resource);
    unregister = registerAuthorizationEvaluator({
      id: 'dashboard-content-test',
      applies: ({ action }) => action.startsWith('prompt.') || action.startsWith('resource.'),
      evaluate: async (request) => {
        seen.push(request);
        const result = allowed(request);
        return {
          allowed: result,
          effect: result ? 'allow' : 'deny',
          reason: 'test',
          mode: 'managed',
        };
      },
    });
  });

  afterEach(() => unregister());

  describe.each(surfaces)('$type configuration payload', (surface) => {
    beforeEach(() => {
      surface.dao.findAll.mockResolvedValue([surface.item]);
      surface.dao.findById.mockResolvedValue(surface.item);
    });

    it.each(['discover', 'read'] as const)(
      'requires the %s action when listing full content',
      async (action) => {
        allowed = (request) => request.action !== surface[action];
        const res = await invoke(surface.list);
        expect(res.json).toHaveBeenCalledWith({ success: true, data: [] });
      },
    );

    it('returns full content only with both discovery and read authorization', async () => {
      const res = await invoke(surface.list);
      expect(res.json).toHaveBeenCalledWith({ success: true, data: [surface.item] });
      expect(seen.map(({ action }) => action)).toEqual([surface.discover, surface.read]);
      for (const request of seen) {
        expect(request.subject).toMatchObject({
          authMethod: 'dashboard_jwt',
          principal: { username: 'alice', isAdmin: false },
        });
        expect(request.resource).toEqual({
          type: surface.type,
          id: surface.item.id,
          name: surface.name,
        });
        expect(request.context.routeKind).toBe('dashboard_api');
        expect(request.context.routeGroupId).toBeUndefined();
      }
    });

    it('hides direct config reads when the content action is denied', async () => {
      allowed = (request) => request.action !== surface.read;
      const res = await invoke(surface.get, makeReq({ params: { id: surface.item.id } }));
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        success: false,
        message: `Built-in ${surface.type} not found`,
      });
    });

    it('does not require discovery for an authorized direct config read', async () => {
      allowed = (request) => request.action === surface.read;
      const res = await invoke(surface.get, makeReq({ params: { id: surface.item.id } }));
      expect(res.json).toHaveBeenCalledWith({ success: true, data: surface.item });
      expect(seen.map(({ action }) => action)).toEqual([surface.read]);
    });

    it('keeps publication and hidden group IDs as upper bounds even with an allowing evaluator', async () => {
      const items = [
        { ...surface.item, id: 'disabled', enabled: false },
        { ...surface.item, id: 'draft', groupIds: [] },
        { ...surface.item, id: 'private', groupIds: ['private'] },
        { ...surface.item, id: 'mixed', groupIds: ['visible', 'private'] },
      ];
      surface.dao.findAll.mockResolvedValue(items);
      const res = await invoke(surface.list);
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: [{ ...items[3], groupIds: ['visible'] }],
      });
      expect(seen.every((request) => request.resource.id === 'mixed')).toBe(true);
      expect(seen.every((request) => request.resource.groupId === undefined)).toBe(true);
      for (const item of items.slice(0, 3)) {
        surface.dao.findById.mockResolvedValue(item);
        const getRes = await invoke(surface.get, makeReq({ params: { id: item.id } }));
        expect(getRes.status).toHaveBeenCalledWith(404);
      }
    });

    it('preserves admin preview bounds but does not bypass content authorization', async () => {
      const draft = { ...surface.item, enabled: false, groupIds: [] };
      surface.dao.findAll.mockResolvedValue([draft]);
      surface.dao.findById.mockResolvedValue(draft);
      const req = makeReq({ user: { username: 'admin', isAdmin: true }, params: { id: draft.id } });
      expect((await invoke(surface.list, req)).json).toHaveBeenCalledWith({
        success: true,
        data: [draft],
      });
      expect((await invoke(surface.get, req)).json).toHaveBeenCalledWith({
        success: true,
        data: draft,
      });
      allowed = () => false;
      expect((await invoke(surface.list, req)).json).toHaveBeenCalledWith({
        success: true,
        data: [],
      });
      expect((await invoke(surface.get, req)).status).toHaveBeenCalledWith(404);
    });
  });

  it('blocks built-in URI reads without falling through to downstream dispatch', async () => {
    allowed = () => false;
    const res = await invoke(readResource, makeReq({ body: { uri: resource.uri } }));
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: 'Resource not found' });
    expect(mockHandleReadResourceRequest).not.toHaveBeenCalled();
    expect(seen.map(({ action }) => action)).toEqual(['resource.read']);
  });

  it.each(['jwt', 'forward-auth', 'bearer'])(
    'authorizes URI reads with trusted %s request metadata',
    async (authVia) => {
      const actor = { type: 'service_account', id: 'verified-client', scopes: ['content'] };
      const bearerKey = { id: 'key-1', name: 'Operator key', kind: 'system' };
      allowed = ({ subject, context }) =>
        context.routeKind === 'dashboard_api' &&
        subject.principal?.username === 'alice' &&
        subject.actor?.id === actor.id &&
        (authVia !== 'bearer' || subject.credential?.keyId === bearerKey.id);
      const res = await invoke(
        readResource,
        makeReq({
          authVia,
          ...(authVia === 'bearer' ? { bearerKey } : {}),
          verifiedActor: actor,
          body: { uri: resource.uri, username: 'attacker', group: 'private' },
          headers: { 'x-actor-id': 'attacker', 'x-user': 'attacker', 'x-group': 'private' },
        }),
      );
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: { contents: [{ uri: resource.uri, mimeType: 'text/plain', text: resource.content }] },
      });
      expect(seen).toHaveLength(1);
      expect(seen[0].subject).toMatchObject({
        authMethod:
          authVia === 'jwt'
            ? 'dashboard_jwt'
            : authVia === 'bearer'
              ? 'bearer_key_system'
              : 'forward_auth',
        actor,
        ...(authVia === 'bearer' ? { credential: { keyId: 'key-1', keyKind: 'system' } } : {}),
      });
      expect(seen[0].resource).toEqual({ type: 'resource', id: resource.id, name: resource.uri });
      expect(seen[0].context.routeGroupId).toBeUndefined();
      expect(mockHandleReadResourceRequest).not.toHaveBeenCalled();
      expect(RequestContextService.getInstance().getRequestContext()).toBeNull();
    },
  );

  it('passes trusted context to upstream URI resolution without inventing a group identity', async () => {
    mockResourceDao.findByUri.mockResolvedValue(null);
    let captured: ReturnType<RequestContextService['getRequestContext']>;
    mockHandleReadResourceRequest.mockImplementationOnce(async () => {
      captured = RequestContextService.getInstance().getRequestContext();
      return { contents: [] };
    });
    const res = await invoke(
      readResource,
      makeReq({
        authVia: 'bearer',
        bearerKey: { id: 'system-key', name: 'Legacy key' },
        body: { uri: 'upstream://guide', group: 'private' },
      }),
    );
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { contents: [] } });
    expect(captured!).toMatchObject({
      username: 'alice',
      keyId: 'system-key',
      keyKind: 'system',
      authMethod: 'bearer_key_system',
      routeKind: 'dashboard_api',
    });
    expect(captured!.group).toBeUndefined();
  });
});
