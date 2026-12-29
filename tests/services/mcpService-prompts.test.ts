jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
}));

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(),
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: jest.fn(() => ''),
}));

jest.mock('../../src/services/groupService.js', () => ({
  normalizeGroupServers: (servers: unknown[]) => servers,
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
}));

jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({
    logToolCall: jest.fn(),
  })),
}));

jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: jest.fn(() => false),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({
    filterData: (data: any) => data,
  })),
}));

const mockGetBuiltinPromptDao = {
  findEnabled: jest.fn(),
  findByName: jest.fn(),
};

const mockGetBuiltinResourceDao = {
  findByUri: jest.fn(),
  findEnabled: jest.fn(),
};

const mockGetServerDao = {
  findById: jest.fn(),
  findAll: jest.fn(),
};

const mockGroupDao = {
  findByName: async (name: string) =>
    ['A', 'B'].includes(name) ? { id: name.toLowerCase(), name, servers: [] } : null,
};
jest.mock('../../src/dao/DaoFactory.js', () => ({
  ...jest.requireActual('../../src/dao/DaoFactory.js'),
  getGroupDao: () => mockGroupDao,
}));

jest.mock('../../src/dao/index.js', () => ({
  getGroupDao: () => mockGroupDao,
  getServerDao: jest.fn(() => mockGetServerDao),
  getSystemConfigDao: jest.fn(() => ({ get: jest.fn() })),
  getBuiltinPromptDao: jest.fn(() => mockGetBuiltinPromptDao),
  getBuiltinResourceDao: jest.fn(() => mockGetBuiltinResourceDao),
}));

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((val: string) => val),
  replaceEnvVars: jest.fn((val: any) => val),
  getNameSeparator: jest.fn(() => '::'),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

import type { Request, Response } from 'express';
import type { ServerInfo } from '../../src/types/index.js';
import { getPrompt } from '../../src/controllers/promptController.js';
import {
  registerAuthorizationEvaluator,
  type AuthorizationRequest,
} from '../../src/services/authorization/index.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import {
  setServerInfosForTest,
  createMcpServer,
  filterPromptsByGroup,
  filterResourceTemplatesByGroup,
  filterResourcesByGroup,
  getServersInfo,
  handleReadResourceRequest,
  handleGetPromptRequest,
  handleListPromptsRequest,
  handleListResourcesRequest,
} from '../../src/services/mcpService.js';

