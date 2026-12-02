/**
 * Smart Routing exposes staging instructions in hub and upstream tool definitions.
 */
import type {
  IGroup,
  IUser,
  ServerConfig,
  ServerInfo,
  SystemConfig,
  Tool,
} from '../../src/types/index.js';
import type { RequestContext } from '../../src/services/requestContextService.js';

const mockGetSystemConfig = jest.fn<Promise<SystemConfig>, []>();
const mockFindServer = jest.fn<Promise<ServerConfig | undefined>, [name: string]>();
const mockFindServers = jest.fn<Promise<Array<ServerConfig & { name: string }>>, []>();
const mockFindGroups = jest.fn<Promise<IGroup[]>, []>();
const mockFindGroup = jest.fn<Promise<IGroup | undefined>, [name: string]>();
const mockFindUser = jest.fn<Promise<IUser | undefined>, [username: string]>();
type SearchTools = typeof import('../../src/services/vectorSearchService.js').searchToolsByVector;
const mockSearchToolsByVector = jest.fn<ReturnType<SearchTools>, Parameters<SearchTools>>();
const mockIsReplicaMode = jest.fn(() => false);

jest.mock('../../src/dao/index.js', () => jest.requireMock('../../src/dao/DaoFactory.js'));
jest.mock('../../src/dao/DaoFactory.js', () => ({
  getServerDao: () => ({ findAll: mockFindServers, findById: mockFindServer }),
  getGroupDao: () => ({ findAll: mockFindGroups, findByName: mockFindGroup }),
  getSystemConfigDao: () => ({ get: mockGetSystemConfig }),
  getUserDao: () => ({ findByUsername: mockFindUser }),
}));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  searchToolsByVector: mockSearchToolsByVector,
}));
jest.mock('../../src/services/services.js', () => ({
  getDataService: () => ({ filterData: (items: unknown[]) => items }),
}));
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: () => ({ logToolCall: jest.fn() }),
}));
jest.mock('../../src/services/sseService.js', () => ({ getGroup: jest.fn() }));
jest.mock('../../src/utils/replicaMode.js', () => ({
  isReplicaMode: mockIsReplicaMode,
}));
jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/mcpOAuthProvider.js', () => ({ createOAuthProvider: jest.fn() }));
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
jest.mock('../../src/services/proxy.js', () => ({
  normalizeHeaders: jest.fn((headers: unknown) => headers),
  createFetchWithProxy: jest.fn(),
  getProxyConfigFromEnv: jest.fn(),
}));
jest.mock('../../src/config/index.js', () => ({
  __esModule: true,
  default: { mcpHubName: 'test', mcpHubVersion: '1.0.0', basePath: '' },
  expandEnvVars: jest.fn((v: string) => v),
  replaceEnvVars: jest.fn((value: unknown) => value),
  getNameSeparator: jest.fn(() => '-'),
  loadSettings: jest.fn(),
  getSettingsPath: jest.fn(),
}));

import { handleCallToolRequest, setServerInfosForTest } from '../../src/services/mcpService.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import {
  handleDescribeToolRequest,
  initSmartRoutingService,
} from '../../src/services/smartRoutingService.js';
import { DEFAULT_FILE_STAGING_SETTINGS } from '../../src/utils/fileStagingConfig.js';
import { legacyServerId } from '../../src/utils/serverIdentity.js';

beforeEach(() => {
  mockGetSystemConfig.mockResolvedValue({});
  mockFindServer.mockResolvedValue(undefined);
  mockFindServers.mockResolvedValue([]);
  mockFindGroup.mockResolvedValue(undefined);
  mockFindGroups.mockResolvedValue([]);
  mockFindUser.mockResolvedValue(undefined);
  mockSearchToolsByVector.mockResolvedValue([]);
  mockIsReplicaMode.mockReturnValue(false);
});

