const mockServerDao = {
  findAll: jest.fn(),
  findById: jest.fn(),
};

const mockGroupDao = {
  findAll: jest.fn(),
  findById: jest.fn(),
  findByName: jest.fn(),
};

const mockCreateGroup = jest.fn();
const mockAddServer = jest.fn();

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => mockServerDao),
  getGroupDao: jest.fn(() => mockGroupDao),
  getUserDao: jest.fn(() => ({
    findByUsername: async (username: string) => ({ isAdmin: username === 'admin' }),
  })),
}));

jest.mock('../../src/services/groupService.js', () => ({
  createGroup: (...args: any[]) => mockCreateGroup(...args),
}));

jest.mock('../../src/services/mcpService.js', () => ({
  addServer: (...args: any[]) => mockAddServer(...args),
}));

import { exportTemplate, exportGroupTemplate, importTemplate } from '../../src/services/templateService.js';

describe('templateService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('round-trips Skills delivery and rejects unsupported template values', async () => {
    mockServerDao.findAll.mockResolvedValue([]);
    mockGroupDao.findAll.mockResolvedValue([
      { id: 'g1', name: 'Team', servers: [], skillsDelivery: 'off' },
    ]);
    mockGroupDao.findByName.mockResolvedValue(null);
    mockCreateGroup.mockResolvedValue({ id: 'new', name: 'Team' });

    const template = await exportTemplate({ name: 'Skills' });
    expect(template.groups[0]).toMatchObject({ skillsDelivery: 'off' });
    expect((await importTemplate(template, 'admin')).groupsCreated).toBe(1);
    expect(mockCreateGroup).toHaveBeenCalledWith('Team', undefined, [], 'admin', {
      skillsDelivery: 'off',
    });

    mockCreateGroup.mockClear();
    const invalid = {
      ...template,
      groups: [{ ...template.groups[0], skillsDelivery: 'invalid' }],
    };
    expect((await importTemplate(invalid, 'admin')).groupsCreated).toBe(0);
    expect(mockCreateGroup).not.toHaveBeenCalled();
  });

  describe('route servers (#1961)', () => {
    const route = {
      primary: 'search-eu',
      requireIdentical: true,
      defaultRoute: 'eu',
      members: { eu: 'search-eu', us: 'search-us' },
    };
    const remote = { type: 'streamable-http', url: 'https://example.com/mcp', owner: 'admin' };
    // The route comes first and its members are in no group; one is disabled.
    const servers = [
      { name: 'search', type: 'route', route, owner: 'admin', enabled: true },
      { name: 'search-eu', ...remote, enabled: true },
      { name: 'search-us', ...remote, enabled: false },
      { name: 'unrelated', ...remote, enabled: true },
    ];
    const group = { id: 'g1', name: 'Team', servers: ['search'] };

    // Behaves like the database: created servers can be found afterwards.
    const useEmptyHub = () => {
      const stored: any[] = [];
      mockServerDao.findAll.mockImplementation(async () => [...stored]);
      mockGroupDao.findByName.mockResolvedValue(null);
      mockCreateGroup.mockResolvedValue({ id: 'new' });
      mockAddServer.mockImplementation(async (name: string, config: object) => {
        stored.push({ name, ...config });
        return { success: true };
      });
    };

    const exportGroup = async () => {
      mockServerDao.findAll.mockResolvedValue(servers);
      mockGroupDao.findAll.mockResolvedValue([group]);
      return JSON.parse(JSON.stringify(await exportTemplate({ name: 'Routes' })));
    };

    it('exports a route with its configuration and all of its members', async () => {
      const template = await exportGroup();

      expect(Object.keys(template.servers)).toEqual(['search', 'search-eu', 'search-us']);
      expect(template.servers.search).toMatchObject({ type: 'route', route });
      expect(template.servers['search-us'].enabled).toBe(false);
      expect(template.groups[0].servers.map(({ name }: { name: string }) => name)).toEqual([
        'search',
      ]);
    });

    it('imports the members before the route that refers to them', async () => {
      const template = await exportGroup();
      useEmptyHub();

      const result = await importTemplate(template, 'admin');

      expect(result).toMatchObject({ serversCreated: 3, groupsCreated: 1 });
      expect(mockAddServer.mock.calls.map(([name]) => name)).toEqual([
        'search-eu',
        'search-us',
        'search',
      ]);
      expect(mockAddServer).toHaveBeenLastCalledWith('search', expect.objectContaining({ route }));
    });

    it('reports a route whose member does not exist instead of creating it', async () => {
      const template = await exportGroup();
      delete template.servers['search-us'];
      useEmptyHub();

      const result = await importTemplate(template, 'admin');

      expect(result.serversCreated).toBe(1);
      expect(result.details).toContainEqual({
        type: 'server',
        name: 'search',
        action: 'failed',
        message: expect.stringContaining("'search-us' which is not found or not accessible"),
      });
    });

    it('does not let a user import a route over a server they cannot see', async () => {
      const template = await exportGroup();
      template.servers = { search: template.servers.search };
      useEmptyHub();
      mockServerDao.findAll.mockResolvedValue(
        servers.slice(1).map((server) => ({ ...server, visibility: 'private' })),
      );

      const result = await importTemplate(template, 'alice', {
        username: 'alice',
        password: '',
        isAdmin: false,
      });

      expect(mockAddServer).not.toHaveBeenCalled();
      expect(result.details[0].message).toContain('not found or not accessible');
    });
  });

  it('round-trips group instructions and how a group exposes its servers', async () => {
    const servers = [
      {
        name: 'server1',
        alias: 'docs',
        tools: ['search', 'fetch'],
        prompts: 'all',
        resources: 'all',
        pinnedTools: ['search'],
      },
      {
        name: 'server2',
        preserveToolNames: true,
        tools: 'all',
        prompts: 'all',
        resources: 'all',
      },
    ];
    mockServerDao.findAll.mockResolvedValue([
      { name: 'server1', command: 'npx', args: ['-y', 'one'] },
      { name: 'server2', command: 'npx', args: ['-y', 'two'] },
    ]);
    mockGroupDao.findAll.mockResolvedValue([
      { id: 'g1', name: 'Team', instructions: 'Search before you fetch.', servers },
    ]);
    mockGroupDao.findByName.mockResolvedValue(null);
    mockCreateGroup.mockResolvedValue({ id: 'new', name: 'Team' });

    const template = await exportTemplate({ name: 'Exposure' });
    expect(template.groups).toEqual([
      { name: 'Team', instructions: 'Search before you fetch.', servers },
    ]);

    mockServerDao.findAll.mockResolvedValue([]);
    const result = await importTemplate(JSON.parse(JSON.stringify(template)), 'admin');
    expect(result.groupsCreated).toBe(1);
    expect(mockCreateGroup).toHaveBeenCalledWith('Team', undefined, servers, 'admin', {
      instructions: 'Search before you fetch.',
    });
  });

  it('omits unset group instructions and server exposure settings from templates', async () => {
    mockServerDao.findAll.mockResolvedValue([{ name: 'server1', command: 'npx' }]);
    mockGroupDao.findAll.mockResolvedValue([
      {
        id: 'g1',
        name: 'Team',
        instructions: '',
        servers: [{ name: 'server1', alias: '', preserveToolNames: false, pinnedTools: [] }],
      },
    ]);

    const [group] = (await exportTemplate({ name: 'Defaults' })).groups;
    expect(Object.keys(group)).not.toContain('instructions');
    expect(Object.keys(group.servers[0])).toEqual(['name', 'tools', 'prompts', 'resources']);
  });

  it('rejects templates with non-string group instructions', async () => {
    mockServerDao.findAll.mockResolvedValue([]);
    mockGroupDao.findByName.mockResolvedValue(null);

    const result = await importTemplate(
      {
        version: '1.0',
        name: 'Instructions',
        servers: {},
        groups: [{ name: 'Team', servers: [], instructions: { text: 'no' } }],
      },
      'admin',
    );
    expect(result.success).toBe(false);
    expect(mockCreateGroup).not.toHaveBeenCalled();
  });

  it('fails template groups with an empty or non-string name and trims valid ones', async () => {
    mockServerDao.findAll.mockResolvedValue([]);
    mockGroupDao.findByName.mockResolvedValue(null);
    mockCreateGroup.mockResolvedValue({ id: 'new', name: 'team' });

    const result = await importTemplate(
      {
        version: '1.0',
        name: 'Names',
        servers: {},
        groups: [{ name: '' }, { name: '   ' }, { name: 42 }, { name: ' team ', servers: [] }],
      },
      'admin',
    );

    const message = 'Group name must be a non-empty string';
    expect(result.details).toEqual([
      { type: 'group', name: '', action: 'failed', message },
      { type: 'group', name: '   ', action: 'failed', message },
      { type: 'group', name: '', action: 'failed', message },
      { type: 'group', name: 'team', action: 'created' },
    ]);
    expect(result.groupsCreated).toBe(1);
    expect(mockCreateGroup).toHaveBeenCalledTimes(1);
    expect(mockCreateGroup.mock.calls[0][0]).toBe('team');
    expect(mockGroupDao.findByName).toHaveBeenCalledWith('team');
  });

  describe('exportTemplate', () => {
    it('should export all groups and their servers', async () => {
      mockServerDao.findAll.mockResolvedValue([
        { name: 'server1', command: 'npx', args: ['-y', 'mcp-server'], env: { API_KEY: 'secret123' } },
        { name: 'server2', type: 'sse', url: 'http://localhost:3001' },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'Group A', description: 'Test group', servers: [{ name: 'server1', tools: 'all' }, { name: 'server2', tools: ['tool1'] }] },
      ]);

      const template = await exportTemplate({ name: 'My Template' });

      expect(template.version).toBe('1.0');
      expect(template.name).toBe('My Template');
      expect(template.groups).toHaveLength(1);
      expect(template.groups[0].name).toBe('Group A');
      expect(template.servers['server1']).toBeDefined();
      expect(template.servers['server2']).toBeDefined();
      // Secret should be stripped
      expect(template.servers['server1'].env?.API_KEY).toBe('${MCPHUB_SERVER1_ENV_API_KEY}');
      expect(template.requiredEnvVars).toContain('MCPHUB_SERVER1_ENV_API_KEY');
    });

    it('should filter by specific group IDs', async () => {
      mockServerDao.findAll.mockResolvedValue([
        { name: 'server1', command: 'npx' },
        { name: 'server2', command: 'node' },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'Group A', servers: [{ name: 'server1', tools: 'all' }] },
        { id: 'g2', name: 'Group B', servers: [{ name: 'server2', tools: 'all' }] },
      ]);

      const template = await exportTemplate({ name: 'Test', groupIds: ['g1'] });

      expect(template.groups).toHaveLength(1);
      expect(template.groups[0].name).toBe('Group A');
      expect(template.servers['server1']).toBeDefined();
      expect(template.servers['server2']).toBeUndefined();
    });

    it('should skip disabled servers and remove dangling group references when includeDisabledServers is false', async () => {
      mockServerDao.findAll.mockResolvedValue([
        { name: 'active', command: 'npx', enabled: true },
        { name: 'disabled', command: 'node', enabled: false },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'Group', servers: [{ name: 'active', tools: 'all' }, { name: 'disabled', tools: 'all' }] },
      ]);

      const template = await exportTemplate({ name: 'Test', includeDisabledServers: false });

      expect(template.servers['active']).toBeDefined();
      expect(template.servers['disabled']).toBeUndefined();
      expect(template.groups[0].servers).toEqual([
        { name: 'active', tools: 'all', prompts: 'all', resources: 'all' },
      ]);
    });

    it('should preserve prompt and resource selections in exported group configs', async () => {
      mockServerDao.findAll.mockResolvedValue([{ name: 'server1', command: 'npx', enabled: true }]);
      mockGroupDao.findAll.mockResolvedValue([
        {
          id: 'g1',
          name: 'Group',
          servers: [
            {
              name: 'server1',
              tools: ['search'],
              prompts: ['draft_prompt'],
              resources: ['resource://docs/guide'],
              skills: ['skill://docs/guide/SKILL.md'],
            },
          ],
        },
      ]);

      const template = await exportTemplate({ name: 'Test' });

      expect(template.groups[0].servers).toEqual([
        {
          name: 'server1',
          tools: ['search'],
          prompts: ['draft_prompt'],
          resources: ['resource://docs/guide'],
          skills: ['skill://docs/guide/SKILL.md'],
        },
      ]);
    });

    it('should preserve empty capability selections in exported group configs', async () => {
      mockServerDao.findAll.mockResolvedValue([{ name: 'server1', command: 'npx', enabled: true }]);
      mockGroupDao.findAll.mockResolvedValue([
        {
          id: 'g1',
          name: 'Group',
          servers: [
            {
              name: 'server1',
              tools: [],
              prompts: [],
              resources: [],
            },
          ],
        },
      ]);

      const template = await exportTemplate({ name: 'Test' });

      expect(template.groups[0].servers).toEqual([
        {
          name: 'server1',
          tools: [],
          prompts: [],
          resources: [],
        },
      ]);
    });

    it('preserves explicit OAuth metadata in exported templates', async () => {
      const authorizationServerMetadata = {
        issuer: 'https://as.example.com',
        authorization_endpoint: 'https://as.example.com/authorize',
        token_endpoint: 'https://as.example.com/token',
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
      };
      mockServerDao.findAll.mockResolvedValue([
        { name: 's1', type: 'streamable-http', url: 'https://private.example/mcp',
          oauth: { clientId: 'client', identityMode: 'personal', authorizationServerMetadata,
            authorizationParams: { access_type: 'offline', prompt: 'consent' },
            authorizationRelay: { allowedRedirectOrigins: ['https://login.example.com'] } } },
      ]);
      mockGroupDao.findAll.mockResolvedValue([{ id: 'g1', name: 'G', servers: ['s1'] }]);
      const template = await exportTemplate({ name: 'Test' });
      expect(template.servers.s1.oauth?.authorizationServerMetadata).toEqual(authorizationServerMetadata);
      expect(template.servers.s1.oauth?.identityMode).toBe('personal');
      expect(template.servers.s1.oauth?.authorizationParams).toEqual({
        access_type: 'offline',
        prompt: 'consent',
      });
      expect(template.servers.s1.oauth?.authorizationRelay).toEqual({
        allowedRedirectOrigins: ['https://login.example.com'],
      });
    });

    it('exports repository and documentation links and omits absent ones (#1495)', async () => {
      mockServerDao.findAll.mockResolvedValue([
        {
          name: 's1',
          command: 'npx',
          repositoryUrl: 'https://github.com/owner/repo',
          documentationUrl: 'https://docs.example.com',
        },
        { name: 's2', command: 'npx' },
      ]);
      mockGroupDao.findAll.mockResolvedValue([{ id: 'g1', name: 'G', servers: ['s1', 's2'] }]);

      const template = await exportTemplate({ name: 'Test' });

      expect(template.servers.s1.repositoryUrl).toBe('https://github.com/owner/repo');
      expect(template.servers.s1.documentationUrl).toBe('https://docs.example.com');
      expect(template.servers.s2).not.toHaveProperty('repositoryUrl');
      expect(template.servers.s2).not.toHaveProperty('documentationUrl');
    });

    it('exports server tags and omits an empty tag list (#1506)', async () => {
      mockServerDao.findAll.mockResolvedValue([
        { name: 's1', command: 'npx', tags: ['db', 'prod'] },
        { name: 's2', command: 'npx', tags: [] },
      ]);
      mockGroupDao.findAll.mockResolvedValue([{ id: 'g1', name: 'G', servers: ['s1', 's2'] }]);

      const template = await exportTemplate({ name: 'Test' });

      expect(template.servers.s1.tags).toEqual(['db', 'prod']);
      expect(template.servers.s2).not.toHaveProperty('tags');
    });

    it('exports an explicit Skills proxy opt-out', async () => {
      mockServerDao.findAll.mockResolvedValue([
        { name: 's1', type: 'streamable-http', url: 'https://example.com/mcp', proxySkills: false },
      ]);
      mockGroupDao.findAll.mockResolvedValue([{ id: 'g1', name: 'G', servers: ['s1'] }]);
      expect((await exportTemplate({ name: 'Test' })).servers.s1.proxySkills).toBe(false);
    });

    it('preserves standalone variable references and replaces hidden literal values', async () => {
      mockServerDao.findAll.mockResolvedValue([
        {
          name: 's1',
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          env: { TOKEN: '${MY_TOKEN}', CUSTOM: '${team-token}', REGION: 'us-east-1' },
          headers: { 'X-Key': '$HEADER_TOKEN', Authorization: 'synthetic ${OTHER_TOKEN}' },
          visibleValues: { env: ['REGION'] },
        },
      ]);
      mockGroupDao.findAll.mockResolvedValue([{ id: 'g1', name: 'G', servers: ['s1'] }]);

      const template = await exportTemplate({ name: 'Test' });

      expect(template.servers.s1.env).toEqual({
        TOKEN: '${MY_TOKEN}',
        CUSTOM: '${team-token}',
        REGION: 'us-east-1',
      });
      expect(template.servers.s1.headers).toEqual({
        'X-Key': '$HEADER_TOKEN',
        Authorization: '${MCPHUB_S1_HEADER_AUTHORIZATION}',
      });
      expect(template.requiredEnvVars).toEqual([
        'HEADER_TOKEN',
        'MCPHUB_S1_HEADER_AUTHORIZATION',
        'MY_TOKEN',
        'team-token',
      ]);
    });

    it('should strip Authorization headers', async () => {
      mockServerDao.findAll.mockResolvedValue([
        { name: 's1', type: 'sse', url: 'http://example.com', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, visibleValues: { headers: ['Content-Type'] } },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'G', servers: [{ name: 's1', tools: 'all' }] },
      ]);

      const template = await exportTemplate({ name: 'Test' });

      expect(template.servers['s1'].headers?.Authorization).toBe('${MCPHUB_S1_HEADER_AUTHORIZATION}');
      expect(template.servers['s1'].headers?.['Content-Type']).toBe('application/json');
      expect(template.requiredEnvVars).toContain('MCPHUB_S1_HEADER_AUTHORIZATION');
    });

    it('gives distinct placeholders to hidden keys across servers and header names', async () => {
      mockServerDao.findAll.mockResolvedValue([
        { name: 'remote-a', url: 'https://example.com/a', headers: { 'X-Key': 'a', 'X_Key': 'b' } },
        { name: 'remote_a', url: 'https://example.com/b', headers: { 'X-Key': 'c' } },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'G', servers: ['remote-a', 'remote_a'] },
      ]);
      const result = await exportTemplate({ name: 'Test' });
      const placeholders = Object.values(result.servers).flatMap(({ headers }) =>
        Object.values(headers ?? {}),
      );

      expect(new Set(placeholders).size).toBe(3);
      for (const value of placeholders) expect(value).toMatch(/^\$\{[A-Z_][A-Z0-9_]*\}$/);
      expect(result.requiredEnvVars).toHaveLength(3);
    });

    it('reserves explicit references before assigning placeholders to hidden values', async () => {
      mockServerDao.findAll.mockResolvedValue([
        { name: 'remote', url: 'https://example.com/a', headers: { 'X-Key': 'test-value' } },
        {
          name: 'other',
          url: 'https://example.com/b',
          headers: { 'X-Custom': '${MCPHUB_REMOTE_HEADER_X_KEY}' },
        },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'G', servers: ['remote', 'other'] },
      ]);
      const result = await exportTemplate({ name: 'Test' });

      expect(result.servers.other.headers?.['X-Custom']).toBe('${MCPHUB_REMOTE_HEADER_X_KEY}');
      expect(result.servers.remote.headers?.['X-Key']).toBe('${MCPHUB_REMOTE_HEADER_X_KEY_2}');
      expect(result.requiredEnvVars).toEqual([
        'MCPHUB_REMOTE_HEADER_X_KEY', 'MCPHUB_REMOTE_HEADER_X_KEY_2',
      ]);
    });

    it('should preserve non-secret proxy and oauth metadata and inline OpenAPI schema', async () => {
      const schema = {
        openapi: '3.1.0',
        info: {
          title: 'Inline API',
          version: '1.0.0',
        },
      };

      mockServerDao.findAll.mockResolvedValue([
        {
          name: 'openapi-server',
          type: 'openapi',
          enableKeepAlive: true,
          keepAliveInterval: 30000,
          proxy: {
            enabled: true,
            type: 'socks5',
            host: 'proxy.local',
            port: 1080,
            username: 'alice',
            password: 'proxy-secret',
          },
          oauth: {
            clientId: 'client-id',
            clientSecret: 'client-secret',
            scopes: ['read', 'write'],
            accessToken: 'access-token',
            refreshToken: 'refresh-token',
            resource: 'https://api.example.com',
            authorizationEndpoint: 'https://auth.example.com/authorize',
            tokenEndpoint: 'https://auth.example.com/token',
            dynamicRegistration: {
              enabled: true,
              issuer: 'https://auth.example.com',
              registrationEndpoint: 'https://auth.example.com/register',
              metadata: {
                client_name: 'MCPHub',
              },
              initialAccessToken: 'initial-token',
            },
            pendingAuthorization: {
              state: 'ignore-me',
            },
          },
          openapi: {
            version: '3.1.0',
            schema,
            passthroughHeaders: ['x-request-id'],
            security: {
              type: 'apiKey',
              apiKey: {
                name: 'X-API-Key',
                in: 'header',
                value: 'api-key-secret',
              },
            },
          },
        },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'G', servers: [{ name: 'openapi-server', tools: 'all' }] },
      ]);

      const template = await exportTemplate({ name: 'Test' });
      const config = template.servers['openapi-server'];

      expect(config.enableKeepAlive).toBe(true);
      expect(config.keepAliveInterval).toBe(30000);
      expect(config.proxy).toEqual(
        expect.objectContaining({
          host: 'proxy.local',
          username: 'alice',
          password: '${PROXY_PASSWORD}',
        }),
      );
      expect(config.oauth).toEqual(
        expect.objectContaining({
          clientId: 'client-id',
          scopes: ['read', 'write'],
          resource: 'https://api.example.com',
          authorizationEndpoint: 'https://auth.example.com/authorize',
          tokenEndpoint: 'https://auth.example.com/token',
          clientSecret: '${OAUTH_CLIENT_SECRET}',
          accessToken: '${OAUTH_ACCESS_TOKEN}',
          refreshToken: '${OAUTH_REFRESH_TOKEN}',
        }),
      );
      expect(config.oauth?.dynamicRegistration).toEqual(
        expect.objectContaining({
          enabled: true,
          issuer: 'https://auth.example.com',
          registrationEndpoint: 'https://auth.example.com/register',
          metadata: { client_name: 'MCPHub' },
          initialAccessToken: '${OAUTH_INITIAL_ACCESS_TOKEN}',
        }),
      );
      expect(config.openapi).toEqual(
        expect.objectContaining({
          version: '3.1.0',
          schema,
          passthroughHeaders: ['x-request-id'],
          security: {
            type: 'apiKey',
            apiKey: {
              name: 'X-API-Key',
              in: 'header',
              value: '${X_API_KEY}',
            },
          },
        }),
      );
      expect(template.requiredEnvVars).toEqual(
        expect.arrayContaining([
          'PROXY_PASSWORD',
          'OAUTH_CLIENT_SECRET',
          'OAUTH_ACCESS_TOKEN',
          'OAUTH_REFRESH_TOKEN',
          'OAUTH_INITIAL_ACCESS_TOKEN',
          'X_API_KEY',
        ]),
      );
    });

    it('should strip spec download credentials into distinct placeholders (#1079)', async () => {
      mockServerDao.findAll.mockResolvedValue([
        {
          name: 'layered-openapi',
          type: 'openapi',
          openapi: {
            url: 'http://internal/v3/api-docs',
            security: {
              type: 'http',
              http: { scheme: 'bearer', credentials: 'bearer-secret' },
            },
            specSecurity: {
              type: 'http',
              http: { scheme: 'basic', credentials: 'basic-secret' },
            },
          },
        },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'G', servers: [{ name: 'layered-openapi', tools: 'all' }] },
      ]);

      const template = await exportTemplate({ name: 'Test' });
      const config = template.servers['layered-openapi'];

      expect(config.openapi?.specSecurity).toEqual({
        type: 'http',
        http: { scheme: 'basic', credentials: '${OPENAPI_SPEC_HTTP_CREDENTIALS}' },
      });
      expect(config.openapi?.security).toEqual({
        type: 'http',
        http: { scheme: 'bearer', credentials: '${OPENAPI_HTTP_CREDENTIALS}' },
      });
      // The two slots must map to distinct env vars so one exported value
      // cannot silently fill both credentials.
      expect(template.requiredEnvVars).toEqual(
        expect.arrayContaining(['OPENAPI_HTTP_CREDENTIALS', 'OPENAPI_SPEC_HTTP_CREDENTIALS']),
      );
      expect(JSON.stringify(template)).not.toContain('basic-secret');
      expect(JSON.stringify(template)).not.toContain('bearer-secret');
    });

    it('keeps per-tool fileStaging and the staging adapter, without shared trust (R46)', async () => {
      mockServerDao.findAll.mockResolvedValue([
        {
          name: 'sftp',
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'],
          staging: { shared: true, adapter: 'ssh' },
          tools: {
            upload: { enabled: true, fileStaging: { enabled: true, inputParams: ['localPath'] } },
            download: { enabled: true, fileStaging: { enabled: false, outputParams: ['dest'] } },
          },
        },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'G', servers: [{ name: 'sftp', tools: 'all' }] },
      ]);

      const template = await exportTemplate({ name: 'Test' });
      const config = template.servers['sftp'];

      // fileStaging names params; it is not trust, so it travels with the template.
      expect(config.tools?.upload.fileStaging).toEqual({
        enabled: true,
        inputParams: ['localPath'],
      });
      // A disabled tool keeps its declared params too (R33).
      expect(config.tools?.download.fileStaging).toEqual({
        enabled: false,
        outputParams: ['dest'],
      });
      // The adapter is needed to revalidate an enabled staged tool on import,
      // but `shared` is a trust grant and must never leave the deployment.
      expect(config.staging).toEqual({ adapter: 'ssh' });
    });
  });

  describe('exportGroupTemplate', () => {
    it('should export a single group by ID', async () => {
      mockGroupDao.findById.mockResolvedValue({
        id: 'g1', name: 'My Group', description: 'A group', servers: [{ name: 'server1', tools: 'all' }],
      });
      mockServerDao.findAll.mockResolvedValue([
        { name: 'server1', command: 'npx' },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'My Group', description: 'A group', servers: [{ name: 'server1', tools: 'all' }] },
      ]);

      const template = await exportGroupTemplate('g1');

      expect(template).not.toBeNull();
      expect(template!.name).toBe('My Group Template');
      expect(template!.groups).toHaveLength(1);
    });

    it('should return null for non-existent group', async () => {
      mockGroupDao.findById.mockResolvedValue(null);

      const template = await exportGroupTemplate('nonexistent');

      expect(template).toBeNull();
    });
  });

  describe('importTemplate', () => {
    it('should create servers and groups from a valid template', async () => {
      mockServerDao.findAll.mockResolvedValue([]);
      mockGroupDao.findByName.mockResolvedValue(null);
      mockAddServer.mockResolvedValue(undefined);
      mockCreateGroup.mockResolvedValue({ id: 'new-g1', name: 'Group A' });

      const template = {
        version: '1.0',
        name: 'Test Template',
        createdAt: new Date().toISOString(),
        servers: {
          server1: { command: 'npx', args: ['-y', 'mcp-server'] },
        },
        groups: [
          { name: 'Group A', servers: [{ name: 'server1', tools: 'all' }] },
        ],
        requiredEnvVars: [],
      };

      const result = await importTemplate(template, 'admin');

      expect(result.success).toBe(true);
      expect(result.serversCreated).toBe(1);
      expect(result.groupsCreated).toBe(1);
      expect(mockAddServer).toHaveBeenCalledWith('server1', expect.objectContaining({ command: 'npx' }));
      expect(mockCreateGroup).toHaveBeenCalledWith('Group A', undefined, [{ name: 'server1', tools: 'all' }], 'admin', { skillsDelivery: undefined });
    });

    it('should import prompt and resource selections for group server configs', async () => {
      mockServerDao.findAll.mockResolvedValue([]);
      mockGroupDao.findByName.mockResolvedValue(null);
      mockAddServer.mockResolvedValue(undefined);
      mockCreateGroup.mockResolvedValue({ id: 'new-g1', name: 'Group A' });

      const template = {
        version: '1.0',
        name: 'Test Template',
        createdAt: new Date().toISOString(),
        servers: {
          server1: { command: 'npx', args: ['-y', 'mcp-server'] },
        },
        groups: [
          {
            name: 'Group A',
            servers: [
              {
                name: 'server1',
                tools: ['search'],
                prompts: ['draft_prompt'],
                resources: ['resource://docs/guide'],
              },
            ],
          },
        ],
        requiredEnvVars: [],
      };

      await importTemplate(template, 'admin');

      expect(mockCreateGroup).toHaveBeenCalledWith(
        'Group A',
        undefined,
        [
          {
            name: 'server1',
            tools: ['search'],
            prompts: ['draft_prompt'],
            resources: ['resource://docs/guide'],
          },
        ],
        'admin',
        { skillsDelivery: undefined },
      );
    });

    it('should skip existing servers and groups', async () => {
      mockServerDao.findAll.mockResolvedValue([{ name: 'server1', command: 'npx' }]);
      mockGroupDao.findByName.mockResolvedValue({ id: 'existing', name: 'Group A' });

      const template = {
        version: '1.0',
        name: 'Test',
        createdAt: new Date().toISOString(),
        servers: { server1: { command: 'npx' } },
        groups: [{ name: 'Group A', servers: [{ name: 'server1', tools: 'all' }] }],
        requiredEnvVars: [],
      };

      const result = await importTemplate(template, 'admin');

      expect(result.success).toBe(false); // Nothing new created
      expect(result.serversSkipped).toBe(1);
      expect(result.groupsSkipped).toBe(1);
      expect(mockAddServer).not.toHaveBeenCalled();
      expect(mockCreateGroup).not.toHaveBeenCalled();
    });

    it('should reject invalid template format', async () => {
      const result = await importTemplate({ invalid: true }, 'admin');

      expect(result.success).toBe(false);
      expect(result.details[0].action).toBe('failed');
      expect(result.details[0].message).toContain('Invalid template format');
    });

    it('should report requiredEnvVars from template', async () => {
      mockServerDao.findAll.mockResolvedValue([]);
      mockGroupDao.findByName.mockResolvedValue(null);
      mockAddServer.mockResolvedValue(undefined);
      mockCreateGroup.mockResolvedValue({ id: 'g1', name: 'G' });

      const template = {
        version: '1.0',
        name: 'T',
        createdAt: new Date().toISOString(),
        servers: { s1: { command: 'npx', env: { API_KEY: '${API_KEY}' } } },
        groups: [{ name: 'G', servers: [{ name: 's1', tools: 'all' }] }],
        requiredEnvVars: ['API_KEY'],
      };

      const result = await importTemplate(template, 'admin');

      expect(result.requiredEnvVars).toContain('API_KEY');
    });

    describe('values the imported servers still need', () => {
      const env = { API_KEY: '${TEMPLATE_TEST_KEY}' };
      const template = {
        version: '1.0',
        name: 'T',
        createdAt: new Date().toISOString(),
        servers: {
          complete: { command: 'npx', env: { API_KEY: 'value' } },
          waiting: { command: 'npx', env },
          disabled: { command: 'npx', env, enabled: false },
        },
        groups: [],
        requiredEnvVars: ['TEMPLATE_TEST_KEY'],
      };
      const missing = async (owner: string) =>
        Object.fromEntries(
          (await importTemplate(template as any, owner)).details.map((detail) => [
            detail.name,
            detail.missingEnvVars,
          ]),
        );

      beforeEach(() => {
        mockServerDao.findAll.mockResolvedValue([]);
        mockAddServer.mockResolvedValue({ success: true });
      });
      afterEach(() => {
        delete process.env.TEMPLATE_TEST_KEY;
      });

      it('lists them per server, except for disabled servers', async () => {
        expect(await missing('admin')).toEqual({
          complete: undefined,
          waiting: ['TEMPLATE_TEST_KEY'],
          disabled: undefined,
        });
      });

      it('counts host variables only for servers owned by an administrator', async () => {
        process.env.TEMPLATE_TEST_KEY = 'host-value';
        expect((await missing('admin')).waiting).toBeUndefined();
        expect((await missing('member')).waiting).toEqual(['TEMPLATE_TEST_KEY']);
      });

      it.each(['TEMPLATE_TEST_KEY', [1], null])('rejects requiredEnvVars %j', async (value) => {
        const result = await importTemplate({ ...template, requiredEnvVars: value } as any, 'admin');
        expect(result.success).toBe(false);
        expect(mockAddServer).not.toHaveBeenCalled();
      });
    });

    it('should import expanded fields while stripping fields for other transports', async () => {
      mockServerDao.findAll.mockResolvedValue([]);
      mockGroupDao.findByName.mockResolvedValue(null);
      mockAddServer.mockResolvedValue(undefined);
      mockCreateGroup.mockResolvedValue({ id: 'g1', name: 'G' });

      const template = {
        version: '1.0',
        name: 'Expanded',
        createdAt: new Date().toISOString(),
        servers: {
          s1: {
            type: 'openapi',
            enableKeepAlive: true,
            keepAliveInterval: 30000,
            proxy: {
              enabled: true,
              type: 'http',
              host: 'proxy.local',
              port: 8080,
              password: '${PROXY_PASSWORD}',
            },
            oauth: {
              clientId: 'client-id',
              clientSecret: '${OAUTH_CLIENT_SECRET}',
              authorizationEndpoint: 'https://auth.example.com/authorize',
              tokenEndpoint: 'https://auth.example.com/token',
            },
            openapi: {
              version: '3.1.0',
              schema: { openapi: '3.1.0', info: { title: 'Inline API', version: '1.0.0' } },
            },
          },
        },
        groups: [{ name: 'G', servers: [{ name: 's1', tools: 'all' }] }],
        requiredEnvVars: ['PROXY_PASSWORD', 'OAUTH_CLIENT_SECRET'],
      };

      const result = await importTemplate(template, 'admin');

      expect(result.success).toBe(true);
      expect(mockAddServer).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({
          enableKeepAlive: undefined,
          keepAliveInterval: undefined,
          proxy: expect.objectContaining({
            host: 'proxy.local',
            password: '${PROXY_PASSWORD}',
          }),
          oauth: undefined,
          openapi: expect.objectContaining({
            schema: expect.objectContaining({ openapi: '3.1.0' }),
          }),
        }),
      );
    });

    it('imports per-tool fileStaging and the staging adapter (R46)', async () => {
      mockServerDao.findAll.mockResolvedValue([]);
      mockGroupDao.findByName.mockResolvedValue(null);
      mockAddServer.mockResolvedValue(undefined);

      const result = await importTemplate(
        {
          version: '1.0',
          name: 'Staging',
          createdAt: new Date().toISOString(),
          servers: {
            sftp: {
              type: 'stdio',
              command: 'npx',
              args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'],
              staging: { adapter: 'ssh' },
              tools: {
                upload: {
                  enabled: true,
                  fileStaging: { enabled: true, inputParams: ['localPath'] },
                },
              },
            },
          },
          groups: [],
          requiredEnvVars: [],
        },
        'admin',
      );

      expect(result.success).toBe(true);
      expect(result.details).toContainEqual({
        type: 'server',
        name: 'sftp',
        action: 'created',
      });
      const imported = mockAddServer.mock.calls[0][1];
      expect(imported.tools.upload.fileStaging).toEqual({
        enabled: true,
        inputParams: ['localPath'],
      });
      expect(imported.staging).toEqual({ adapter: 'ssh' });
    });

    it('keeps per-user credential slots on template export and import', async () => {
      const servers = [
        {
          name: 'args-slot',
          type: 'stdio',
          command: 'npx',
          args: ['-y', 'example-mcp', '--token', '{{args.token}}'],
          credentialTemplate: [{ target: 'args', name: 'token', label: 'Example token' }],
        },
        {
          name: 'url-slot',
          type: 'streamable-http',
          url: 'https://{{url.region}}.example.com/mcp',
          credentialTemplate: [
            { target: 'url', name: 'region', allowed: ['eu', 'us'] },
            { target: 'headers', name: 'Authorization', prefix: 'Bearer ' },
          ],
        },
        { name: 'no-slots', command: 'npx', credentialTemplate: [] },
      ];
      mockServerDao.findAll.mockResolvedValue(servers);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'Group', servers: servers.map(({ name }) => ({ name, tools: 'all' })) },
      ]);

      const template = await exportTemplate({ name: 'Test' });

      expect(template.servers['args-slot'].credentialTemplate).toEqual(
        servers[0].credentialTemplate,
      );
      expect(template.servers['url-slot'].credentialTemplate).toEqual(
        servers[1].credentialTemplate,
      );
      expect(template.servers['no-slots']).not.toHaveProperty('credentialTemplate');

      mockServerDao.findAll.mockResolvedValue([]);
      mockGroupDao.findByName.mockResolvedValue(null);
      mockAddServer.mockResolvedValue({ success: true });
      mockCreateGroup.mockResolvedValue({ id: 'new', name: 'Group' });

      const result = await importTemplate(template, 'admin');

      expect(result.serversCreated).toBe(3);
      expect(mockAddServer).toHaveBeenCalledWith(
        'args-slot',
        expect.objectContaining({ credentialTemplate: servers[0].credentialTemplate }),
      );
      expect(mockAddServer).toHaveBeenCalledWith(
        'url-slot',
        expect.objectContaining({ credentialTemplate: servers[1].credentialTemplate }),
      );
    });

    it('keeps session, on-demand and OAuth revocation settings in exported templates', async () => {
      mockServerDao.findAll.mockResolvedValue([
        {
          name: 'stdio-server',
          command: 'npx',
          perSessionClient: true,
          startOnDemand: true,
          idleTimeoutMs: 60000,
        },
        {
          name: 'openapi-server',
          type: 'openapi',
          openapi: { url: 'https://api.example.com/openapi.json', cookieSession: true },
        },
        {
          name: 'oauth-server',
          url: 'https://mcp.example.com/mcp',
          oauth: {
            clientId: 'client',
            redirectUri: 'https://hub.example.com/oauth/callback',
            revocationEndpoint: 'https://auth.example.com/revoke',
          },
        },
        { name: 'plain', command: 'node' },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'Group', servers: ['stdio-server', 'openapi-server', 'oauth-server', 'plain'] },
      ]);

      const { servers } = await exportTemplate({ name: 'Test' });

      expect(servers['stdio-server']).toMatchObject({
        perSessionClient: true,
        startOnDemand: true,
        idleTimeoutMs: 60000,
      });
      expect(servers['openapi-server'].openapi).toMatchObject({ cookieSession: true });
      // The redirect URI is the address of the exporting hub, so it stays behind.
      expect(servers['oauth-server'].oauth).toEqual({
        clientId: 'client',
        revocationEndpoint: 'https://auth.example.com/revoke',
      });
      expect(servers['plain']).toEqual({ command: 'node' });
    });

    it('preserves per-tool tags on template export and import', async () => {
      mockServerDao.findAll.mockResolvedValue([
        {
          name: 'erp',
          type: 'stdio',
          command: 'node',
          args: ['erp.js'],
          tags: ['enterprise'],
          tools: {
            read_order: {
              enabled: true,
              tags: ['sales', 'readonly'],
            },
          },
        },
      ]);
      mockGroupDao.findAll.mockResolvedValue([
        { id: 'g1', name: 'G', servers: [{ name: 'erp', tools: 'all' }] },
      ]);

      const exported = await exportTemplate({ name: 'ERP' });
      expect(exported.servers.erp.tags).toEqual(['enterprise']);
      expect(exported.servers.erp.tools?.read_order.tags).toEqual(['sales', 'readonly']);

      mockServerDao.findAll.mockResolvedValue([]);
      mockGroupDao.findByName.mockResolvedValue(null);
      mockAddServer.mockResolvedValue(undefined);

      const imported = await importTemplate(exported, 'admin');
      expect(imported.success).toBe(true);
      expect(mockAddServer).toHaveBeenCalledWith(
        'erp',
        expect.objectContaining({
          tags: ['enterprise'],
          tools: {
            read_order: {
              enabled: true,
              tags: ['sales', 'readonly'],
            },
          },
        }),
      );
    });
  });
});
