import { normalizeImportedServers } from '../../frontend/src/utils/jsonImport';

describe('normalizeImportedServers', () => {
  it('preserves stdio timeout options during JSON import', () => {
    const { servers, issues } = normalizeImportedServers({
      mcpServers: {
        'my-server': {
          command: 'npx',
          args: ['-y', 'some-mcp-server'],
          options: {
            timeout: 120000,
            resetTimeoutOnProgress: true,
            maxTotalTimeout: 240000,
          },
        },
      },
    });

    expect(issues).toEqual([]);
    expect(servers).toEqual([
      {
        name: 'my-server',
        config: {
          type: 'stdio',
          command: 'npx',
          args: ['-y', 'some-mcp-server'],
          options: {
            timeout: 120000,
            resetTimeoutOnProgress: true,
            maxTotalTimeout: 240000,
          },
        },
      },
    ]);
  });
});

describe('protocol negotiation JSON import', () => {
  it.each(['auto', 'legacy'] as const)('retains %s on Streamable HTTP imports', (mode) => {
    const result = normalizeImportedServers({
      mcpServers: {
        remote: {
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          protocolNegotiation: mode,
        },
      },
    });
    expect(result.issues).toEqual([]);
    expect(result.servers[0].config.protocolNegotiation).toBe(mode);
  });
  it('accepts automatic negotiation for command-based servers', () => {
    const result = normalizeImportedServers({
      mcpServers: { local: { command: 'node', protocolNegotiation: 'auto' } },
    });
    expect(result.servers[0].config.protocolNegotiation).toBe('auto');
  });
  it('reports auto on a legacy-only transport', () => {
    const result = normalizeImportedServers({
      mcpServers: {
        local: {
          type: 'sse',
          url: 'https://example.com/sse',
          protocolNegotiation: 'auto',
        },
      },
    });
    expect(result.servers).toEqual([]);
    expect(result.issues[0].message).toContain('streamable-http');
  });
});

describe('Skills proxying JSON import', () => {
  it.each([
    { type: 'streamable-http' as const, url: 'https://example.com/mcp' },
    { type: 'stdio' as const, command: 'node' },
    { command: 'node' },
  ])('retains proxySkills on %j', (config) => {
    const result = normalizeImportedServers({
      mcpServers: { server: { ...config, proxySkills: false } },
    });
    expect(result.issues).toEqual([]);
    expect(result.servers[0].config.proxySkills).toBe(false);
  });
  it('reports proxySkills on other transports', () => {
    const result = normalizeImportedServers({
      mcpServers: {
        remote: { type: 'sse', url: 'https://example.com/sse', proxySkills: false },
      },
    });
    expect(result.servers).toEqual([]);
    expect(result.issues[0].message).toContain('proxySkills');
  });
});

describe('normalizeImportedServers metadata links (#1495)', () => {
  it('imports trimmed repository and documentation links', () => {
    const { servers, issues } = normalizeImportedServers({
      mcpServers: {
        mongo: {
          command: 'npx',
          repositoryUrl: '  https://github.com/owner/repo ',
          documentationUrl: 'https://docs.example.com',
        },
      },
    });

    expect(issues).toEqual([]);
    expect(servers[0].config.repositoryUrl).toBe('https://github.com/owner/repo');
    expect(servers[0].config.documentationUrl).toBe('https://docs.example.com');
  });

  it('reports non-string links and drops them from the import', () => {
    const { servers, issues } = normalizeImportedServers({
      mcpServers: { mongo: { command: 'npx', repositoryUrl: 42 as unknown as string } },
    });

    expect(issues).toEqual([
      { name: 'mongo', message: '"repositoryUrl" must be a string URL.' },
    ]);
    expect(servers[0].config.repositoryUrl).toBeUndefined();
  });

  it('omits blank links instead of storing empty strings', () => {
    const { servers } = normalizeImportedServers({
      mcpServers: { mongo: { command: 'npx', documentationUrl: '   ' } },
    });

    expect(servers[0].config).not.toHaveProperty('documentationUrl');
  });
});

describe('normalizeImportedServers tags (#1506)', () => {
  it('imports and normalizes server tags', () => {
    const { servers, issues } = normalizeImportedServers({
      mcpServers: {
        mongo: { command: 'npx', tags: [' db ', 'DB', 'test'] },
      },
    });

    expect(issues).toEqual([]);
    expect(servers[0].config.tags).toEqual(['db', 'test']);
  });

  it('reports tags longer than 64 characters instead of truncating them', () => {
    const longTag = 'x'.repeat(65);
    const { servers, issues } = normalizeImportedServers({
      mcpServers: {
        mongo: { command: 'npx', tags: ['db', longTag] },
      },
    });

    expect(servers).toEqual([]);
    expect(issues).toEqual([
      { name: 'mongo', message: `tag "${longTag}" is longer than 64 characters.` },
    ]);
  });

  it('reports tags that are not an array of strings', () => {
    const { servers, issues } = normalizeImportedServers({
      mcpServers: {
        mongo: { command: 'npx', tags: 'db' as unknown as string[] },
      },
    });

    expect(servers).toEqual([]);
    expect(issues).toEqual([{ name: 'mongo', message: '"tags" must be an array of strings.' }]);
  });
});