describe('mcpService handleListPromptsRequest', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetServerDao.findById.mockResolvedValue(null);
    mockGetBuiltinResourceDao.findEnabled.mockResolvedValue([]);
  });

  it('should return schema-safe prompt fields for built-in prompts', async () => {
    mockGetBuiltinPromptDao.findEnabled.mockResolvedValue([
      {
        id: 'p1',
        name: 'builtin-no-optional-fields',
        template: 'hello {{x}}',
        enabled: true,
        title: undefined,
        description: undefined,
        arguments: undefined,
      },
    ]);

    const result = await handleListPromptsRequest({}, { sessionId: 's1' });

    expect(result.prompts).toHaveLength(1);
    expect(result.prompts[0]).toEqual({
      name: 'builtin-no-optional-fields',
      title: 'builtin-no-optional-fields',
      description: '',
      arguments: [],
    });
    expect(typeof result.prompts[0].title).toBe('string');
    expect(typeof result.prompts[0].description).toBe('string');
    expect(Array.isArray(result.prompts[0].arguments)).toBe(true);
  });

  it('should return schema-safe resource fields for built-in resources', async () => {
    mockGetBuiltinPromptDao.findEnabled.mockResolvedValue([]);
    mockGetBuiltinResourceDao.findEnabled.mockResolvedValue([
      {
        id: 'r1',
        uri: 'resource://docs/readme',
        content: 'hello',
        enabled: true,
        name: null,
        description: undefined,
        mimeType: null,
      },
    ]);

    const result = await handleListResourcesRequest({}, { sessionId: 's1' });

    expect(result.resources).toHaveLength(1);
    expect(result.resources[0]).toEqual({
      uri: 'resource://docs/readme',
      name: '',
      description: '',
      mimeType: '',
    });
    expect(typeof result.resources[0].name).toBe('string');
    expect(typeof result.resources[0].description).toBe('string');
    expect(typeof result.resources[0].mimeType).toBe('string');
  });

  it('should register the listResourceTemplates MCP handler', () => {
    const server = createMcpServer('test-hub', '1.0.0');

    expect((server as any)._requestHandlers.has('resources/templates/list')).toBe(true);
  });

  it('should filter prompts by group capability selection', async () => {
    const mockGetServerConfigInGroup = jest.requireMock('../../src/services/groupService.js')
      .getServerConfigInGroup as jest.Mock;
    mockGetServerConfigInGroup.mockResolvedValue({
      name: 'server-a',
      prompts: ['draft_prompt'],
    });

    const result = await filterPromptsByGroup('team-a', 'server-a', [
      { name: 'server-a::draft_prompt', description: 'allowed' },
      { name: 'server-a::review_prompt', description: 'blocked' },
    ] as any);

    expect(result).toEqual([{ name: 'server-a::draft_prompt', description: 'allowed' }]);
  });

  it('should filter resources by group capability selection', async () => {
    const mockGetServerConfigInGroup = jest.requireMock('../../src/services/groupService.js')
      .getServerConfigInGroup as jest.Mock;
    mockGetServerConfigInGroup.mockResolvedValue({
      name: 'server-a',
      resources: ['resource://docs/guide'],
    });

    const result = await filterResourcesByGroup('team-a', 'server-a', [
      { uri: 'resource://docs/guide', name: 'Guide' },
      { uri: 'resource://docs/private', name: 'Private' },
    ] as any);

    expect(result).toEqual([{ uri: 'resource://docs/guide', name: 'Guide' }]);
  });

  it('should hide resource templates when group resources are explicitly empty', async () => {
    const mockGetServerConfigInGroup = jest.requireMock('../../src/services/groupService.js')
      .getServerConfigInGroup as jest.Mock;
    mockGetServerConfigInGroup.mockResolvedValue({
      name: 'server-a',
      resources: [],
    });

    const result = await filterResourceTemplatesByGroup('team-a', 'server-a', [
      { uriTemplate: 'resource://docs/{slug}', name: 'Docs by slug' },
    ] as any);

    expect(result).toEqual([]);
  });

  it('applies custom prompt descriptions stored under the bare upstream name', async () => {
    mockGetBuiltinPromptDao.findEnabled.mockResolvedValue([]);
    mockGetServerDao.findById.mockResolvedValue({
      name: 'docs',
      enabled: true,
      prompts: {
        review: { enabled: true, description: 'Custom review description' },
        draft: { enabled: false, description: 'Hidden draft description' },
      },
    });
    setServerInfosForTest([
      {
        name: 'docs',
        status: 'connected',
        enabled: true,
        error: null,
        tools: [],
        resources: [],
        prompts: [
          { name: 'docs::review', description: 'Upstream review' },
          { name: 'docs::draft', description: 'Upstream draft' },
        ],
        createTime: 0,
      },
    ]);

    try {
      const result = await handleListPromptsRequest({}, { sessionId: 's1' });
      expect(result.prompts).toEqual([
        expect.objectContaining({
          name: 'docs::review',
          description: 'Custom review description',
        }),
      ]);
    } finally {
      setServerInfosForTest([]);
    }
  });

  it('keeps an empty bare-name description in both the prompt list and server info', async () => {
    const config = {
      name: 'docs',
      enabled: true,
      prompts: { review: { enabled: true, description: '' } },
    };
    mockGetBuiltinPromptDao.findEnabled.mockResolvedValue([]);
    mockGetServerDao.findById.mockResolvedValue(config);
    mockGetServerDao.findAll.mockResolvedValue([config]);
    setServerInfosForTest([
      {
        name: 'docs',
        status: 'connected',
        enabled: true,
        error: null,
        tools: [],
        resources: [],
        prompts: [{ name: 'docs::review', description: 'Upstream review' }],
        createTime: 0,
      },
    ]);

    try {
      const result = await handleListPromptsRequest({}, { sessionId: 's1' });
      const servers = await getServersInfo();
      expect({
        list: result.prompts[0].description,
        info: servers[0].prompts[0].description,
      }).toEqual({ list: '', info: '' });
    } finally {
      setServerInfosForTest([]);
    }
  });

  it('reflects bare-name prompt enabled and description overrides in getServersInfo', async () => {
    mockGetServerDao.findAll.mockResolvedValue([
      {
        name: 'docs',
        enabled: true,
        prompts: {
          review: { enabled: false, description: 'Custom review description' },
        },
      },
    ]);
    setServerInfosForTest([
      {
        name: 'docs',
        status: 'connected',
        enabled: true,
        error: null,
        tools: [],
        resources: [],
        prompts: [{ name: 'docs::review', description: 'Upstream review' }],
        createTime: 0,
      },
    ]);

    try {
      const servers = await getServersInfo();
      expect(servers).toHaveLength(1);
      expect(servers[0].prompts).toEqual([
        expect.objectContaining({
          name: 'docs::review',
          description: 'Custom review description',
          enabled: false,
        }),
      ]);
    } finally {
      setServerInfosForTest([]);
    }
  });
});

