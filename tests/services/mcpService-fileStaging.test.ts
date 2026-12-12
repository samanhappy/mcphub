/**
 * Hub built-in staging tools (#1056) must be dispatched outside the upstream
 * call path: no replica scope, no tool policy, no per-user runtime, no
 * upstream client call. These tests pin that boundary at the public entry
 * points rather than at the dispatch seam (which has its own suite).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type {
  BearerKeyKind,
  IGroup,
  ServerConfig,
  ServerInfo,
  Tool,
} from '../../src/types/index.js';
import { legacyServerId } from '../../src/utils/serverIdentity.js';

const mockGetSystemConfig = jest.fn(async () => ({ normalizeToolNames: true }));
const mockAliceUser = {
  username: 'alice',
  isAdmin: false,
  id: '11111111-1111-1111-1111-111111111111',
};
const mockCallTool = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'upstream' }] });
const mockGetFileStagingSettings = jest.fn(async () => ({ enabled: false }));
const mockGetStagingStateStore = jest.fn(async () => ({}));
const mockIsStagingRuntimeSupported = jest.fn(() => true);
const mockFindGroupByName = jest.fn<(name: string) => Promise<IGroup | undefined>>();
const mockFindServerById = jest.fn<(name: string) => Promise<ServerConfig | undefined>>();
const mockFindUserByUsername =
  jest.fn<(name: string) => Promise<typeof mockAliceUser | undefined>>();
const mockGetCurrentUser = jest.fn<() => typeof mockAliceUser | null>(() => mockAliceUser);
const mockGetUsernameContext = jest.fn<() => string | undefined>(() => 'alice');
const mockGetKeyKindContext = jest.fn<() => BearerKeyKind | undefined>(() => 'user');

jest.mock('../../src/dao/index.js', () => ({
  getGroupDao: jest.fn(() => ({
    findByName: mockFindGroupByName,
    findById: jest.fn(async () => undefined),
  })),
  getServerDao: jest.fn(() => ({
    findAll: jest.fn(async () => []),
    findById: mockFindServerById,
  })),
  getSystemConfigDao: jest.fn(() => ({ get: mockGetSystemConfig })),
  getBuiltinPromptDao: jest.fn(() => ({ findEnabled: jest.fn(async () => []) })),
  getBuiltinResourceDao: jest.fn(() => ({ findEnabled: jest.fn(async () => []) })),
  getUserDao: jest.fn(() => ({
    findByUsername: mockFindUserByUsername,
  })),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getGroupDao: jest.fn(() => ({
    findByName: mockFindGroupByName,
    findById: jest.fn(async () => undefined),
  })),
  getUserDao: jest.fn(() => ({
    findByUsername: mockFindUserByUsername,
  })),
  getServerDao: jest.fn(() => ({
    findAll: jest.fn(async () => []),
    findById: jest.fn(async () => undefined),
  })),
  getSystemConfigDao: jest.fn(() => ({ get: jest.fn(async () => ({})) })),
}));

jest.mock('../../src/services/fileStaging/settings.js', () => ({
  getFileStagingSettings: (...args: unknown[]) => mockGetFileStagingSettings(...(args as [])),
  getStagingStateStore: (...args: unknown[]) => mockGetStagingStateStore(...(args as [])),
  isStagingRuntimeSupported: () => mockIsStagingRuntimeSupported(),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({ filterData: (data: any) => data })),
}));

jest.mock('../../src/services/userContextService.js', () => ({
  UserContextService: {
    getInstance: jest.fn(() => ({
      getCurrentUser: mockGetCurrentUser,
      hasUser: jest.fn(() => true),
      isAdmin: jest.fn(() => false),
      setCurrentUser: jest.fn(),
      clearCurrentUser: jest.fn(),
      runWithContext: jest.fn((action: () => unknown) => action()),
    })),
  },
}));

jest.mock('../../src/services/requestContextService.js', () => ({
  RequestContextService: {
    getInstance: jest.fn(() => ({
      getHostedAuthContext: jest.fn(() => null),
      getBearerKeyContext: jest.fn(() => ({})),
      getGroupContext: jest.fn(),
      getUsernameContext: mockGetUsernameContext,
      getKeyKindContext: mockGetKeyKindContext,
      getRequestContext: jest.fn(() => ({})),
      getBearerKeyExclusions: jest.fn(() => undefined),
      getSessionId: jest.fn(),
      getHeaders: jest.fn(() => undefined),
    })),
  },
}));

jest.mock('../../src/services/sseService.js', () => ({ getGroup: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
}));
const mockDescribeTool = jest.fn();
jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(async () => ({ tools: [] })),
  handleSearchToolsRequest: jest.fn(async () => ({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          tools: [{ name: 'ssh-upload', description: 'upload', serverName: 'ssh' }],
          metadata: { query: 'upload a file', totalResults: 1 },
        }),
      },
    ],
  })),
  handleDescribeToolRequest: (...args: unknown[]) => mockDescribeTool(...args),
  isSmartRoutingGroup: jest.fn(
    (group?: string) => group === '$smart' || group?.startsWith('$smart/') === true,
  ),
}));
jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/mcpOAuthProvider.js', () => ({ createOAuthProvider: jest.fn() }));
jest.mock('../../src/services/hostedAuthService.js', () => ({
  assertHostedToolAllowed: jest.fn(),
  filterHostedTools: jest.fn((_ctx: any, _name: string, tools: any[]) => tools),
  reserveHostedToolCall: jest.fn(),
  settleHostedToolCall: jest.fn(),
}));
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({ logToolCall: jest.fn() })),
}));
jest.mock('../../src/services/toolResultCompressionService.js', () => ({
  maybeCompressToolResult: jest.fn((r: any) => r),
}));
jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/services/groupService.js', () => ({
  getServerConfigsInGroup: jest.fn(async () => []),
  getServerConfigInGroup: jest.fn(async () => undefined),
  getServersInGroup: jest.fn(async () => []),
  normalizeGroupServers: jest.fn((servers: any[]) => servers),
  notifyToolChanged: jest.fn(),
}));
jest.mock('../../src/services/proxy.js', () => ({
  normalizeHeaders: jest.fn((h: any) => h),
  createFetchWithProxy: jest.fn(),
  getProxyConfigFromEnv: jest.fn(),
}));
jest.mock('../../src/config/index.js', () => ({
  __esModule: true,
  default: { mcpHubName: 'test', mcpHubVersion: '1.0.0', basePath: '' },
  expandEnvVars: jest.fn((v: string) => v),
  replaceEnvVars: jest.fn((v: any) => v),
  getNameSeparator: jest.fn(() => '-'),
  loadSettings: jest.fn(),
  getSettingsPath: jest.fn(),
}));
jest.mock('../../src/utils/mcpApps.js', () => ({
  MCP_APPS_CAPABILITIES: {},
  filterModelVisibleTools: jest.fn((_: any, tools: any[]) => tools),
  hasMcpAppsCapability: jest.fn(() => false),
  isAppOnlyTool: jest.fn(() => false),
  stripMcpAppsMetadata: jest.fn((t: any) => t),
}));
jest.mock('../../src/clients/openapi.js', () => ({ OpenAPIClient: jest.fn() }));
jest.mock('../../src/services/cloudService.js', () => ({
  getCloudService: jest.fn(() => ({ isEnabled: false })),
}));
jest.mock('../../src/services/changelogService.js', () => ({
  getChangelogService: jest.fn(() => ({ getChangelog: jest.fn() })),
}));
jest.mock('../../src/services/hostedMode.js', () => ({
  isHostedModeEnabled: jest.fn(() => false),
}));
jest.mock('../../src/services/hostedControlPlaneClient.js', () => ({
  getHostedControlPlaneClient: jest.fn(),
}));

import * as mcpService from '../../src/services/mcpService.js';

const textOf = (result: any): string => result?.content?.[0]?.text ?? '';

const makeSshStagingServer = (
  version: string | undefined,
): ServerInfo & { config: ServerConfig } => ({
  name: 'shared-cred',
  owner: 'admin',
  visibility: 'public',
  status: 'connected',
  enabled: true,
  error: null,
  createTime: 0,
  version,
  tools: [
    {
      name: 'shared-cred-upload',
      description: 'upload',
      inputSchema: {
        type: 'object',
        properties: {
          localPath: { type: 'string' },
          remotePath: { type: 'string' },
        },
      },
    },
  ],
  prompts: [],
  resources: [],
  config: {
    id: '22222222-2222-2222-2222-222222222222',
    type: 'stdio',
    command: 'npx',
    args: [
      '-y',
      '@fangjunjie/ssh-mcp-server@1.11.0',
      '--host',
      '{{args.ssh_host}}',
      '--port',
      '{{args.ssh_port}}',
      '--username',
      '{{args.ssh_user}}',
      '--privateKey',
      '{{args.ssh_key}}',
    ],
    enabled: true,
    visibility: 'public',
    staging: { adapter: 'ssh', shared: true },
    credentialTemplate: [
      { target: 'args', name: 'ssh_host' },
      { target: 'args', name: 'ssh_port' },
      { target: 'args', name: 'ssh_user' },
      { target: 'args', name: 'ssh_key' },
    ],
    tools: {
      upload: {
        enabled: true,
        fileStaging: { enabled: true, inputParams: ['localPath'] },
      },
    },
  },
});

const makeListedStagingServer = () => {
  const server = makeSshStagingServer('1.11.0');
  server.owner = 'alice';
  server.visibility = 'private';
  server.config = {
    ...server.config,
    visibility: 'private',
    owner: 'alice',
    args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'],
    staging: { adapter: 'ssh' },
    credentialTemplate: undefined,
    tools: {
      upload: {
        enabled: true,
        hiddenParams: ['privateOptions', 'hiddenOutput'],
        fileStaging: {
          enabled: true,
          inputParams: ['localPath', 'privateOptions.source'],
          outputParams: ['options.dest', 'hiddenOutput'],
        },
      },
    },
  };
  server.tools[0].inputSchema = {
    type: 'object',
    required: ['localPath', 'remotePath'],
    properties: {
      localPath: { type: 'string', description: 'Source file' },
      remotePath: { type: 'string', description: 'Remote path' },
      options: {
        type: 'object',
        properties: { dest: { type: 'string', description: 'Destination file' } },
      },
      privateOptions: { type: 'object', properties: { source: { type: 'string' } } },
      hiddenOutput: { type: 'string' },
    },
  };
  server.tools.push({
    name: 'shared-cred-list',
    description: 'List files',
    inputSchema: { type: 'object', properties: { remotePath: { type: 'string' } } },
  });
  return server;
};

const registerListedServer = (server: ReturnType<typeof makeListedStagingServer>) => {
  mcpService.setServerInfosForTest([server]);
  mockFindServerById.mockImplementation(async (name) =>
    name === server.name ? server.config : undefined,
  );
};

const listTools = (group = ''): Promise<{ tools: Tool[]; stagingTools?: boolean }> =>
  mcpService.handleListToolsRequest({}, { sessionId: 's1', group });

const enableStaging = () => {
  mockGetFileStagingSettings.mockResolvedValue({
    enabled: true,
    maxFileBytes: 104857600,
    inlineMaxBytes: 1048576,
    perUserQuotaBytes: 1073741824,
  } as any);
  const createReadyRef = jest.fn(async () => ({
    ref: 'mcpfile://aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    state: 'ready',
    size: 1,
  }));
  mockGetStagingStateStore.mockResolvedValue({ createReadyRef } as any);
  return createReadyRef;
};

const callUpload = () =>
  mcpService.handleCallToolRequest(
    {
      params: {
        name: 'mcphub_file_upload',
        arguments: { filename: 'a.txt', content_base64: 'YQ==' },
      },
    },
    { sessionId: 's1' },
  );

describe('hub staging tools at the public MCP entry points', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSystemConfig.mockResolvedValue({ normalizeToolNames: true });
    mockGetFileStagingSettings.mockResolvedValue({ enabled: false });
    mockIsStagingRuntimeSupported.mockReturnValue(true);
    mockFindGroupByName.mockResolvedValue(undefined);
    mockFindServerById.mockResolvedValue(undefined);
    mockFindUserByUsername.mockImplementation(async (name) =>
      name === mockAliceUser.username ? mockAliceUser : undefined,
    );
    mockGetCurrentUser.mockReturnValue(mockAliceUser);
    mockGetUsernameContext.mockReturnValue('alice');
    mockGetKeyKindContext.mockReturnValue('user');
  });

  afterEach(() => {
    mcpService.setServerInfosForTest([]);
  });

  it('answers a reserved hub name without touching an upstream client', async () => {
    const result = await mcpService.handleCallToolRequest(
      { params: { name: 'mcphub_file_status', arguments: { ref: 'mcpfile://x' } } },
      { sessionId: 's1' },
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/not enabled/i);
    expect(mockGetSystemConfig).not.toHaveBeenCalled();
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it('rejects a reserved hub name smuggled through a nested call_tool', async () => {
    const result = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'call_tool',
          arguments: { toolName: 'mcphub_file_upload', arguments: { filename: 'a.txt' } },
        },
      },
      { sessionId: 's1' },
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/cannot be called through call_tool/i);
    expect(mockGetSystemConfig).not.toHaveBeenCalled();
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it('lets describe_tool answer for a hub name instead of refusing it', async () => {
    enableStaging();
    mockDescribeTool.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ tool: { name: 'mcphub_file_upload' } }) }],
    });

    const result = await mcpService.handleCallToolRequest(
      { params: { name: 'describe_tool', arguments: { toolName: 'mcphub_file_upload' } } },
      { sessionId: 's1', group: '$smart' },
    );

    // The guard exists to block call_tool, not describe_tool (#1056 PR3).
    expect(textOf(result)).not.toMatch(/cannot be called through call_tool/i);
    expect(mockDescribeTool).toHaveBeenCalled();
  });

  it('does not mint an upload link when install.baseUrl is unset', async () => {
    enableStaging();
    mcpService.setServerInfosForTest([makeSshStagingServer(undefined)]);
    mockGetSystemConfig.mockResolvedValue({});
    const createReservedRef = jest.fn();
    mockGetStagingStateStore.mockResolvedValue({ createReservedRef } as any);

    const result = await mcpService.handleCallToolRequest(
      { params: { name: 'mcphub_file_request_upload', arguments: { filename: 'x.txt' } } },
      { sessionId: 's1' },
    );

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/install\.baseUrl/);
    // No ref may be reserved before the link can actually be minted.
    expect(createReservedRef).not.toHaveBeenCalled();
  });

  it('does not advertise hub tools on a $smart route when staging is disabled', async () => {
    const listed = await listTools('$smart');
    expect(listed.tools.some((tool) => tool.name.startsWith('mcphub_file_'))).toBe(false);
  });

  it('resolves a shared credential server before its per-user runtime reports a version', async () => {
    const createReadyRef = enableStaging();
    mcpService.setServerInfosForTest([makeSshStagingServer(undefined)]);

    const result = await callUpload();

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('mcpfile://');
    expect(createReadyRef).toHaveBeenCalledTimes(1);
  });

  it('does not resolve a connected shared server whose reported version is not pinned', async () => {
    // Target resolution only; dispatch.test.ts covers the call-time version check.
    const createReadyRef = enableStaging();
    mcpService.setServerInfosForTest([makeSshStagingServer('1.11.1')]);

    const result = await callUpload();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/no staging-enabled/i);
    expect(createReadyRef).not.toHaveBeenCalled();
  });

  it('does not resolve a non-credential server before it reports a version', async () => {
    const createReadyRef = enableStaging();
    const server = makeSshStagingServer(undefined);
    server.name = 'plain-ssh';
    server.visibility = 'private';
    server.owner = 'alice';
    server.config.visibility = 'private';
    server.config.staging = { adapter: 'ssh' };
    server.config.credentialTemplate = undefined;
    server.config.startOnDemand = true;
    mcpService.setServerInfosForTest([server]);

    const result = await callUpload();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/no staging-enabled/i);
    expect(createReadyRef).not.toHaveBeenCalled();
  });

  it('lists the hub tools on a $smart route when a staging target exists', async () => {
    enableStaging();
    mcpService.setServerInfosForTest([makeSshStagingServer(undefined)]);

    const listed = await listTools('$smart');
    const names = listed.tools.map((tool) => tool.name);

    // The route is a $smart route in this harness, so the meta-tools and the
    // hub built-ins must both be present.
    expect(names).toContain('mcphub_file_upload');
    expect(names).toContain('mcphub_file_request_upload');
    expect(listed.stagingTools).toBe(true);
  });

  it('describes the staging ref workflow in the hub tool definitions', async () => {
    enableStaging();
    mcpService.setServerInfosForTest([makeSshStagingServer(undefined)]);

    const { tools } = await listTools('$smart');
    const findTool = (name: string) => tools.find((tool) => tool.name === name);
    const upload = findTool('mcphub_file_upload');
    expect(upload?.description).toMatch(
      /ready mcpfile:\/\/.*input.*reserved mcpfile:\/\/.*output/i,
    );
    expect(upload?.description).toMatch(/never use a reserved ref as input/i);
    expect(upload?.description).toMatch(/same ref twice/i);
    expect(upload?.description).toMatch(/mcphub_file_status.*mcphub_file_download/);
    expect(upload?.inputSchema).toMatchObject({
      properties: {
        content_base64: { description: expect.stringMatching(/ready input.*reserved output/i) },
      },
    });

    const requestUpload = findTool('mcphub_file_request_upload');
    expect(requestUpload?.description).toMatch(/one-time browser upload.*reserved.*becomes ready/i);
    expect(requestUpload?.description).toMatch(/poll mcphub_file_status with upload_token.*input/i);

    const status = findTool('mcphub_file_status');
    expect(status?.description).toMatch(/reserved.*ready.*failed.*expired/i);
    expect(status?.description).toMatch(/size.*sha-256.*expiry.*ref.*upload_token/i);
    expect(status?.inputSchema).toMatchObject({
      properties: { upload_token: { description: expect.stringMatching(/poll.*ready.*input/i) } },
    });

    const download = findTool('mcphub_file_download');
    expect(download?.description).toMatch(/one-time download url.*ready mcpfile:\/\//i);
    expect(download?.inputSchema).toMatchObject({
      properties: { ref: { description: expect.stringMatching(/ready mcpfile:\/\//i) } },
    });
  });

  it('annotates only visible staged parameters without altering the upstream catalog', async () => {
    enableStaging();
    const server = makeListedStagingServer();
    const upstreamTools = structuredClone(server.tools);
    registerListedServer(server);

    const { tools } = await listTools();

    const staged = tools.find((tool) => tool.name === 'shared-cred-upload');
    expect(staged?.description).toMatch(/^upload\s+\[File staging\]/);
    expect(staged?.description).toMatch(/localPath.*ready/i);
    expect(staged?.description).toMatch(/options\.dest.*reserved/i);
    expect(staged?.description).not.toMatch(/remotePath|privateOptions|hiddenOutput/);
    expect(staged?.inputSchema).toMatchObject({
      required: ['localPath', 'remotePath'],
      properties: {
        localPath: {
          type: 'string',
          description: expect.stringMatching(/^Source file\s+\[File staging input:/),
        },
        remotePath: { type: 'string', description: 'Remote path' },
        options: {
          type: 'object',
          properties: {
            dest: {
              type: 'string',
              description: expect.stringMatching(/^Destination file\s+\[File staging output:/),
            },
          },
        },
      },
    });
    expect(staged?.inputSchema.properties).not.toHaveProperty('privateOptions');
    expect(staged?.inputSchema.properties).not.toHaveProperty('hiddenOutput');
    expect(tools.find((tool) => tool.name === 'shared-cred-list')).toEqual(upstreamTools[1]);
    expect(server.tools).toEqual(upstreamTools);
  });

  it('omits staging hints for optional hidden parameters while keeping required staged parameters', async () => {
    enableStaging();
    const server = makeListedStagingServer();
    const upstreamUpload = server.tools[0];
    server.tools = [
      {
        ...upstreamUpload,
        inputSchema: {
          ...upstreamUpload.inputSchema,
          required: ['localPath'],
        },
      },
      ...server.tools.slice(1),
    ];
    registerListedServer(server);
    const upload = server.config.tools?.upload;
    mockFindServerById.mockResolvedValue({
      ...server.config,
      tools: {
        upload: {
          ...upload,
          enabled: true,
          hiddenParams: [...(upload?.hiddenParams ?? []), 'localPath', 'options'],
        },
      },
    });

    const { tools } = await listTools();
    const staged = tools.find((tool) => tool.name === 'shared-cred-upload');

    expect(staged?.description).toMatch(/localPath.*ready/i);
    expect(staged?.inputSchema.properties.localPath.description).toContain('[File staging input:');
    expect(staged?.description).not.toContain('options.dest');
    expect(staged?.inputSchema.properties).not.toHaveProperty('options');
  });

  it.each<[string, boolean, string]>([
    ['team', false, 'transfers-upload'],
    ['team', true, 'upload'],
    ['$smart/team', false, 'transfers-upload'],
    ['$smart/team', true, 'upload'],
    ['shared-cred', false, 'upload'],
  ])(
    'annotates %s with preserveToolNames=%s as %s',
    async (group, preserveToolNames, exposedName) => {
      enableStaging();
      const server = makeListedStagingServer();
      registerListedServer(server);
      mockFindGroupByName.mockImplementation(async (name) =>
        name === 'team'
          ? {
              id: 'team-1',
              name,
              servers: [
                {
                  name: server.name,
                  alias: 'transfers',
                  preserveToolNames,
                  pinnedTools: ['upload'],
                },
              ],
            }
          : undefined,
      );

      const listed = await listTools(group);

      expect(listed.stagingTools).toBe(true);
      expect(listed.tools.find((tool) => tool.name === exposedName)?.description).toContain(
        '[File staging]',
      );
    },
  );

  it('does not copy staging hints to a pinned tool with the same projected name', async () => {
    enableStaging();
    const staged = makeListedStagingServer();
    const ordinary: ServerInfo = {
      ...staged,
      name: 'shared',
      config: { type: 'stdio' },
      tools: [{ name: 'shared-cred-upload', description: 'Ordinary upload', inputSchema: {} }],
    };
    mcpService.setServerInfosForTest([ordinary, staged]);
    mockFindGroupByName.mockResolvedValue({
      id: 'team-1',
      name: 'team',
      servers: [
        { name: ordinary.name, pinnedTools: ['cred-upload'] },
        { name: staged.name },
      ],
    });

    const { tools, stagingTools } = await listTools('$smart/team');

    expect(stagingTools).toBe(true);
    expect(tools.find((tool) => tool.name === 'shared-cred-upload')).toEqual(ordinary.tools[0]);
  });

  it.each<[string, (server: ReturnType<typeof makeListedStagingServer>) => void]>([
    ['staging is disabled', () => mockGetFileStagingSettings.mockResolvedValue({ enabled: false })],
    ['replica mode is active', () => mockIsStagingRuntimeSupported.mockReturnValue(false)],
    [
      'there is no authenticated user',
      () => {
        mockGetUsernameContext.mockReturnValue(undefined);
        mockGetCurrentUser.mockReturnValue(null);
      },
    ],
    ['the caller uses a system key', () => mockGetKeyKindContext.mockReturnValue('system')],
    ['the caller has no matching user', () => mockFindUserByUsername.mockResolvedValue(undefined)],
    [
      'the server has a mismatched version',
      (server) => {
        server.version = '1.11.1';
      },
    ],
    [
      'the server has an invalid config',
      (server) => {
        server.config.command = 'ssh';
      },
    ],
    [
      'the server has a legacy id',
      (server) => {
        server.config.id = legacyServerId(server.name);
      },
    ],
  ])('omits staging annotations and hub definitions when %s', async (_reason, configure) => {
    enableStaging();
    const server = makeListedStagingServer();
    configure(server);
    registerListedServer(server);

    const listed = await listTools();

    expect(listed.stagingTools).toBeUndefined();
    expect(listed.tools.map((tool) => tool.name)).toEqual([
      'shared-cred-upload',
      'shared-cred-list',
    ]);
    expect(JSON.stringify(listed.tools)).not.toContain('[File staging');
  });

  it('guides multi-target routes with exact server aliases and accepts them on upload tools', async () => {
    mockGetSystemConfig.mockResolvedValue({
      normalizeToolNames: true,
      install: { baseUrl: 'https://hub.example' },
    });
    mockGetFileStagingSettings.mockResolvedValue({
      enabled: true,
      maxFileBytes: 104857600,
      inlineMaxBytes: 1048576,
      perUserQuotaBytes: 1073741824,
      uploadTtlSeconds: 900,
    } as any);
    const createReadyRef = jest.fn(async () => ({
      ref: 'mcpfile://11111111-1111-4111-8111-111111111111',
      state: 'ready',
      size: 1,
    }));
    const createUploadLink = jest.fn(async () => ({
      record: { ref: 'mcpfile://22222222-2222-4222-8222-222222222222', state: 'reserved' },
      token: 'tok-1',
      expiresAt: '2026-12-03T00:00:00.000Z',
    }));
    mockGetStagingStateStore.mockResolvedValue({ createReadyRef, createUploadLink } as any);

    const first = makeListedStagingServer();
    const second = makeListedStagingServer();
    second.name = 'sftp-box';
    second.config.id = '44444444-4444-4444-4444-444444444444';
    second.tools = [
      {
        name: 'sftp-box-upload',
        description: 'sftp upload',
        inputSchema: structuredClone(first.tools[0].inputSchema),
      },
    ];
    mcpService.setServerInfosForTest([first, second]);
    mockFindServerById.mockImplementation(async (name) =>
      name === first.name ? first.config : name === second.name ? second.config : undefined,
    );
    mockFindGroupByName.mockImplementation(async (name) =>
      name === 'team'
        ? {
            id: 'team-1',
            name,
            servers: [
              { name: first.name, alias: 'files-a', preserveToolNames: true, pinnedTools: ['upload'] },
              { name: second.name, alias: 'files-b', pinnedTools: ['upload'] },
            ],
          }
        : undefined,
    );

    const listed = await listTools('$smart/team');
    const pinnedUpload = listed.tools.find((tool) => tool.name === 'upload');
    const secondUpload = listed.tools.find((tool) => tool.name === 'files-b-upload');
    expect(pinnedUpload?.description).toContain(
      'Pass server "files-a" to mcphub_file_upload and mcphub_file_request_upload.',
    );
    expect(secondUpload?.description).toContain(
      'Pass server "files-b" to mcphub_file_upload and mcphub_file_request_upload.',
    );

    const uploadedByAlias = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'mcphub_file_upload',
          arguments: { filename: 'a.txt', content_base64: 'YQ==', server: 'files-a' },
        },
      },
      { sessionId: 's1', group: '$smart/team' },
    );
    expect(uploadedByAlias.isError).toBeFalsy();
    expect(createReadyRef).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serverName: first.name,
        serverId: first.config.id,
      }),
      expect.any(Buffer),
    );

    const linkByAlias = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'mcphub_file_request_upload',
          arguments: { filename: 'b.txt', server: 'files-b' },
        },
      },
      { sessionId: 's1', group: '$smart/team' },
    );
    expect(linkByAlias.isError).toBeFalsy();
    expect(createUploadLink).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serverName: second.name,
        serverId: second.config.id,
      }),
      900,
    );

    const uploadedByInternalName = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'mcphub_file_upload',
          arguments: { filename: 'c.txt', content_base64: 'YQ==', server: first.name },
        },
      },
      { sessionId: 's1', group: '$smart/team' },
    );
    expect(uploadedByInternalName.isError).toBeFalsy();

    // Ambiguous group aliases fall back to internal server names in hints and fail closed on alias calls.
    mockFindGroupByName.mockImplementation(async (name) =>
      name === 'team'
        ? {
            id: 'team-1',
            name,
            servers: [
              { name: first.name, alias: 'dup' },
              { name: second.name, alias: 'dup' },
            ],
          }
        : undefined,
    );
    const dupListed = await listTools('team');
    expect(dupListed.tools.find((tool) => tool.name === 'dup-upload')?.description).toContain(
      `Pass server "${first.name}" to mcphub_file_upload and mcphub_file_request_upload.`,
    );
    const ambiguousCall = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'mcphub_file_upload',
          arguments: { filename: 'd.txt', content_base64: 'YQ==', server: 'dup' },
        },
      },
      { sessionId: 's1', group: 'team' },
    );
    expect(ambiguousCall.isError).toBe(true);
    expect(textOf(ambiguousCall)).toBe('Staging reference not found');
    expect(createReadyRef).toHaveBeenCalledTimes(2);

    const extractHintedServer = (description?: string): string => {
      const match = description?.match(
        /Pass server "([^"]+)" to mcphub_file_upload and mcphub_file_request_upload\./,
      );
      expect(match?.[1]).toBeTruthy();
      return match![1];
    };

    // Existing internal-name compatibility when another server uses that name as its group alias.
    createReadyRef.mockClear();
    mockFindGroupByName.mockImplementation(async (name) =>
      name === 'team'
        ? {
            id: 'team-1',
            name,
            servers: [
              { name: first.name, alias: second.name },
              { name: second.name, alias: 'files' },
            ],
          }
        : undefined,
    );
    const collisionListed = await listTools('team');
    const firstCollisionHint = extractHintedServer(
      collisionListed.tools.find((tool) => tool.name === `${second.name}-upload`)?.description,
    );
    const secondCollisionHint = extractHintedServer(
      collisionListed.tools.find((tool) => tool.name === 'files-upload')?.description,
    );
    expect(firstCollisionHint).toBe(first.name);
    expect(secondCollisionHint).toBe('files');

    const legacyInternalCall = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'mcphub_file_upload',
          arguments: { filename: 'legacy.txt', content_base64: 'YQ==', server: second.name },
        },
      },
      { sessionId: 's1', group: 'team' },
    );
    expect(legacyInternalCall.isError).toBeFalsy();
    expect(createReadyRef).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serverName: second.name,
        serverId: second.config.id,
      }),
      expect.any(Buffer),
    );

    const firstFallbackCall = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'mcphub_file_upload',
          arguments: { filename: 'd1.txt', content_base64: 'YQ==', server: firstCollisionHint },
        },
      },
      { sessionId: 's1', group: 'team' },
    );
    expect(firstFallbackCall.isError).toBeFalsy();
    expect(createReadyRef).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serverName: first.name,
        serverId: first.config.id,
      }),
      expect.any(Buffer),
    );

    const secondFilesCall = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'mcphub_file_upload',
          arguments: { filename: 'd2.txt', content_base64: 'YQ==', server: secondCollisionHint },
        },
      },
      { sessionId: 's1', group: 'team' },
    );
    expect(secondFilesCall.isError).toBeFalsy();
    expect(createReadyRef).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serverName: second.name,
        serverId: second.config.id,
      }),
      expect.any(Buffer),
    );
    expect(createReadyRef).toHaveBeenCalledTimes(3);

    // Swapped aliases: first is aliased as second.name and second is aliased as first.name.
    createReadyRef.mockClear();
    mockFindGroupByName.mockImplementation(async (name) =>
      name === 'team'
        ? {
            id: 'team-1',
            name,
            servers: [
              { name: first.name, alias: second.name },
              { name: second.name, alias: first.name },
            ],
          }
        : undefined,
    );
    const swappedListed = await listTools('team');
    const firstSwappedHint = extractHintedServer(
      swappedListed.tools.find((tool) => tool.name === `${second.name}-upload`)?.description,
    );
    const secondSwappedHint = extractHintedServer(
      swappedListed.tools.find((tool) => tool.name === `${first.name}-upload`)?.description,
    );
    expect(firstSwappedHint).toBe(first.name);
    expect(secondSwappedHint).toBe(second.name);

    const omittedServerCall = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'mcphub_file_upload',
          arguments: { filename: 'missing.txt', content_base64: 'YQ==' },
        },
      },
      { sessionId: 's1', group: 'team' },
    );
    expect(omittedServerCall.isError).toBe(true);
    expect(createReadyRef).not.toHaveBeenCalled();

    const firstSwappedCall = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'mcphub_file_upload',
          arguments: { filename: 'e.txt', content_base64: 'YQ==', server: firstSwappedHint },
        },
      },
      { sessionId: 's1', group: 'team' },
    );
    expect(firstSwappedCall.isError).toBeFalsy();
    expect(createReadyRef).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serverName: first.name,
        serverId: first.config.id,
      }),
      expect.any(Buffer),
    );

    const secondSwappedCall = await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'mcphub_file_upload',
          arguments: { filename: 'f.txt', content_base64: 'YQ==', server: secondSwappedHint },
        },
      },
      { sessionId: 's1', group: 'team' },
    );
    expect(secondSwappedCall.isError).toBeFalsy();
    expect(createReadyRef).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serverName: second.name,
        serverId: second.config.id,
      }),
      expect.any(Buffer),
    );
    expect(createReadyRef).toHaveBeenCalledTimes(2);
  });

  it('omits staging annotations and hub tools when all declared params fail known schema checks', async () => {
    enableStaging();
    const server = makeListedStagingServer();
    server.config.tools = {
      upload: {
        enabled: true,
        fileStaging: { enabled: true, inputParams: ['missingPath'] },
      },
    };
    registerListedServer(server);

    const listed = await listTools();

    expect(listed.stagingTools).toBeUndefined();
    expect(listed.tools.map((tool) => tool.name)).toEqual([
      'shared-cred-upload',
      'shared-cred-list',
    ]);
    expect(JSON.stringify(listed.tools)).not.toContain('[File staging');
  });

  it('surfaces the hub tools in a $smart search_tools answer', async () => {
    enableStaging();
    mcpService.setServerInfosForTest([makeSshStagingServer(undefined)]);

    const result = await mcpService.handleCallToolRequest(
      { params: { name: 'search_tools', arguments: { query: 'upload a file' } } },
      { sessionId: 's1', group: '$smart' },
    );
    const payload = JSON.parse(result.content[0].text);

    const names = payload.tools.map((tool: any) => tool.name);
    expect(names).toContain('mcphub_file_upload');
    expect(payload.metadata.stagingTools).toBe(true);
  });
});
