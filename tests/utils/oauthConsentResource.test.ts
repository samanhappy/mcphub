import { parseResourceTarget } from '../../src/utils/oauthConsentResource.js';

const originalInstallBaseUrl = process.env.INSTALL_BASE_URL;
const originalBasePath = process.env.BASE_PATH;
const restoreEnv = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeEach(() => {
  delete process.env.INSTALL_BASE_URL;
  delete process.env.BASE_PATH;
});
afterEach(() => {
  restoreEnv('INSTALL_BASE_URL', originalInstallBaseUrl);
  restoreEnv('BASE_PATH', originalBasePath);
});

describe('parseResourceTarget', () => {
  it('maps a bare install URL (aggregate /mcp connector) to "all"', () => {
    expect(parseResourceTarget('https://mcphub.example.com/')).toEqual({
      raw: 'https://mcphub.example.com/',
      path: '',
      kind: 'all',
    });
    expect(parseResourceTarget('https://mcphub.example.com')).toEqual({
      raw: 'https://mcphub.example.com',
      path: '',
      kind: 'all',
    });
  });

  it('maps /mcp to "all"', () => {
    expect(parseResourceTarget('https://mcphub.example.com/mcp')).toMatchObject({
      kind: 'all',
      path: '/mcp',
    });
  });

  it('maps /mcp/$smart to "smart"', () => {
    expect(parseResourceTarget('https://mcphub.example.com/mcp/$smart')).toMatchObject({
      kind: 'smart',
      path: '/mcp/$smart',
    });
  });

  it('records the group of an explicit $smart/{group} resource', () => {
    expect(parseResourceTarget('https://mcphub.example.com/mcp/$smart/team')).toMatchObject({
      kind: 'smart',
      path: '/mcp/$smart/team',
      smartGroup: 'team',
    });
    expect(parseResourceTarget('https://mcphub.example.com/mcp/$smart/team')?.smartGroup).toBe(
      'team',
    );
    expect(parseResourceTarget('https://mcphub.example.com/sse/$smart/team')).toMatchObject({
      kind: 'smart',
      path: '/sse/$smart/team',
      smartGroup: 'team',
    });
    expect(parseResourceTarget('https://mcphub.example.com/alice/sse/$smart/team')).toMatchObject({
      kind: 'smart',
      path: '/alice/sse/$smart/team',
      smartGroup: 'team',
      user: 'alice',
    });
    expect(parseResourceTarget('https://mcphub.example.com/alice/mcp/$smart/team')).toMatchObject({
      kind: 'smart',
      path: '/alice/mcp/$smart/team',
      smartGroup: 'team',
      user: 'alice',
    });
  });

  it('maps /mcp-admin to "admin", not to a target named "-admin"', () => {
    expect(parseResourceTarget('https://mcphub.example.com/mcp-admin')).toEqual({
      raw: 'https://mcphub.example.com/mcp-admin',
      path: '/mcp-admin',
      kind: 'admin',
    });
  });

  it('maps /mcp/{name} to a named target', () => {
    expect(parseResourceTarget('https://mcphub.example.com/mcp/toggl')).toMatchObject({
      kind: 'target',
      name: 'toggl',
      path: '/mcp/toggl',
    });
  });

  it('decodes URL-encoded target names', () => {
    expect(parseResourceTarget('https://mcphub.example.com/mcp/my%20group')).toMatchObject({
      kind: 'target',
      name: 'my group',
    });
  });

  it('accepts relative resource paths', () => {
    expect(parseResourceTarget('/mcp/toggl')).toMatchObject({
      kind: 'target',
      name: 'toggl',
    });
  });

  it('maps /sse/{name}, user-scoped targets, and BASE_PATH-prefixed targets', () => {
    const oldBase = process.env.BASE_PATH;
    process.env.BASE_PATH = '/hub';
    try {
      expect(parseResourceTarget('https://mcphub.example.com/hub')).toMatchObject({
        kind: 'all',
        path: '/hub',
      });
      expect(parseResourceTarget('https://mcphub.example.com/hub/')).toMatchObject({
        kind: 'all',
        path: '/hub',
      });
      expect(parseResourceTarget('https://mcphub.example.com/hub/mcp')).toMatchObject({
        kind: 'all',
        path: '/hub/mcp',
      });
      expect(parseResourceTarget('https://mcphub.example.com/hub/mcp/')).toMatchObject({
        kind: 'all',
        path: '/hub/mcp',
      });
      expect(parseResourceTarget('https://mcphub.example.com/hub/mcp/ms365')).toMatchObject({
        kind: 'target',
        name: 'ms365',
      });
      expect(parseResourceTarget('https://mcphub.example.com/hub/sse/ms365')).toMatchObject({
        kind: 'target',
        name: 'ms365',
      });
      expect(parseResourceTarget('https://mcphub.example.com/hub/alice/mcp/ms365')).toMatchObject({
        kind: 'target',
        name: 'ms365',
        user: 'alice',
      });
      expect(parseResourceTarget('https://mcphub.example.com/hub/alice/sse/ms365')).toMatchObject({
        kind: 'target',
        name: 'ms365',
        user: 'alice',
      });
    } finally {
      if (oldBase === undefined) delete process.env.BASE_PATH;
      else process.env.BASE_PATH = oldBase;
    }
  });

  it('matches fixed route segments case-insensitively, like Express, and keeps name case', () => {
    process.env.BASE_PATH = '/hub';
    expect(parseResourceTarget('https://example.com/MCP-Admin')).toMatchObject({
      kind: 'admin',
      path: '/MCP-Admin',
    });
    expect(parseResourceTarget('https://example.com/HUB/mcp-ADMIN/').kind).toBe('admin');
    expect(parseResourceTarget('https://example.com/Hub/MCP').kind).toBe('all');
    expect(parseResourceTarget('https://example.com/hub/MCP/$smart').kind).toBe('smart');
    expect(parseResourceTarget('https://example.com/hub/SSE/GitHub')).toMatchObject({
      kind: 'target',
      name: 'GitHub',
    });
    expect(parseResourceTarget('https://example.com/hub/Alice/MCP/GitHub')).toMatchObject({
      kind: 'target',
      name: 'GitHub',
      user: 'Alice',
    });
  });

  it.each([
    ['INSTALL_BASE_URL', 'https://example.com/proxy/', undefined],
    [
      'the stored install URL',
      'https://env.example/other',
      { install: { baseUrl: 'https://example.com/proxy' } },
    ],
  ])('strips the path prefix of %s', (_label, envUrl, systemConfig) => {
    process.env.INSTALL_BASE_URL = envUrl;
    process.env.BASE_PATH = '/internal';
    const parse = (path: string) => parseResourceTarget(`https://example.com${path}`, systemConfig);
    expect(parse('/proxy')).toMatchObject({ kind: 'all', path: '/proxy' });
    expect(parse('/proxy/mcp')).toMatchObject({ kind: 'all', path: '/proxy/mcp' });
    expect(parse('/proxy/mcp-admin').kind).toBe('admin');
    const target = parse('/proxy/mcp/github');
    expect(target).toMatchObject({ kind: 'target', name: 'github' });
    expect(target.user).toBeUndefined();
    expect(parse('/proxy/alice/mcp/github')).toMatchObject({ name: 'github', user: 'alice' });
    // BASE_PATH still applies when the public prefix does not match.
    expect(parse('/internal/mcp').kind).toBe('all');
    expect(parse('/proxyish/mcp').kind).toBe('unknown');
  });

  it('falls back to BASE_PATH when the configured public URL is invalid', () => {
    process.env.INSTALL_BASE_URL = 'not a url';
    process.env.BASE_PATH = '/hub';
    expect(parseResourceTarget('https://example.com/hub/mcp').kind).toBe('all');
  });

  it('keeps the admin warning under an unrecognized prefix, but not for a server of that name', () => {
    expect(parseResourceTarget('https://example.com/unexpected/mcp-admin').kind).toBe('admin');
    expect(parseResourceTarget('https://example.com/mcp/mcp-admin')).toMatchObject({
      kind: 'target',
      name: 'mcp-admin',
    });
  });

  it('surfaces unrecognized URIs as unknown rather than throwing', () => {
    expect(parseResourceTarget('not a url')).toMatchObject({ kind: 'unknown' });
    expect(parseResourceTarget('https://example.com/something/else')).toMatchObject({
      kind: 'unknown',
    });
  });
});

