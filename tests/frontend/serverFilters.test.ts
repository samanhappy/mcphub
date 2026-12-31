import {
  filterServers,
  getServerFilterCounts,
  getToolSearchMatches,
  matchesVisibleServerFields,
  selectServerPage,
} from '../../frontend/src/utils/serverFilters';
import type { Server, Tool } from '../../frontend/src/types';
import {
  buildTagFilterOptions,
  getServerTagOptions,
  isTagCommitKey,
  serverHasTag,
  shouldClearTagFilter,
} from '../../frontend/src/utils/serverTags';

const makeTool = (name: string): Tool => ({
  name,
  description: '',
  inputSchema: { type: 'object' },
});

describe('serverFilters', () => {
  const servers: Server[] = [
    {
      name: 'online-server',
      status: 'connected',
      enabled: true,
      tools: [makeTool('search')],
    },
    {
      name: 'issue-server',
      status: 'disconnected',
      enabled: true,
      tools: [makeTool('fetch')],
    },
    {
      name: 'disabled-online-server',
      status: 'connected',
      enabled: false,
      tools: [makeTool('analyze')],
    },
    {
      name: 'disabled-offline-server',
      status: 'disconnected',
      enabled: false,
      tools: [makeTool('archive')],
    },
  ];

  it('tracks disabled servers separately from issue servers', () => {
    expect(getServerFilterCounts(servers)).toEqual({
      all: 4,
      online: 2,
      requestScoped: 0,
      issues: 1,
      disabled: 2,
    });
  });

  it('returns only disabled servers when the disabled filter is selected', () => {
    expect(filterServers(servers, 'disabled').map((server) => server.name)).toEqual([
      'disabled-online-server',
      'disabled-offline-server',
    ]);
  });

  it('still excludes disabled servers from the issues filter', () => {
    expect(filterServers(servers, 'issues').map((server) => server.name)).toEqual(['issue-server']);
  });

  it('keeps enabled request-scoped servers out of inactive counts and filters', () => {
    const requestScoped = {
      ...servers[1],
      name: 'request-scoped-server',
      requestScoped: true,
    };
    const entries = [...servers, requestScoped];
    expect(getServerFilterCounts(entries)).toMatchObject({ issues: 1, requestScoped: 1 });
    expect(filterServers(entries, 'issues').map((server) => server.name)).toEqual(['issue-server']);
    expect(filterServers(entries, 'requestScoped')).toEqual([requestScoped]);
  });

  it('applies search terms after the disabled filter', () => {
    expect(filterServers(servers, 'disabled', 'archive').map((server) => server.name)).toEqual([
      'disabled-offline-server',
    ]);
  });
});

describe('server search ranking (#2123)', () => {
  const withTools = (name: string, tools: string[], description?: string): Server => ({
    name,
    status: 'connected',
    enabled: true,
    config: description ? { description } : {},
    tools: tools.map(makeTool),
  });

  const server = (name: string, description?: string): Server => ({
    name,
    status: 'connected',
    enabled: true,
    config: description ? { description } : {},
  });

  it('ranks servers whose visible fields match above tool-name-only matches', () => {
    // Searching `data` used to interleave `edt_*` servers (matched through their
    // tool names) with the server actually named after the query.
    const servers = [
      withTools('edt_bp_test_lobova_a', ['get_data']),
      server('data_rt_test_lobova'),
      withTools('edt_rt_test_malikov_a', ['export_data']),
      withTools('edt_zup_test_lobova_a', ['put_data']),
    ];

    expect(filterServers(servers, 'all', 'data').map((entry) => entry.name)).toEqual([
      'data_rt_test_lobova',
      'edt_bp_test_lobova_a',
      'edt_rt_test_malikov_a',
      'edt_zup_test_lobova_a',
    ]);
  });

  it('ranks description and tag matches above tool-name-only matches', () => {
    const servers = [
      withTools('edt_bp', ['get_data']),
      withTools('metrics', ['list_runs'], 'Reads data from the warehouse'),
      withTools('tagged', ['list_runs']),
    ];
    servers[2].config = { tags: ['data'] };

    expect(filterServers(servers, 'all', 'data').map((entry) => entry.name)).toEqual([
      'metrics',
      'tagged',
      'edt_bp',
    ]);
  });

  it('keeps tool-name matching available, as the search box advertises it', () => {
    const servers = [withTools('edt_bp', ['get_data']), withTools('other', ['list_runs'])];
    expect(filterServers(servers, 'all', 'data').map((entry) => entry.name)).toEqual(['edt_bp']);
  });

  it('keeps the incoming order inside a tier and when no query is set', () => {
    const toolOnly = [withTools('b_tools', ['x_data']), withTools('a_tools', ['y_data'])];
    expect(filterServers(toolOnly, 'all', 'data').map((entry) => entry.name)).toEqual([
      'b_tools',
      'a_tools',
    ]);
    expect(filterServers(toolOnly, 'all').map((entry) => entry.name)).toEqual(['b_tools', 'a_tools']);
  });

  it('reports which tools matched and whether the visible fields matched', () => {
    const edt = withTools('edt_bp', ['get_data', 'put_data', 'list_runs']);

    expect(getToolSearchMatches(edt, 'DATA')).toEqual(['get_data', 'put_data']);
    expect(getToolSearchMatches(edt, '')).toEqual([]);
    expect(getToolSearchMatches(server('no-tools'), 'data')).toEqual([]);

    expect(matchesVisibleServerFields(edt, 'edt')).toBe(true);
    expect(matchesVisibleServerFields(edt, 'data')).toBe(false);
    expect(matchesVisibleServerFields(server('plain', 'has data'), 'data')).toBe(true);
    expect(matchesVisibleServerFields(edt, '   ')).toBe(false);
  });

  it('compares tool names defensively so a malformed entry cannot break the search', () => {
    const malformed = {
      ...server('malformed'),
      tools: [{ name: 42 }, makeTool('get_data')],
    } as unknown as Server;

    expect(getToolSearchMatches(malformed, 'data')).toEqual(['get_data']);
    expect(filterServers([malformed], 'all', 'data').map((entry) => entry.name)).toEqual([
      'malformed',
    ]);
  });
});