describe('mcpService handleGetPromptRequest built-in template substitution', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetServerDao.findById.mockResolvedValue(null);
  });

  it('substitutes repeated placeholders and preserves unmatched placeholders', async () => {
    mockGetBuiltinPromptDao.findByName.mockResolvedValue({
      id: 'p1',
      name: 'greeting',
      template: 'Hello {{name}}, welcome to {{place}}. Regards, {{name}} ({{missing}}).',
      enabled: true,
    });

    const result = await handleGetPromptRequest(
      {
        params: {
          name: 'greeting',
          arguments: { name: 'Alice', place: 'MCPHub' },
        },
      },
      { sessionId: 's1' },
    );

    expect(result).toEqual({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: 'Hello Alice, welcome to MCPHub. Regards, Alice ({{missing}}).',
          },
        },
      ],
    });
  });

  it('handles pattern-like argument names without backtracking', async () => {
    const longTemplate = `${'A'.repeat(300)} {{topic}}`;
    mockGetBuiltinPromptDao.findByName.mockResolvedValue({
      id: 'p-pattern',
      name: 'pattern-key-prompt',
      template: longTemplate,
      enabled: true,
    });

    const result = await handleGetPromptRequest(
      {
        params: {
          name: 'pattern-key-prompt',
          arguments: { '(.+)+$': 'x', topic: 'notes' },
        },
      },
      { sessionId: 's1' },
    );

    expect(result.messages[0].content.text).toBe(`${'A'.repeat(300)} notes`);
  });

  it('does not throw SyntaxError on regex metacharacter argument names', async () => {
    mockGetBuiltinPromptDao.findByName.mockResolvedValue({
      id: 'p-meta',
      name: 'meta-prompt',
      template: 'Value: {{[}} and {{(}} and {{ok}}',
      enabled: true,
    });

    const result = await handleGetPromptRequest(
      {
        params: {
          name: 'meta-prompt',
          arguments: { '[': 'bracket', '(': 'paren', ok: 'done' },
        },
      },
      { sessionId: 's1' },
    );

    expect(result.isError).toBeUndefined();
    expect(result.messages[0].content.text).toBe('Value: bracket and paren and done');
  });

  it('substitutes replacement pattern characters literally without second-order expansion or prototype lookup', async () => {
    mockGetBuiltinPromptDao.findByName.mockResolvedValue({
      id: 'p-safe',
      name: 'safe-prompt',
      template: 'val={{a}} next={{b}} proto={{toString}} ctor={{constructor}}',
      enabled: true,
    });

    const result = await handleGetPromptRequest(
      {
        params: {
          name: 'safe-prompt',
          arguments: { a: '$& $$ $1 {{b}}', b: 'secret' },
        },
      },
      { sessionId: 's1' },
    );

    expect(result.messages[0].content.text).toBe(
      'val=$& $$ $1 {{b}} next=secret proto={{toString}} ctor={{constructor}}',
    );
  });
});