describe('describe_tool for hub built-ins', () => {
  it('returns the static definition in the MCP content envelope', async () => {
    const result = await handleDescribeToolRequest('mcphub_file_request_upload', 's1');

    // Same shape as the ordinary describe path: clients read content[0].text.
    expect(result.content[0].type).toBe('text');
    const payload = JSON.parse(result.content[0].text);
    expect(payload.tool).toMatchObject({
      name: 'mcphub_file_request_upload',
      server: 'mcphub',
    });
    expect(payload.tool.inputSchema.properties).toHaveProperty('filename');
    expect(payload.tool.inputSchema.properties).toHaveProperty('size_hint');
    expect(payload.metadata.message).toMatch(/hub tool/i);
  });

  it('still resolves ordinary tools through the routing path', async () => {
    // No server is registered in this harness, so the lookup reports the tool
    // as unavailable rather than returning the built-in definition.
    const result = await handleDescribeToolRequest('some-upstream-tool', 's1');
    const payload = JSON.parse(result.content[0].text);
    expect(payload.tool).toBeUndefined();
    expect(payload.error).toMatch(/not found/i);
  });
});

describe('staged upstream tools through Smart Routing MCP requests', () => {
  const fileStaging = { ...DEFAULT_FILE_STAGING_SETTINGS, enabled: true };
  const alice: IUser = {
    id: '11111111-1111-1111-1111-111111111111',
    username: 'alice',
    password: '',
  };
  const upstreamTool: Tool = {
    name: 'ssh-transfer',
    description: 'Transfer files',
    inputSchema: {
      type: 'object',
      required: ['localPath', 'remotePath'],
      properties: {
        localPath: { type: 'string', description: 'Source path' },
        remotePath: { type: 'string', description: 'Remote path' },
        options: {
          type: 'object',
          properties: { dest: { type: 'string', description: 'Destination path' } },
        },
        hiddenPath: { type: 'string' },
        hiddenOptions: { type: 'object', properties: { path: { type: 'string' } } },
      },
    },
  };
  let server: ServerInfo;
  let config: ServerConfig;
  let group: IGroup;

  beforeEach(() => {
    group = {
      id: '22222222-2222-2222-2222-222222222222',
      name: 'team',
      servers: [{ name: 'ssh', alias: 'files' }],
    };
    config = {
      id: '33333333-3333-3333-3333-333333333333',
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'],
      staging: { adapter: 'ssh' },
      tools: {
        transfer: {
          enabled: true,
          description: 'Configured transfer description',
          hiddenParams: ['hiddenPath', 'hiddenOptions'],
          fileStaging: {
            enabled: true,
            inputParams: ['localPath', 'hiddenPath'],
            outputParams: ['options.dest', 'hiddenOptions.path'],
          },
        },
      },
    };
    server = {
      name: 'ssh',
      status: 'connected',
      enabled: true,
      version: '1.11.0',
      error: null,
      tools: [upstreamTool],
      prompts: [],
      resources: [],
      createTime: 0,
      config,
    };
    mockGetSystemConfig.mockResolvedValue({ fileStaging });
    mockFindServer.mockResolvedValue(config);
    mockFindServers.mockResolvedValue([{ ...config, name: server.name }]);
    mockFindGroup.mockImplementation(async (name) => (name === group.name ? group : undefined));
    mockFindGroups.mockResolvedValue([group]);
    mockFindUser.mockImplementation(async (name) => (name === alice.username ? alice : undefined));
    mockSearchToolsByVector.mockResolvedValue([
      {
        serverName: server.name,
        toolName: upstreamTool.name,
        description: upstreamTool.description,
        inputSchema: upstreamTool.inputSchema,
        similarity: 0.9,
        toolSimilarity: 0.9,
        searchableText: 'transfer files',
      },
    ]);
    setServerInfosForTest([server]);
    initSmartRoutingService(
      () => [server],
      async (_serverName, tools) => tools,
      async (_group, _serverName, tools) => tools,
    );
  });

  afterEach(() => {
    setServerInfosForTest([]);
    initSmartRoutingService(
      () => [],
      async (_serverName, tools) => tools,
      async (_group, _serverName, tools) => tools,
    );
  });

  const callMetaTool = async (
    name: string,
    args: Record<string, unknown>,
    route: string,
    principal: Pick<RequestContext, 'username' | 'keyKind'>,
  ) => {
    const result = await RequestContextService.getInstance().runWithCustomRequestContext(
      { headers: {}, group: route, ...principal },
      () => handleCallToolRequest({ params: { name, arguments: args } }, { sessionId: 's1' }),
    );
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text) as { tool?: Tool; tools?: Tool[] };
  };

  const getDiscoveredTools = async (
    route: string,
    toolName: string,
    principal: Pick<RequestContext, 'username' | 'keyKind'> = { username: alice.username },
  ) => {
    const search = await callMetaTool(
      'search_tools',
      { query: 'transfer files' },
      route,
      principal,
    );
    const describe = await callMetaTool('describe_tool', { toolName }, route, principal);
    return [search.tools?.find((tool) => tool.name === toolName), describe.tool];
  };

  it.each<[route: string, toolName: string]>([
    ['$smart', 'ssh-transfer'],
    ['$smart/team', 'files-transfer'],
  ])(
    'annotates visible staging parameters in search and describe on %s',
    async (route, toolName) => {
      const original = structuredClone(upstreamTool);
      const discovered = await getDiscoveredTools(route, toolName);

      for (const tool of discovered) {
        expect(tool).toMatchObject({
          name: toolName,
          description: expect.stringContaining('Configured transfer description'),
        });
        expect(tool?.description).toContain('[File staging]');
        expect(tool?.description).toContain('localPath');
        expect(tool?.description).toContain('options.dest');
        expect(tool?.inputSchema).toHaveProperty(
          'properties.localPath.description',
          expect.stringMatching(/File staging input:.*ready mcpfile:\/\//),
        );
        expect(tool?.inputSchema).toHaveProperty(
          'properties.options.properties.dest.description',
          expect.stringMatching(/File staging output:.*reserved mcpfile:\/\//),
        );
        expect(tool?.inputSchema).toHaveProperty(
          'properties.remotePath.description',
          'Remote path',
        );
        expect(JSON.stringify(tool)).not.toMatch(/hiddenPath|hiddenOptions/);
      }
      expect(upstreamTool).toEqual(original);
    },
  );

  it.each([{ progressiveDisclosure: true }, { fullSchemaTopN: 0 }])(
    'keeps the staging description on compact search hits (%j)',
    async (smartRouting) => {
      mockGetSystemConfig.mockResolvedValue({
        fileStaging,
        smartRouting: {
          enabled: true,
          dbUrl: '',
          llmProviderBaseUrl: '',
          llmProviderApiKey: '',
          embeddingModel: '',
          ...smartRouting,
        },
      });

      const [searched, described] = await getDiscoveredTools('$smart', upstreamTool.name);

      expect(searched?.description).toContain('[File staging]');
      expect(searched).not.toHaveProperty('inputSchema');
      expect(described?.inputSchema).toHaveProperty(
        'properties.localPath.description',
        expect.stringContaining('[File staging input:'),
      );
    },
  );

  it('annotates a config-only group hit and filters its stored schema', async () => {
    server.status = 'disconnected';
    server.tools = [];
    config.startOnDemand = true;
    config.tools = { [upstreamTool.name]: { ...config.tools?.transfer, enabled: true } };
    group.servers = [{ name: server.name, alias: 'files', tools: ['transfer'] }];

    const { tools } = await callMetaTool(
      'search_tools',
      { query: 'transfer files' },
      '$smart/team',
      { username: alice.username },
    );
    const tool = tools?.find(({ name }) => name === 'files-transfer');

    expect(tool?.description).toContain('[File staging]');
    expect(tool?.inputSchema).toHaveProperty(
      'properties.localPath.description',
      expect.stringContaining('[File staging input:'),
    );
    expect(tool?.inputSchema).toHaveProperty(
      'properties.options.properties.dest.description',
      expect.stringContaining('[File staging output:'),
    );
    expect(JSON.stringify(tool)).not.toMatch(/hiddenPath|hiddenOptions/);
  });

  it.each<[reason: string, makeIneligible: () => void]>([
    ['staging is disabled', () => mockGetSystemConfig.mockResolvedValue({})],
    ['replica mode is active', () => mockIsReplicaMode.mockReturnValue(true)],
    [
      'the SSH profile is invalid',
      () => {
        config.command = 'ssh';
      },
    ],
    [
      'the server uses a legacy ID',
      () => {
        config.id = legacyServerId(server.name);
      },
    ],
    [
      'the server version mismatches',
      () => {
        server.version = '1.11.1';
      },
    ],
    [
      'all staged paths are hidden',
      () => {
        const staging = config.tools?.transfer.fileStaging;
        if (staging) {
          staging.inputParams = ['hiddenPath'];
          staging.outputParams = ['hiddenOptions.path'];
        }
      },
    ],
  ])('omits staging hints when %s', async (_reason, makeIneligible) => {
    makeIneligible();
    const discovered = await getDiscoveredTools('$smart', upstreamTool.name);

    for (const tool of discovered) {
      expect(tool?.description).toBe('Configured transfer description');
      expect(tool?.inputSchema).toHaveProperty('properties.localPath.description', 'Source path');
      expect(tool?.inputSchema).toHaveProperty(
        'properties.options.properties.dest.description',
        'Destination path',
      );
      expect(JSON.stringify(tool)).not.toMatch(/File staging|hiddenPath|hiddenOptions/);
    }
  });

  it.each<Pick<RequestContext, 'username' | 'keyKind'>>([
    {},
    { username: alice.username, keyKind: 'system' },
    { username: 'unknown-user' },
  ])('omits staging hints without a user principal (%j)', async (principal) => {
    const discovered = await getDiscoveredTools('$smart', upstreamTool.name, principal);

    for (const tool of discovered) {
      expect(tool?.description).toBe('Configured transfer description');
      expect(JSON.stringify(tool)).not.toMatch(/File staging|hiddenPath|hiddenOptions/);
    }
  });

  it('includes the exposed server alias in search and describe hints for multi-target routes', async () => {
    const secondConfig: ServerConfig = {
      ...config,
      id: '44444444-4444-4444-4444-444444444444',
      tools: {
        sync: {
          enabled: true,
          fileStaging: { enabled: true, inputParams: ['localPath'] },
        },
      },
    };
    const secondTool: Tool = {
      name: 'sftp-sync',
      description: 'Sync files',
      inputSchema: { type: 'object', properties: { localPath: { type: 'string' } } },
    };
    const secondServer: ServerInfo = {
      name: 'sftp',
      status: 'connected',
      enabled: true,
      version: '1.11.0',
      error: null,
      tools: [secondTool],
      prompts: [],
      resources: [],
      createTime: 0,
      config: secondConfig,
    };
    group.servers = [
      { name: server.name, alias: 'files' },
      { name: secondServer.name, alias: 'archive' },
    ];
    mockFindServer.mockImplementation(async (name) =>
      name === server.name ? config : name === secondServer.name ? secondConfig : undefined,
    );
    mockFindServers.mockResolvedValue([
      { ...config, name: server.name },
      { ...secondConfig, name: secondServer.name },
    ]);
    setServerInfosForTest([server, secondServer]);
    initSmartRoutingService(
      () => [server, secondServer],
      async (_serverName, tools) => tools,
      async (_group, _serverName, tools) => tools,
    );

    const discovered = await getDiscoveredTools('$smart/team', 'files-transfer');

    for (const tool of discovered) {
      expect(tool?.serverName).toBe('files');
      expect(tool?.description).toContain(
        'Pass server "files" to mcphub_file_upload and mcphub_file_request_upload.',
      );
    }
  });

  it.each<[reason: string, patch: () => void]>([
    [
      'missing parameter',
      () => {
        config.tools = {
          transfer: {
            enabled: true,
            description: 'Configured transfer description',
            fileStaging: { enabled: true, inputParams: ['nonexistent'] },
          },
        };
      },
    ],
    [
      'non-string parameter',
      () => {
        upstreamTool.inputSchema = {
          ...upstreamTool.inputSchema,
          properties: {
            ...upstreamTool.inputSchema.properties,
            localPath: { type: 'number', description: 'Source path' },
          },
        };
      },
    ],
  ])('omits search and describe staging hints when the schema rejects a declaration (%s)', async (_reason, patch) => {
    const originalSchema = upstreamTool.inputSchema;
    try {
      patch();
      const discovered = await getDiscoveredTools('$smart', upstreamTool.name);

      for (const tool of discovered) {
        expect(tool?.description).toBe('Configured transfer description');
        expect(JSON.stringify(tool)).not.toContain('[File staging');
      }
    } finally {
      upstreamTool.inputSchema = originalSchema;
    }
  });
});