it.each(['my_smart', 'mcp'])(
  'recognizes %s and legacy smart resources with a base path, user and group',
  (alias) => {
    const oldPath = process.env.SMART_ROUTING_PATH;
    const oldBase = process.env.BASE_PATH;
    process.env.SMART_ROUTING_PATH = alias;
    process.env.BASE_PATH = '/hub';
    try {
      for (const path of [
        `/hub/mcp/${alias}`,
        `/hub/mcp/${alias}/team`,
        `/hub/sse/${alias}/team`,
        `/hub/alice/mcp/${alias}/team`,
        `/hub/alice/sse/${alias}/team`,
        '/hub/mcp/%24smart/team',
      ]) {
        expect(parseResourceTarget(`https://example.com${path}`)).toMatchObject({
          kind: 'smart',
          path,
        });
      }
      expect(parseResourceTarget(`https://example.com/hub/alice/mcp/${alias}/team`)).toMatchObject({
        user: 'alice',
        smartGroup: 'team',
      });
      expect(parseResourceTarget(`/hub/mcp/${alias}-other`).kind).not.toBe('smart');
    } finally {
      if (oldPath === undefined) delete process.env.SMART_ROUTING_PATH;
      else process.env.SMART_ROUTING_PATH = oldPath;
      if (oldBase === undefined) delete process.env.BASE_PATH;
      else process.env.BASE_PATH = oldBase;
    }
  },
);
