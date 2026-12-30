import {
  projectGroup,
  projectKey,
  projectServerDetail,
  projectSystemConfig,
  projectTool,
  redactUrl,
} from '../../../src/services/adminMcp/projections.js';

const SECRETS = ['secret123', 'upstream-secret', 'pa55', 'env-secret', 'argv-secret', 'sk-live'];

const expectNoSecrets = (value: unknown) => {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) expect(text).not.toContain(secret);
};

describe('redactUrl', () => {
  it('removes user info and query values but keeps parameter names', () => {
    expect(redactUrl('https://user:pa55@api.example.com/mcp?api_key=secret123&mode=x#frag')).toBe(
      'https://api.example.com/mcp?api_key=…&mode=…',
    );
    expect(redactUrl('https://api.example.com/mcp')).toBe('https://api.example.com/mcp');
  });

  it('never echoes an unparseable value', () => {
    expect(redactUrl('not a url secret123')).toBe('[unparseable URL]');
    expect(redactUrl(undefined)).toBeUndefined();
  });
});

describe('projectServerDetail', () => {
  it('reports header and env names only, including hidden values', () => {
    const projected = projectServerDetail({
      name: 'remote',
      status: 'connected',
      tools: [{ name: 't' }],
      config: {
        type: 'streamable-http',
        url: 'https://u:pa55@remote.example/mcp?token=secret123',
        headers: { 'X-Visible': 'upstream-secret' },
        hiddenValues: { headers: ['Authorization'], env: ['API_KEY'] },
        env: { REGION: 'env-secret' },
      },
    });
    expect(projected).toMatchObject({
      name: 'remote',
      type: 'streamable-http',
      url: 'https://remote.example/mcp?token=…',
      headerNames: ['Authorization', 'X-Visible'],
      envNames: ['API_KEY', 'REGION'],
      toolCount: 1,
    });
    expectNoSecrets(projected);
  });

  it('reports a stdio command and its argument count, never the arguments', () => {
    const projected = projectServerDetail({
      name: 'local',
      config: { command: 'npx', args: ['-y', 'pkg', '--token', 'argv-secret'] },
    });
    expect(projected).toMatchObject({ type: 'stdio', command: 'npx', argumentCount: 4 });
    expectNoSecrets(projected);
  });
});

describe('projectTool', () => {
  const tool = {
    name: 'search',
    enabled: true,
    description: 'Effective description',
    defaultDescription: 'Upstream description',
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string', description: 'upstream text' }, n: { type: 'number' } },
      required: ['q'],
    },
  };

  it('returns parameter names, types and required flags without descriptions', () => {
    expect(projectTool(tool, { includeUpstreamDescription: false })).toEqual({
      name: 'search',
      enabled: true,
      description: 'Effective description',
      parameters: { q: { type: 'string', required: true }, n: { type: 'number', required: false } },
    });
  });

  it('adds the upstream description only on request', () => {
    expect(projectTool(tool, { includeUpstreamDescription: true }).upstreamDescription).toBe(
      'Upstream description',
    );
  });
});

describe('projectGroup', () => {
  it('summarises servers in the list view and details them on request', () => {
    const group = {
      id: 'g1',
      name: 'ops',
      servers: ['a', { name: 'b', tools: ['x'] }],
      instructions: 'Use b first',
    };
    expect(projectGroup(group)).toEqual({
      id: 'g1',
      name: 'ops',
      visibility: 'private',
      serverCount: 2,
      servers: ['a', 'b'],
    });
    expect(projectGroup(group, true)).toMatchObject({
      instructions: 'Use b first',
      servers: [
        { name: 'a', tools: 'all' },
        { name: 'b', tools: ['x'] },
      ],
    });
  });
});

describe('projectKey', () => {
  it('never returns the token, its hash or its masked form', () => {
    const projected = projectKey({
      id: 'k1',
      name: 'ci',
      token: 'sk-live-0123',
      tokenHash: 'hash',
      maskedToken: 'sk-live-…',
      accessType: 'all',
      enabled: true,
    });
    expect(projected).toEqual({
      id: 'k1',
      name: 'ci',
      kind: 'system',
      enabled: true,
      accessType: 'all',
    });
    expectNoSecrets(projected);
  });
});

describe('projectSystemConfig', () => {
  it('reports credentials and connection strings as set or unset', () => {
    const projected = projectSystemConfig({
      smartRouting: {
        enabled: true,
        dbUrl: 'postgres://u:pa55@db/x',
        llmProviderApiKey: 'sk-live-1',
        llmProviderBaseUrl: 'https://u:pa55@llm.example',
      },
      install: { baseUrl: 'https://u:pa55@hub.example/' },
      adminMcp: { enabled: true },
    });
    expect(projected.smartRouting).toMatchObject({
      enabled: true,
      databaseUrlSet: true,
      providerApiKeySet: true,
    });
    expect(projected.installBaseUrl).toBe('https://hub.example/');
    expect(projected.adminMcp).toEqual({ enabled: true, readOnly: true });
    expectNoSecrets(projected);
  });

  it('includes routing.globalRouteInstructions when set and omits it when blank', () => {
    const withInstructions = projectSystemConfig({
      routing: { globalRouteInstructions: 'Try MarkItDown first for PDFs.' },
    });
    expect(withInstructions.routing).toMatchObject({
      globalRouteInstructions: 'Try MarkItDown first for PDFs.',
    });

    const withoutInstructions = projectSystemConfig({
      routing: { globalRouteInstructions: '   ' },
    });
    expect(withoutInstructions.routing).not.toHaveProperty('globalRouteInstructions');
  });
});