describe('selectServerPage', () => {
  // Build a list where disabled servers do NOT land on page 1 (limit 5).
  const online = (name: string): Server => ({ name, status: 'connected', enabled: true, tools: [] });
  const disabled = (name: string): Server => ({ name, status: 'disconnected', enabled: false, tools: [] });

  const allServers: Server[] = [
    online('online-1'),
    online('online-2'),
    online('online-3'),
    online('online-4'),
    online('online-5'), // page 1 (limit 5) is entirely online
    disabled('disabled-6'), // lives on page 2 — never visible to a page-1-only filter
    disabled('disabled-7'),
  ];

  it('filters against the full list, not just the current page', () => {
    // Regression for #939: the Disabled filter used to narrow only the current
    // pagination page, so disabled servers on other pages were hidden even
    // though the badge counted them.
    const { servers, pagination } = selectServerPage(allServers, 'disabled', '', 1, 5);
    expect(servers.map((server) => server.name)).toEqual(['disabled-6', 'disabled-7']);
    expect(pagination.total).toBe(2);
    expect(pagination.totalPages).toBe(1);
    expect(pagination.page).toBe(1);
  });

  it('paginates the filtered result client-side', () => {
    const page1 = selectServerPage(allServers, 'all', '', 1, 5);
    expect(page1.servers.map((server) => server.name)).toEqual([
      'online-1',
      'online-2',
      'online-3',
      'online-4',
      'online-5',
    ]);
    expect(page1.pagination).toEqual({
      page: 1,
      limit: 5,
      total: 7,
      totalPages: 2,
      hasNextPage: true,
      hasPrevPage: false,
    });

    const page2 = selectServerPage(allServers, 'all', '', 2, 5);
    expect(page2.servers.map((server) => server.name)).toEqual(['disabled-6', 'disabled-7']);
    expect(page2.pagination.hasNextPage).toBe(false);
    expect(page2.pagination.hasPrevPage).toBe(true);
  });

  it('clamps the page when the filter reduces the result below the current page', () => {
    // Sitting on page 2 of 'all' (7 servers), switch to 'disabled' (2 results, 1 page).
    const { servers, pagination } = selectServerPage(allServers, 'disabled', '', 2, 5);
    expect(pagination.page).toBe(1);
    expect(servers.map((server) => server.name)).toEqual(['disabled-6', 'disabled-7']);
  });

  it('returns an empty page when no servers match the filter', () => {
    const { servers, pagination } = selectServerPage(allServers, 'disabled', 'nonexistent', 1, 5);
    expect(servers).toEqual([]);
    expect(pagination.total).toBe(0);
    expect(pagination.totalPages).toBe(1);
  });
});