describe.each([
  ['A', true],
  ['$smart/A', true],
  ['B', false],
  ['', false],
  ['upstream', false],
] as const)('built-in MCP publication on %s', (group, published) => {
  it('uses the same group for listing and direct retrieval', async () => {
    const prompt = { name: 'guide', template: 'prompt body', groupIds: ['a'] };
    const resource = {
      name: 'guide',
      uri: 'test://guide',
      content: 'resource body',
      groupIds: ['a'],
    };
    mockGetBuiltinPromptDao.findByName.mockResolvedValue(prompt);
    mockGetBuiltinPromptDao.findEnabled.mockResolvedValue([prompt]);
    mockGetBuiltinResourceDao.findByUri.mockResolvedValue(resource);
    mockGetBuiltinResourceDao.findEnabled.mockResolvedValue([resource]);
    expect((await handleListPromptsRequest({}, { group })).prompts).toHaveLength(Number(published));
    expect((await handleListResourcesRequest({}, { group })).resources).toHaveLength(
      Number(published),
    );
    const got = await handleGetPromptRequest({ params: { name: prompt.name } }, { group });
    expect(got.messages?.[0].content.text).toBe(published ? prompt.template : undefined);
    const read = await handleReadResourceRequest({ params: { uri: resource.uri } }, { group });
    if (published) expect(read.contents[0].text).toBe(resource.content);
    else expect(read.contents[0].text).toMatch(/Resource not found/);
  });
});