describe('normalizeImportedServers accepted fields', () => {
  it('keeps transport-independent fields on a remote server instead of dropping them', () => {
    const { servers, issues } = normalizeImportedServers({
      mcpServers: {
        remote: {
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          enabled: false,
          visibility: 'public',
          enableKeepAlive: true,
          keepAliveInterval: 30000,
          perSessionClient: true,
          passthroughHeaders: ['X-Tenant'],
          options: { timeout: 120000 },
          tools: { search: { enabled: false } },
          prompts: { summarize: { enabled: false, description: 'Short summary' } },
        },
      },
    });

    expect(issues).toEqual([]);
    expect(servers).toEqual([
      {
        name: 'remote',
        config: {
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          enabled: false,
          visibility: 'public',
          enableKeepAlive: true,
          keepAliveInterval: 30000,
          perSessionClient: true,
          passthroughHeaders: ['X-Tenant'],
          options: { timeout: 120000 },
          tools: { search: { enabled: false } },
          prompts: { summarize: { enabled: false, description: 'Short summary' } },
        },
      },
    ]);
  });

  it('keeps the description, resource settings and on-demand options of a stdio server', () => {
    const fields = {
      description: 'Local notes',
      startOnDemand: true,
      idleTimeoutMs: 60000,
      resources: { 'file:///notes.md': { enabled: false } },
    };
    const { servers, issues } = normalizeImportedServers({
      mcpServers: { local: { command: 'npx', ...fields } },
    });

    expect(issues).toEqual([]);
    expect(servers).toEqual([
      { name: 'local', config: { type: 'stdio', command: 'npx', args: [], ...fields } },
    ]);
  });

  it('keeps the proxy configuration on a stdio server', () => {
    const proxy = { enabled: true, type: 'socks5' as const, host: '127.0.0.1', port: 1080 };
    const { servers, issues } = normalizeImportedServers({
      mcpServers: { local: { command: 'npx', enabled: false, proxy } },
    });

    expect(issues).toEqual([]);
    expect(servers[0].config).toEqual({
      type: 'stdio',
      command: 'npx',
      args: [],
      enabled: false,
      proxy,
    });
  });

  it.each([
    ['openapi', { type: 'openapi' as const, openapi: { url: 'https://example.com/openapi.json' } }],
    [
      'graphql',
      {
        type: 'graphql' as const,
        url: 'https://example.com/graphql',
        graphql: { schema: 'type Query { a: String }' },
      },
    ],
  ])('keeps static headers on %s servers', (_type, config) => {
    const { servers, issues } = normalizeImportedServers({
      mcpServers: { api: { ...config, headers: { 'X-Api-Key': 'value' } } },
    });

    expect(issues).toEqual([]);
    expect(servers[0].config.headers).toEqual({ 'X-Api-Key': 'value' });
  });

  it('normalizes valid tool tags and rejects invalid tool tags on JSON import', () => {
    const valid = normalizeImportedServers({
      mcpServers: {
        erp: {
          type: 'stdio',
          command: 'node',
          args: ['erp.js'],
          tools: {
            query: { enabled: true, tags: ['  ReadOnly ', 'readonly', 'finance'] },
            empty: { enabled: true, tags: ['   '] },
          },
        } as any,
      },
    });
    expect(valid.issues).toEqual([]);
    expect(valid.servers[0].config.tools).toEqual({
      query: { enabled: true, tags: ['ReadOnly', 'finance'] },
      empty: { enabled: true },
    });

    const invalid = normalizeImportedServers({
      mcpServers: {
        erp: {
          type: 'stdio',
          command: 'node',
          args: ['erp.js'],
          tools: {
            query: { enabled: true, tags: 'readonly' as any },
          },
        },
      },
    });
    expect(invalid.servers).toEqual([]);
    expect(invalid.issues[0].message).toContain('tools.query.tags');
  });
});

describe('normalizeImportedServers route servers (#1961)', () => {
  const route = { primary: 'search-eu', members: { eu: 'search-eu', us: 'search-us' } };

  it.each([{ type: 'route' as const, route }, { route }])('imports a route server: %j', (config) => {
    const { servers, issues } = normalizeImportedServers({
      mcpServers: { search: { ...config, tags: ['search'] } },
    });

    expect(issues).toEqual([]);
    expect(servers).toEqual([
      { name: 'search', config: { type: 'route', route, tags: ['search'] } },
    ]);
  });

  it.each([
    undefined,
    { members: { eu: 'search-eu' } },
    { primary: 'search-eu' },
    { primary: 'search-eu', members: {} },
    { primary: 'search-eu', members: { eu: 1 } },
  ])('names the server whose route is incomplete: %j', (incomplete) => {
    const { servers, issues } = normalizeImportedServers({
      mcpServers: { search: { type: 'route', route: incomplete as never } },
    });

    expect(servers).toEqual([]);
    expect(issues).toEqual([{ name: 'search', message: expect.stringContaining('"primary"') }]);
  });
});