describe('server tag filtering (#1506)', () => {
  const tagged = (
    name: string,
    tags: string[] | undefined,
    status: Server['status'] = 'connected',
  ): Server => ({ name, status, enabled: true, config: tags ? { tags } : {} });

  const servers: Server[] = [
    tagged('mongo-test', ['DB', 'test']),
    tagged('mongo-prod', ['db', 'prod'], 'disconnected'),
    tagged('github', ['dev-tools']),
    tagged('plain', undefined),
  ];

  it('matches the tag filter case-insensitively and combines it with the status filter', () => {
    expect(filterServers(servers, 'all', '', 'db').map((s) => s.name)).toEqual([
      'mongo-test',
      'mongo-prod',
    ]);
    expect(filterServers(servers, 'online', '', 'DB').map((s) => s.name)).toEqual(['mongo-test']);
    expect(filterServers(servers, 'all', 'prod', 'db').map((s) => s.name)).toEqual(['mongo-prod']);
  });

  it('finds servers by tag text in the search box', () => {
    expect(filterServers(servers, 'all', 'dev-tools').map((s) => s.name)).toEqual(['github']);
    expect(filterServers(servers, 'all', 'TEST').map((s) => s.name)).toEqual(['mongo-test']);
  });

  it('applies the tag filter before pagination', () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      tagged(`server-${index}`, index % 3 === 0 ? ['db'] : ['other']),
    );

    const { servers: page, pagination } = selectServerPage(many, 'all', '', 1, 5, 'db');

    expect(page.map((s) => s.name)).toEqual(['server-0', 'server-3', 'server-6', 'server-9']);
    expect(pagination.total).toBe(4);
    expect(pagination.totalPages).toBe(1);
  });

  it('lists every tag once with its server count, ignoring case', () => {
    expect(getServerTagOptions(servers)).toEqual([
      { tag: 'DB', count: 2 },
      { tag: 'dev-tools', count: 1 },
      { tag: 'prod', count: 1 },
      { tag: 'test', count: 1 },
    ]);
  });
});

describe('tag filter review fixes (#1506)', () => {
  const server = (name: string, tags: unknown, status: Server['status'] = 'connected'): Server =>
    ({ name, status, enabled: true, config: { tags } }) as Server;

  it('keeps the selected tag when its spelling differs between status tabs', () => {
    const online = server('online', ['DB']);
    const inactive = server('inactive', ['db'], 'disconnected');
    const all = [online, inactive];

    const inactiveOptions = buildTagFilterOptions(filterServers(all, 'issues'), all, 'db');

    expect(inactiveOptions).toEqual([{ value: 'db', label: 'db', count: 1 }]);
    expect(filterServers(all, 'issues', '', 'db').map((s) => s.name)).toEqual(['inactive']);
  });

  it('keeps a selected tag that is missing from the current tab with its original spelling', () => {
    const all = [server('online', ['DB']), server('other', ['web'], 'disconnected')];

    const options = buildTagFilterOptions(filterServers(all, 'issues'), all, 'db');

    expect(options).toEqual([
      { value: 'web', label: 'web', count: 1 },
      { value: 'db', label: 'DB', count: 0 },
    ]);
  });

  it('ignores malformed tags instead of breaking the page', () => {
    const all = [server('numbers', [123, 'db']), server('scalar', 'db'), server('none', undefined)];

    expect(() => filterServers(all, 'all', 'db', 'db')).not.toThrow();
    expect(filterServers(all, 'all', '', 'db').map((s) => s.name)).toEqual(['numbers']);
    expect(serverHasTag(all[1], 'db')).toBe(false);
    expect(getServerTagOptions(all)).toEqual([{ tag: 'db', count: 1 }]);
  });

  it('does not commit a tag while an IME composition is active', () => {
    expect(isTagCommitKey('Enter', true)).toBe(false);
    expect(isTagCommitKey(',', true)).toBe(false);
    expect(isTagCommitKey('Enter', false)).toBe(true);
    expect(isTagCommitKey(',', false)).toBe(true);
    expect(isTagCommitKey('a', false)).toBe(false);
  });
});

describe('shouldClearTagFilter (#1506)', () => {
  const options = [{ tag: 'DB', count: 1 }];

  it('keeps a shared ?tag= link until the first successful list load', () => {
    expect(shouldClearTagFilter('db', false, [])).toBe(false);
  });

  it('clears a stale tag after a successful load, including an empty list', () => {
    expect(shouldClearTagFilter('db', true, [])).toBe(true);
    expect(shouldClearTagFilter('missing', true, options)).toBe(true);
  });

  it('keeps a tag that still exists and ignores an empty selection', () => {
    expect(shouldClearTagFilter('db', true, options)).toBe(false);
    expect(shouldClearTagFilter('', true, [])).toBe(false);
  });
});