describe('dashboard prompt controller authorization through the runtime', () => {
  const upstreamGetPrompt = jest.fn();
  const user = { id: 'alice-id', username: 'alice', password: '', isAdmin: false };
  const actor = { type: 'service_account', id: 'trusted-client', scopes: ['content'] };
  const result = {
    messages: [{ role: 'user', content: { type: 'text', text: 'allowed prompt' } }],
  };
  let unregister: () => void;
  let allowed: (request: AuthorizationRequest) => boolean;
  let seen: AuthorizationRequest[];
  const invoke = (overrides: Record<string, unknown> = {}) => {
    const req = {
      params: { serverName: 'docs/server', promptName: 'guide/detail' },
      body: { arguments: { topic: 'notes' }, username: 'forged-user', group: 'A' },
      headers: { 'x-actor-id': 'forged-client', 'x-key-id': 'forged-key', 'x-group': 'A' },
      user,
      authVia: 'jwt',
      ...overrides,
    } as unknown as Request;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;
    return UserContextService.getInstance().runWithContext(async () => {
      await getPrompt(req, res);
      return res;
    }, user);
  };

  beforeEach(() => {
    seen = [];
    allowed = () => true;
    upstreamGetPrompt.mockResolvedValue(result);
    mockGetServerDao.findAll.mockResolvedValue([{ id: 'server-id', name: 'docs/server' }]);
    mockGetServerDao.findById.mockResolvedValue({ enabled: true });
    setServerInfosForTest([
      {
        name: 'docs/server',
        status: 'connected',
        enabled: true,
        error: null,
        tools: [],
        resources: [],
        prompts: [{ name: 'docs/server::guide/detail', description: '' }],
        createTime: 0,
        client: { getPrompt: upstreamGetPrompt } as unknown as ServerInfo['client'],
      },
    ]);
    unregister = registerAuthorizationEvaluator({
      id: 'dashboard-prompt-controller-test',
      applies: ({ action }) => action === 'prompt.get',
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

  afterEach(() => {
    unregister();
    setServerInfosForTest([]);
  });

  it.each(['jwt', 'forward-auth', 'bearer'])(
    'allows a prompt with trusted %s context and canonical target',
    async (authVia) => {
      const expectedMethod =
        authVia === 'jwt'
          ? 'dashboard_jwt'
          : authVia === 'bearer'
            ? 'bearer_key_system'
            : 'forward_auth';
      allowed = ({ subject, resource, context }) =>
        subject.principal?.username === user.username &&
        subject.authMethod === expectedMethod &&
        subject.actor?.id === actor.id &&
        resource.serverName === 'docs/server' &&
        resource.name === 'guide/detail' &&
        context.routeKind === 'dashboard_api' &&
        (authVia !== 'bearer' || subject.credential?.keyId === 'trusted-key');
      const res = await invoke({
        authVia,
        verifiedActor: actor,
        ...(authVia === 'bearer'
          ? { bearerKey: { id: 'trusted-key', name: 'Operator', kind: 'system' } }
          : {}),
      });
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: { ...result, ttlMs: 0, cacheScope: 'private' },
      });
      expect(upstreamGetPrompt).toHaveBeenCalledTimes(1);
      expect(upstreamGetPrompt).toHaveBeenCalledWith({
        name: 'guide/detail',
        arguments: { topic: 'notes' },
      });
      expect(seen.length).toBeGreaterThan(0);
      for (const request of seen) {
        expect(request).toMatchObject({
          subject: {
            authMethod: expectedMethod,
            principal: { userId: 'alice-id', username: 'alice' },
            actor,
            ...(authVia === 'bearer'
              ? { credential: { keyId: 'trusted-key', keyKind: 'system' } }
              : {}),
          },
          resource: {
            type: 'prompt',
            name: 'guide/detail',
            serverName: 'docs/server',
            serverId: 'server-id',
          },
          context: { routeKind: 'dashboard_api' },
        });
        expect(request.context.routeGroupId).toBeUndefined();
      }
      expect(RequestContextService.getInstance().getRequestContext()).toBeNull();
    },
  );

  it.each(['user', 'system-key'])(
    'denies a policy-bound %s without downstream dispatch',
    async (identity) => {
      allowed = ({ subject, context }) =>
        identity === 'user'
          ? !(subject.principal?.username === 'alice' && context.routeKind === 'dashboard_api')
          : subject.credential?.keyId !== 'denied-key';
      const res = await invoke(
        identity === 'system-key'
          ? {
              authVia: 'bearer',
              bearerKey: { id: 'denied-key', name: 'Legacy system key' },
            }
          : {},
      );
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ success: false, message: 'Failed to get prompt' });
      expect(upstreamGetPrompt).not.toHaveBeenCalled();
      expect(seen).toHaveLength(1);
      if (identity === 'system-key') {
        expect(seen[0].subject.credential).toMatchObject({
          keyId: 'denied-key',
          keyKind: 'system',
        });
      }
    },
  );

  it('preserves the advertised prompt owner when server prefixes overlap', async () => {
    const separator = jest.requireMock('../../src/config/index.js').getNameSeparator;
    separator.mockReturnValue('-');
    mockGetBuiltinPromptDao.findByName.mockResolvedValue(null);
    mockGetBuiltinPromptDao.findEnabled.mockResolvedValue([]);
    mockGetServerDao.findAll.mockResolvedValue([
      { id: 'alpha-id', name: 'alpha' },
      { id: 'alpha-beta-id', name: 'alpha-beta' },
    ]);
    const otherGetPrompt = jest.fn();
    setServerInfosForTest(
      ['alpha', 'alpha-beta'].map((name, index) => ({
        name,
        status: 'connected',
        enabled: true,
        error: null,
        tools: [],
        resources: [],
        createTime: 0,
        prompts: [
          { name: index === 0 ? 'alpha-beta-review' : 'alpha-beta-other', description: '' },
        ],
        client: {
          getPrompt: index === 0 ? upstreamGetPrompt : otherGetPrompt,
        } as unknown as ServerInfo['client'],
      })),
    );
    try {
      await UserContextService.getInstance().runWithContext(async () => {
        expect(
          (await handleListPromptsRequest({}, {})).prompts.map(
            (prompt: { name: string }) => prompt.name,
          ),
        ).toContain('alpha-beta-review');
        expect(await handleGetPromptRequest({ params: { name: 'alpha-beta-review' } }, {})).toEqual(
          {
            ...result,
            ttlMs: 0,
            cacheScope: 'private',
          },
        );
      }, user);
      expect(upstreamGetPrompt).toHaveBeenCalledWith({ name: 'beta-review', arguments: undefined });
      expect(otherGetPrompt).not.toHaveBeenCalled();
      expect(seen).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            resource: expect.objectContaining({ serverId: 'alpha-id', name: 'beta-review' }),
          }),
        ]),
      );
    } finally {
      separator.mockReturnValue('::');
    }
  });

  it('preserves successful legacy dispatch when no evaluator is registered', async () => {
    unregister();
    const res = await invoke();
    expect(res.json).toHaveBeenCalledWith({ success: true, data: result });
    expect(upstreamGetPrompt).toHaveBeenCalledWith({
      name: 'guide/detail',
      arguments: { topic: 'notes' },
    });
    expect(seen).toEqual([]);
  });
});
