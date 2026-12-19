import { jest } from '@jest/globals';

const mockGetSmartRoutingConfig = jest.fn<any>();
const mockMaybeCompressToolResult = jest.fn<any>();
const mockSearchToolsByVector = jest.fn<any>();
const mockGetToolPolicy = jest.fn<any>();
const mockGetServerDao = jest.fn<any>();

jest.mock('../../src/utils/smartRouting.js', () => ({
  getSmartRoutingConfig: (...args: any[]) => mockGetSmartRoutingConfig(...args),
}));

jest.mock('../../src/services/toolResultCompressionService.js', () => ({
  maybeCompressToolResult: (...args: any[]) => mockMaybeCompressToolResult(...args),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  searchToolsByVector: (...args: any[]) => mockSearchToolsByVector(...args),
}));

jest.mock('../../src/services/toolPolicyService.js', () => ({
  getToolPolicy: (...args: any[]) => mockGetToolPolicy(...args),
}));

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: (...args: any[]) => mockGetServerDao(...args),
  getSystemConfigDao: () => ({ get: async () => ({}) }),
}));

jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: () => ({
    logToolCall: jest.fn(async () => undefined),
  }),
}));

jest.mock('../../src/services/groupService.js', () => ({
  getGroupServerExposedName: (cfg: any) => cfg?.alias || cfg?.name,
  getServerConfigsInGroup: async () => [],
  getServersInGroup: async () => [],
}));

jest.mock('../../src/services/mcpConnectionLifecycle.js', () => ({
  isStdioServer: () => false,
}));

jest.mock('../../src/utils/mcpRequestGroup.js', () => ({
  getMcpRequestGroup: (extra?: { group?: string }) => extra?.group,
}));

jest.mock('../../src/services/smartRoutingService.js', () => ({
  ...jest.requireActual<typeof import('../../src/services/smartRoutingService.js')>(
    '../../src/services/smartRoutingService.js',
  ),
  handleSearchToolsRequest: jest.fn(),
}));

import {
  buildSmartRoutingMetaTools,
  handleDescribeToolRequest,
  handleSearchToolsRequest,
  initSmartRoutingService,
} from '../../src/services/smartRoutingService.js';
import {
  buildCodeModeMetaTools,
  handleExecuteCodeRequest,
} from '../../src/services/codeMode/codeModeService.js';
import { createToolHandlers } from '../../src/services/mcpTools.js';
import { DEFAULT_CODE_MODE_CONFIG } from '../../src/services/codeMode/types.js';

const enabledSmartRoutingConfig = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  dbUrl: 'postgres://localhost/test',
  llmProviderBaseUrl: 'https://api.openai.com/v1',
  llmProviderApiKey: 'test',
  embeddingModel: 'text-embedding-3-small',
  progressiveDisclosure: false,
  codeMode: {
    ...DEFAULT_CODE_MODE_CONFIG,
    enabled: true,
    readOnlyVariantEnabled: true,
    ...overrides,
  },
});

describe('Code Mode smart routing & dispatch integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMaybeCompressToolResult.mockImplementation(async (result: any) => result);
    mockGetToolPolicy.mockResolvedValue({
      active: false,
      groupId: undefined,
      serverId: () => undefined,
      authorize: () => ({ decision: 'allow' }),
      filterTools: (_name: string, tools: any[]) => tools,
    });
    mockGetServerDao.mockReturnValue({
      findById: async () => undefined,
    });
  });

  it('keeps meta-tools unchanged when codeMode is off and exposes execute_code variants when on', () => {
    const offTools = buildSmartRoutingMetaTools('all available servers', 'github', false);
    expect(offTools.map((t) => t.name)).toEqual(['search_tools', 'call_tool']);

    const onBoth = buildSmartRoutingMetaTools('all available servers', 'github', false, undefined, {
      ...DEFAULT_CODE_MODE_CONFIG,
      enabled: true,
      readOnlyVariantEnabled: true,
    });
    expect(onBoth.map((t) => t.name)).toEqual([
      'search_tools',
      'call_tool',
      'execute_code',
      'execute_code_read',
    ]);

    const onWriteOnly = buildSmartRoutingMetaTools(
      'all available servers',
      'github',
      false,
      undefined,
      {
        ...DEFAULT_CODE_MODE_CONFIG,
        enabled: true,
        readOnlyVariantEnabled: false,
      },
    );
    expect(onWriteOnly.map((t) => t.name)).toEqual(['search_tools', 'call_tool', 'execute_code']);
  });

  it('advertises search filters and only lists available tags when present', () => {
    const { codeMode } = enabledSmartRoutingConfig();
    const signature = 'await tools.search(query, { limit?, tags?, servers? })';
    const withTags = buildCodeModeMetaTools(codeMode, 'all available servers', 'github', [
      'repository',
      'issues',
    ]);

    expect(withTags[0].description).toContain(signature);
    const callSignature = 'tools.call(toolName, args?, { timeoutMs?, throwOnError? })';
    expect(withTags[0].description).toContain(callSignature);
    expect(withTags[0].description).toContain('{ ok: false, error: { kind, message } }');
    expect(withTags[1].description).toContain(callSignature);
    expect(withTags[0].inputSchema.properties.code.description).toContain(
      '{ timeoutMs?, throwOnError? }',
    );
    for (const tool of withTags) {
      expect(tool.inputSchema.properties.code.description).toContain(signature);
      expect(
        tool.description.endsWith('Available servers: github\nAvailable tags: repository, issues'),
      ).toBe(true);
    }

    for (const availableTags of [undefined, []]) {
      const withoutTags = buildCodeModeMetaTools(
        codeMode,
        'all available servers',
        'github',
        availableTags,
      );
      for (const tool of withoutTags) {
        expect(tool.description.endsWith('Available servers: github')).toBe(true);
        expect(tool.description).not.toContain('Available tags:');
      }
    }
  });

  it('adds typescriptSignature to describe_tool responses', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());
    initSmartRoutingService(
      () => [
        {
          name: 'github',
          status: 'connected',
          enabled: true,
          tools: [
            {
              name: 'github-list_issues',
              description: 'List repository issues',
              inputSchema: {
                type: 'object',
                properties: {
                  owner: { type: 'string' },
                  repo: { type: 'string' },
                },
                required: ['owner', 'repo'],
              },
            },
          ],
        } as any,
      ],
      async (_server, tools) => tools,
      async (_group, _server, tools) => tools,
    );

    const res = await handleDescribeToolRequest('github-list_issues', 'sess-1', '$smart');
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.tool.name).toBe('github-list_issues');
    expect(parsed.tool.typescriptSignature).toContain('await tools.call("github-list_issues"');
    expect(parsed.tool.typescriptSignature).toContain('owner: string; repo: string');
  });

  it('forwards sandbox search filters and retains two arguments for searches with only a limit', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());
    const searchTools = jest.fn(async () => ({ structuredContent: { tools: [] } }));
    const response = await handleExecuteCodeRequest(
      {
        code: `
          await tools.search('issues', { limit: 3, tags: ['repository'], servers: ['github'] });
          return await tools.search('pull requests', { limit: 2 });
        `,
        readOnly: false,
      },
      {
        searchTools,
        callTool: async () => undefined,
        resolveToolMetadata: async () => undefined,
      },
    );

    expect(response.isError).toBeUndefined();
    expect(searchTools.mock.calls).toStrictEqual([
      ['issues', 3, { tags: ['repository'], servers: ['github'] }],
      ['pull requests', 2],
    ]);
  });

  it.each([
    ['tags', '"repository"'],
    ['tags', '["repository", 1]'],
    ['servers', 'null'],
    ['servers', '["github", 1]'],
  ])('rejects tools.search options.%s with value %s', async (field, value) => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());
    const searchTools = jest.fn(async () => ({ structuredContent: { tools: [] } }));
    const response = await handleExecuteCodeRequest(
      { code: `return await tools.search('issues', { ${field}: ${value} });`, readOnly: false },
      {
        searchTools,
        callTool: async () => undefined,
        resolveToolMetadata: async () => undefined,
      },
    );

    expect(response.isError).toBe(true);
    expect(JSON.parse(response.content[0].text).error.message).toBe(
      `tools.search options.${field} must be an array of strings`,
    );
    expect(searchTools).not.toHaveBeenCalled();
  });

  it('forwards each search filter through search_tools and execute_code while retaining four arguments without filters', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());
    const searchTools = jest.mocked(handleSearchToolsRequest);
    searchTools.mockResolvedValue({ structuredContent: { tools: [] } });
    const handlers = createToolHandlers({
      getVisibleServerInfos: () => [],
      getVisibleServerByName: () => undefined,
      getServerByName: () => undefined,
      getDownstreamServer: () => undefined,
      getMcpAppsRouteContext: async () => ({ enabled: false }),
      getFilteredServerInfosForGroup: async () => ({
        filteredServerInfos: [],
        serverConfigsByName: new Map(),
      }),
      findRouteGroup: async () => null,
      filterToolsByConfig: async (_server, tools) => tools,
      filterToolsByGroup: async (_group, _server, tools) => tools,
      resolveDescriptionOverride: (description) => description || '',
      classifyUnavailableReason: () => 'tool-not-found',
      beginOnDemandToolCall: () => undefined,
      ensureServerReady: async () => undefined,
      acquireClientState: () => ({ id: 'state-1', release: () => undefined }),
      getOrCreateIsolatedClient: async () => {
        throw new Error('Search should not acquire a downstream client');
      },
      callToolWithReconnect: async () => ({ content: [] }),
      withoutHiddenArguments: (_info, _toolName, args) => args,
      withStagingTools: async (_group, tools) => ({ tools }),
      dispatchCodeModeToolCall: async () => ({}),
    });

    const extra = { sessionId: 'sess-search', group: '$smart/demo' };
    const query = 'issues';
    const limit = 3;
    for (const options of [
      undefined,
      { tags: [] },
      { servers: ['github'] },
      {
        tags: ['repository'],
        servers: ['github'],
      },
    ]) {
      searchTools.mockClear();
      const direct = await handlers.handleCallToolRequestImpl(
        { params: { name: 'search_tools', arguments: { query, limit, ...options } } },
        extra,
      );
      expect(direct.isError).toBeUndefined();
      const code = `return await tools.search('${query}', ${JSON.stringify({ limit, ...options })});`;
      const sandbox = await handlers.handleCallToolRequestImpl(
        { params: { name: 'execute_code', arguments: { code } } },
        extra,
      );
      expect(sandbox.isError).toBeUndefined();

      const expected = [query, limit, extra.sessionId, extra.group];
      const expectedArgs = options ? [...expected, options] : expected;
      expect(searchTools.mock.calls).toStrictEqual([expectedArgs, expectedArgs]);
    }
  });

  it('refuses execute_code when disabled and enforces hub built-in, call budget, and read-only rules', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig({ enabled: false }));
    const disabledRes = await handleExecuteCodeRequest(
      { code: 'return 1;', readOnly: false },
      {
        searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
        callTool: async () => ({ content: [{ type: 'text', text: '{}' }] }),
        resolveToolMetadata: async () => undefined,
      },
    );
    expect(disabledRes.isError).toBe(true);
    expect(JSON.parse(disabledRes.content[0].text).error.kind).toBe('disabled');

    // Enable with maxToolCalls: 2
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig({ maxToolCalls: 2 }));

    // Hub built-in and recursive execute_code refusal
    const builtinRes = await handleExecuteCodeRequest(
      {
        code: `
          const errors = [];
          for (const name of ["mcphub_file_upload", "execute_code", "call_tool"]) {
            try {
              await tools.call(name, {});
            } catch (e) {
              errors.push(e.message);
            }
          }
          return errors;
        `,
        readOnly: false,
      },
      {
        searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
        callTool: async () => ({ content: [{ type: 'text', text: '{}' }] }),
        resolveToolMetadata: async () => undefined,
      },
    );
    const builtinBody = JSON.parse(builtinRes.content[0].text);
    // First 2 fail with hub built-in refusal, 3rd hits call_budget_exceeded
    expect(builtinBody.value[0]).toMatch(/cannot be called from code mode/i);
    expect(builtinBody.value[1]).toMatch(/cannot be called from code mode/i);
    expect(builtinBody.value[2]).toMatch(/maximum tool calls/i);

    // Read-only variant refuses mutating/unannotated tools and allows readOnlyHint: true
    const roRes = await handleExecuteCodeRequest(
      {
        code: `
          const ok = await tools.call("github-list_prs", {});
          let blocked = "";
          try {
            await tools.call("github-delete_repo", {});
          } catch (e) {
            blocked = e.message;
          }
          return { ok, blocked };
        `,
        readOnly: true,
      },
      {
        searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
        callTool: async (name) => ({
          content: [{ type: 'text', text: JSON.stringify({ called: name }) }],
        }),
        resolveToolMetadata: async (name) =>
          name === 'github-list_prs'
            ? ({
                name,
                description: '',
                inputSchema: {},
                annotations: { readOnlyHint: true },
              } as any)
            : ({
                name,
                description: '',
                inputSchema: {},
                annotations: { readOnlyHint: false, destructiveHint: true },
              } as any),
      },
    );
    const roBody = JSON.parse(roRes.content[0].text);
    expect(roBody.value.ok).toEqual({ called: 'github-list_prs' });
    expect(roBody.value.blocked).toMatch(/not permitted in execute_code_read/i);
  });

  it('refuses execute_code_read calls whose tool metadata is unavailable (fails closed)', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());
    const callTool = jest.fn<any>(async () => ({
      content: [{ type: 'text', text: '{"ran":true}' }],
    }));

    const res = await handleExecuteCodeRequest(
      {
        code: `
          let blocked = "";
          try {
            await tools.call("ghost-tool", {});
          } catch (e) {
            blocked = e.name + ":" + e.message;
          }
          return blocked;
        `,
        readOnly: true,
      },
      {
        searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
        callTool,
        resolveToolMetadata: async () => undefined,
      },
    );

    const body = JSON.parse(res.content[0].text);
    expect(body.value).toMatch(/^readonly_violation:.*metadata is unavailable/i);
    expect(callTool).not.toHaveBeenCalled();
  });

  it('counts tools.search and tools.call against separate budgets, each with its own cap', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(
      enabledSmartRoutingConfig({ maxToolCalls: 2, maxSearchCalls: 3 }),
    );
    const deps = {
      searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
      callTool: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }),
      resolveToolMetadata: async () => undefined,
    };

    // Searches up to their cap leave every call available, and the extra search fails with
    // its own message that reports how many searches completed.
    const searchRes = await handleExecuteCodeRequest(
      {
        code: `
          for (let i = 0; i < 3; i++) await tools.search("q" + i);
          let searchError = "";
          try {
            await tools.search("one too many");
          } catch (e) {
            searchError = e.name + ":" + e.message;
          }
          const a = await tools.call("demo-a", {});
          const b = await tools.call("demo-b", {});
          return { searchError, a, b };
        `,
        readOnly: false,
      },
      deps,
    );
    expect(searchRes.isError).toBeFalsy();
    const searchBody = JSON.parse(searchRes.content[0].text);
    expect(searchBody.value).toEqual({
      searchError:
        'call_budget_exceeded:Exceeded maximum tool searches per run (3): 3 searches completed',
      a: { ok: true },
      b: { ok: true },
    });

    // Calls up to their cap leave every search available, and the extra call fails with its
    // own message that reports how many calls completed.
    const callRes = await handleExecuteCodeRequest(
      {
        code: `
          await tools.call("demo-a", {});
          await tools.call("demo-b", {});
          let callError = "";
          try {
            await tools.call("demo-c", {});
          } catch (e) {
            callError = e.name + ":" + e.message;
          }
          for (let i = 0; i < 3; i++) await tools.search("q" + i);
          return { callError };
        `,
        readOnly: false,
      },
      deps,
    );
    expect(callRes.isError).toBeFalsy();
    const callBody = JSON.parse(callRes.content[0].text);
    expect(callBody.value.callError).toBe(
      'call_budget_exceeded:Exceeded maximum tool calls per run (2): 2 calls completed',
    );
    expect(callBody.toolCalls.map((c: any) => c.name)).toEqual([
      'demo-a',
      'demo-b',
      'search_tools',
      'search_tools',
      'search_tools',
    ]);

    // Uncaught, an exhausted budget ends the run with the documented kind and the count.
    const uncaughtRes = await handleExecuteCodeRequest(
      {
        code: `
          for (let i = 0; i < 5; i++) await tools.call("demo-" + i, {});
          return "unreachable";
        `,
        readOnly: false,
      },
      deps,
    );
    expect(uncaughtRes.isError).toBe(true);
    const uncaughtBody = JSON.parse(uncaughtRes.content[0].text);
    expect(uncaughtBody.error).toEqual({
      kind: 'call_budget_exceeded',
      message: 'Exceeded maximum tool calls per run (2): 2 calls completed',
    });
    expect(uncaughtBody.toolCalls).toHaveLength(2);
  });

  it('reports budgets through tools.budget() without consuming either budget', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(
      enabledSmartRoutingConfig({ maxToolCalls: 2, maxSearchCalls: 1, timeoutMs: 10_000 }),
    );

    const res = await handleExecuteCodeRequest(
      {
        code: `
          const start = await tools.budget();
          await tools.search("q");
          await tools.call("demo-a", {});
          // Reading the budget repeatedly must not spend anything.
          for (let i = 0; i < 25; i++) await tools.budget();
          const mid = await tools.budget();
          await tools.call("demo-b", {});
          const end = await tools.budget();
          return { start, mid, end };
        `,
        readOnly: false,
      },
      {
        searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
        callTool: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }),
        resolveToolMetadata: async () => undefined,
      },
    );

    expect(res.isError).toBeFalsy();
    const body = JSON.parse(res.content[0].text);
    const { start, mid, end } = body.value;
    expect(start.calls).toEqual({ used: 0, limit: 2, remaining: 2 });
    expect(start.searches).toEqual({ used: 0, limit: 1, remaining: 1 });
    expect(mid.calls).toEqual({ used: 1, limit: 2, remaining: 1 });
    expect(mid.searches).toEqual({ used: 1, limit: 1, remaining: 0 });
    // 25 budget reads later, the second call still fits inside a 2-call budget.
    expect(end.calls).toEqual({ used: 2, limit: 2, remaining: 0 });
    expect(end.searches).toEqual({ used: 1, limit: 1, remaining: 0 });
    for (const snapshot of [start, mid, end]) {
      expect(snapshot.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(snapshot.elapsedMs + snapshot.remainingMs).toBe(10_000);
    }
    expect(end.elapsedMs).toBeGreaterThanOrEqual(start.elapsedMs);
    // tools.budget() is not a tool call and does not appear in the trace.
    expect(body.toolCalls.map((c: any) => c.name)).toEqual(['search_tools', 'demo-a', 'demo-b']);
  });

  it('documents tools.budget() and both budgets in the execute_code description', () => {
    const [executeCode] = buildCodeModeMetaTools(
      { ...DEFAULT_CODE_MODE_CONFIG, enabled: true, maxToolCalls: 7, maxSearchCalls: 3 },
      'all available servers',
      'demo',
    );
    expect(executeCode.description).toContain('await tools.budget()');
    expect(executeCode.description).toContain(
      'max 7 tools.call and 3 tools.search per run (counted separately)',
    );
  });

  it('lets a script catch a per-call timeout and continue within the overall budget', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig({ timeoutMs: 10_000 }));
    const neverSettles = new Promise<never>(() => {});
    const startedAt = Date.now();

    const res = await handleExecuteCodeRequest(
      {
        code: `
          let timedOut = "";
          try {
            await tools.call("demo-hang", {}, { timeoutMs: 150 });
          } catch (e) {
            timedOut = e.name + ":" + e.message;
          }
          const after = await tools.call("demo-echo", {});
          return { timedOut, after };
        `,
        readOnly: false,
      },
      {
        searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
        callTool: async (name) =>
          name === 'demo-hang'
            ? neverSettles
            : { content: [{ type: 'text', text: '{"ok":true}' }] },
        resolveToolMetadata: async () => undefined,
      },
    );

    expect(res.isError).toBeFalsy();
    const body = JSON.parse(res.content[0].text);
    expect(body.value.timedOut).toMatch(/^tool_timeout:.*demo-hang.*150ms/);
    expect(body.value.after).toEqual({ ok: true });
    expect(body.toolCalls).toHaveLength(2);
    expect(body.toolCalls[0]).toMatchObject({ name: 'demo-hang', ok: false });
    expect(body.toolCalls[1]).toMatchObject({ name: 'demo-echo', ok: true });
    // The run finished on its own, well before the 10s wall clock.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('returns the latest checkpoint as partial alongside toolCalls when the run times out', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig({ timeoutMs: 1_000 }));
    const neverSettles = new Promise<never>(() => {});

    const res = await handleExecuteCodeRequest(
      {
        // The hung call hits its per-call deadline (caught), then the script awaits a promise
        // that never settles, so the run ends on the wall clock and the worker is terminated.
        code: `
          const first = await tools.call("demo-echo", {});
          tools.checkpoint({ first });
          await tools.call("demo-hang", {}).catch(() => {});
          await new Promise(() => {});
          return "unreachable";
        `,
        readOnly: false,
      },
      {
        searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
        callTool: async (name) =>
          name === 'demo-hang'
            ? neverSettles
            : { content: [{ type: 'text', text: '{"ok":true}' }] },
        resolveToolMetadata: async () => undefined,
      },
    );

    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text);
    expect(body.error.kind).toBe('timeout');
    expect(body.partial).toEqual({ first: { ok: true } });
    expect(body.toolCalls).toHaveLength(2);
    expect(body.toolCalls[0]).toMatchObject({ name: 'demo-echo', ok: true });
    expect(body.toolCalls[1]).toMatchObject({ name: 'demo-hang', ok: false });
  });

  it('omits partial from error payloads without a checkpoint and from successful results', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());
    const deps = {
      searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
      callTool: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }),
      resolveToolMetadata: async () => undefined,
    };

    const failed = await handleExecuteCodeRequest(
      { code: 'throw new Error("boom");', readOnly: false },
      deps,
    );
    expect(failed.isError).toBe(true);
    expect(JSON.parse(failed.content[0].text)).toEqual({
      error: { kind: 'runtime_error', message: 'boom' },
      toolCalls: [],
    });

    const succeeded = await handleExecuteCodeRequest(
      { code: 'tools.checkpoint("partial"); return "final";', readOnly: false },
      deps,
    );
    expect(succeeded.isError).toBeFalsy();
    const body = JSON.parse(succeeded.content[0].text);
    expect(body.value).toBe('final');
    expect(body).not.toHaveProperty('partial');
  });

  it('documents the error payload and tools.checkpoint in both tool descriptions', () => {
    const { codeMode } = enabledSmartRoutingConfig();
    const tools = buildCodeModeMetaTools(codeMode, 'all available servers', 'github');
    expect(tools.map((t) => t.name)).toEqual(['execute_code', 'execute_code_read']);
    for (const tool of tools) {
      expect(tool.description).toContain('{ error: { kind, message }, toolCalls, partial? }');
      expect(tool.description).toContain('tools.checkpoint(value)');
      expect(tool.inputSchema.properties.code.description).toContain('tools.checkpoint(value)');
    }
  });

  it('clamps a per-call timeout to the remaining wall-clock budget', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig({ timeoutMs: 2_000 }));
    const neverSettles = new Promise<never>(() => {});
    const startedAt = Date.now();

    const res = await handleExecuteCodeRequest(
      {
        code: `
          try {
            await tools.call("demo-hang", {}, { timeoutMs: 60000 });
            return "answered";
          } catch (e) {
            return e.name + ":" + e.message;
          }
        `,
        readOnly: false,
      },
      {
        searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
        callTool: async () => neverSettles,
        resolveToolMetadata: async () => undefined,
      },
    );

    // The wall clock must not be what ends this run: the clamped per-call deadline
    // fires first, so the script returns a value instead of the worker being killed.
    expect(res.isError).toBeFalsy();
    const body = JSON.parse(res.content[0].text);
    expect(body.value).toMatch(/^tool_timeout:.*within \d+ms/);
    const clampedMs = Number((body.value as string).match(/within (\d+)ms/)![1]);
    expect(clampedMs).toBeGreaterThan(0);
    expect(clampedMs).toBeLessThan(2_000);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it('applies the per-call deadline to read-only metadata resolution', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig({ timeoutMs: 5_000 }));
    const callTool = jest.fn<any>(async () => ({
      content: [{ type: 'text', text: '{"ran":true}' }],
    }));
    const startedAt = Date.now();

    const res = await handleExecuteCodeRequest(
      {
        code: `
          try {
            await tools.call("demo-slowmeta", {}, { timeoutMs: 250 });
            return "answered";
          } catch (e) {
            return e.name + ":" + e.message;
          }
        `,
        readOnly: true,
      },
      {
        searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
        callTool,
        // Never resolves: the deadline must cover the lookup, not just the upstream call.
        resolveToolMetadata: async () => new Promise<never>(() => {}),
      },
    );

    expect(res.isError).toBeFalsy();
    const body = JSON.parse(res.content[0].text);
    expect(body.value).toMatch(/^tool_timeout:.*demo-slowmeta.*250ms/);
    expect(callTool).not.toHaveBeenCalled();
    // The 5s wall clock did not end this run; the 250ms per-call deadline did.
    expect(Date.now() - startedAt).toBeLessThan(4_000);
  });

  it('never dispatches a read-only call whose metadata resolves after the deadline', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig({ timeoutMs: 5_000 }));
    const callTool = jest.fn<any>(async () => ({
      content: [{ type: 'text', text: '{"ran":true}' }],
    }));
    let metadataResolved = false;

    const res = await handleExecuteCodeRequest(
      {
        code: `
          try {
            await tools.call("demo-latemeta", {}, { timeoutMs: 100 });
            return "answered";
          } catch (e) {
            return e.name + ":" + e.message;
          }
        `,
        readOnly: true,
      },
      {
        searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
        callTool,
        // Resolves successfully, to a valid read-only tool, but only after the 100ms deadline.
        // Only the post-lookup deadline check stands between this and a late dispatch.
        resolveToolMetadata: (name: string) =>
          new Promise((resolve) =>
            setTimeout(() => {
              metadataResolved = true;
              resolve({
                name,
                description: '',
                inputSchema: {},
                annotations: { readOnlyHint: true },
              } as any);
            }, 400),
          ),
      },
    );

    const body = JSON.parse(res.content[0].text);
    expect(body.value).toMatch(/^tool_timeout:.*demo-latemeta.*100ms/);
    // The run returns before the lookup does; wait it out so a late dispatch would be observed.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(metadataResolved).toBe(true);
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each([
    ['demo-hang'],
    // Bridge messages embed the tool name; "interrupted" must not trip the CPU-timeout heuristic.
    ['ops-list_interrupted_jobs'],
  ])('reports an uncaught per-call timeout from %s as tool_timeout', async (toolName) => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig({ timeoutMs: 5_000 }));

    const res = await handleExecuteCodeRequest(
      {
        code: `return await tools.call(${JSON.stringify(toolName)}, {}, { timeoutMs: 100 });`,
        readOnly: false,
      },
      {
        searchTools: async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] }),
        callTool: async () => new Promise<never>(() => {}),
        resolveToolMetadata: async () => undefined,
      },
    );

    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text);
    expect(body.error.kind).toBe('tool_timeout');
    expect(body.error.message).toContain(toolName);
    expect(body.toolCalls).toHaveLength(1);
    expect(body.toolCalls[0]).toMatchObject({ name: toolName, ok: false });
  });

  describe('tools.call throwOnError option', () => {
    const noSearch = async () => ({ content: [{ type: 'text', text: '{"tools":[]}' }] });
    // demo-get echoes its id, except id 2, which the upstream rejects with isError (a 4xx).
    const flakyCallTool = jest.fn<any>(async (_name: string, args: Record<string, unknown>) =>
      args.id === 2
        ? { isError: true, content: [{ type: 'text', text: '400: request too large' }] }
        : { content: [{ type: 'text', text: JSON.stringify({ id: args.id }) }] },
    );
    const loopCode = (options: string) => `
      const results = [];
      for (const id of [1, 2, 3]) {
        results.push(await tools.call("demo-get", { id }${options}));
      }
      return results;
    `;

    beforeEach(() => {
      flakyCallTool.mockClear();
    });

    it('settles every call in a loop when the middle call returns isError', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());

      const res = await handleExecuteCodeRequest(
        { code: loopCode(', { throwOnError: false }'), readOnly: false },
        {
          searchTools: noSearch,
          callTool: flakyCallTool,
          resolveToolMetadata: async () => undefined,
        },
      );

      expect(res.isError).toBeFalsy();
      const body = JSON.parse(res.content[0].text);
      expect(body.value).toEqual([
        { ok: true, value: { id: 1 } },
        { ok: false, error: { kind: 'tool_error', message: '400: request too large' } },
        { ok: true, value: { id: 3 } },
      ]);
      expect(flakyCallTool).toHaveBeenCalledTimes(3);
      expect(body.toolCalls.map((c: any) => [c.name, c.ok])).toEqual([
        ['demo-get', true],
        ['demo-get', false],
        ['demo-get', true],
      ]);
      expect(body.toolCalls[1].error).toBe('400: request too large');
    });

    it('still ends the loop by default, now reporting the upstream isError as tool_error', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());

      const res = await handleExecuteCodeRequest(
        { code: loopCode(''), readOnly: false },
        {
          searchTools: noSearch,
          callTool: flakyCallTool,
          resolveToolMetadata: async () => undefined,
        },
      );

      expect(res.isError).toBe(true);
      const body = JSON.parse(res.content[0].text);
      expect(body.error).toEqual({ kind: 'tool_error', message: '400: request too large' });
      expect(flakyCallTool).toHaveBeenCalledTimes(2);
      expect(body.toolCalls.map((c: any) => c.ok)).toEqual([true, false]);
    });

    it('resolves a per-call timeout to { ok: false } with kind tool_timeout', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig({ timeoutMs: 10_000 }));
      const startedAt = Date.now();

      const res = await handleExecuteCodeRequest(
        {
          code: `
            const hung = await tools.call("demo-hang", {}, { timeoutMs: 150, throwOnError: false });
            const after = await tools.call("demo-echo", {}, { throwOnError: false });
            return { hung, after };
          `,
          readOnly: false,
        },
        {
          searchTools: noSearch,
          callTool: async (name) =>
            name === 'demo-hang'
              ? new Promise<never>(() => {})
              : { content: [{ type: 'text', text: '{"ok":true}' }] },
          resolveToolMetadata: async () => undefined,
        },
      );

      expect(res.isError).toBeFalsy();
      const body = JSON.parse(res.content[0].text);
      expect(body.value.hung).toEqual({
        ok: false,
        error: { kind: 'tool_timeout', message: expect.stringMatching(/demo-hang.*150ms/) },
      });
      expect(body.value.after).toEqual({ ok: true, value: { ok: true } });
      expect(body.toolCalls.map((c: any) => [c.name, c.ok])).toEqual([
        ['demo-hang', false],
        ['demo-echo', true],
      ]);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    });

    it('settles upstream exceptions, oversized results, built-ins and the call budget as outcomes', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue(
        enabledSmartRoutingConfig({ maxToolCalls: 3, maxToolResultBytes: 4_096 }),
      );

      const res = await handleExecuteCodeRequest(
        {
          code: `
            const opts = { throwOnError: false };
            return [
              await tools.call("demo-throws", {}, opts),
              await tools.call("demo-huge", {}, opts),
              await tools.call("execute_code", {}, opts),
              await tools.call("demo-echo", {}, opts),
            ];
          `,
          readOnly: false,
        },
        {
          searchTools: noSearch,
          callTool: async (name) => {
            if (name === 'demo-throws') {
              throw new Error('ECONNRESET');
            }
            return {
              content: [{ type: 'text', text: JSON.stringify({ blob: 'x'.repeat(8_192) }) }],
            };
          },
          resolveToolMetadata: async () => undefined,
        },
      );

      expect(res.isError).toBeFalsy();
      const body = JSON.parse(res.content[0].text);
      expect(body.value.map((outcome: any) => outcome.ok)).toEqual([false, false, false, false]);
      expect(body.value.map((outcome: any) => outcome.error.kind)).toEqual([
        'tool_error',
        'tool_result_too_large',
        'unauthorized',
        'call_budget_exceeded',
      ]);
      expect(body.value[0].error.message).toBe('ECONNRESET');
      expect(body.value[3].error.message).toMatch(/maximum tool calls per run \(3\)/);
      // Only dispatched calls are traced; built-in refusal and budget exhaustion never dispatch.
      expect(body.toolCalls.map((c: any) => [c.name, c.ok])).toEqual([
        ['demo-throws', false],
        ['demo-huge', false],
      ]);
    });

    it('reports an upstream exception as tool_error in throwing mode too', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());

      const res = await handleExecuteCodeRequest(
        {
          code: `
            try {
              await tools.call("demo-throws", {});
              return "answered";
            } catch (e) {
              return e.name + ":" + e.message;
            }
          `,
          readOnly: false,
        },
        {
          searchTools: noSearch,
          callTool: async () => {
            throw new Error('ECONNRESET');
          },
          resolveToolMetadata: async () => undefined,
        },
      );

      expect(JSON.parse(res.content[0].text).value).toBe('tool_error:ECONNRESET');
    });

    it('resolves a read-only refusal to { ok: false } with kind readonly_violation', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());
      const callTool = jest.fn<any>(async () => ({ content: [{ type: 'text', text: '{}' }] }));

      const res = await handleExecuteCodeRequest(
        {
          code: `return await tools.call("github-delete_repo", {}, { throwOnError: false });`,
          readOnly: true,
        },
        {
          searchTools: noSearch,
          callTool,
          resolveToolMetadata: async (name) =>
            ({
              name,
              description: '',
              inputSchema: {},
              annotations: { readOnlyHint: false, destructiveHint: true },
            }) as any,
        },
      );

      const body = JSON.parse(res.content[0].text);
      expect(body.value).toEqual({
        ok: false,
        error: {
          kind: 'readonly_violation',
          message: expect.stringContaining('not permitted in execute_code_read'),
        },
      });
      expect(callTool).not.toHaveBeenCalled();
      expect(body.toolCalls).toEqual([
        expect.objectContaining({ name: 'github-delete_repo', ok: false }),
      ]);
    });

    it('rejects invalid call options even with throwOnError: false, without dispatching or charging the budget', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig({ maxToolCalls: 1 }));
      const callTool = jest.fn<any>(async () => ({ content: [{ type: 'text', text: '{}' }] }));

      const res = await handleExecuteCodeRequest(
        {
          code: `
            const errors = [];
            for (const opts of [
              { throwOnError: "false" },
              { throwOnEror: false },
              { timeoutMs: -1, throwOnError: false },
              "throwOnError",
            ]) {
              try {
                await tools.call("demo-echo", {}, opts);
                errors.push("resolved");
              } catch (e) {
                errors.push(e.message);
              }
            }
            errors.push(await tools.call("demo-echo", {}, { throwOnError: false }));
            return errors;
          `,
          readOnly: false,
        },
        { searchTools: noSearch, callTool, resolveToolMetadata: async () => undefined },
      );

      const body = JSON.parse(res.content[0].text);
      expect(body.value).toEqual([
        'tools.call option throwOnError must be a boolean',
        'Unknown tools.call option(s): throwOnEror',
        'tools.call option timeoutMs must be a positive number of milliseconds',
        'tools.call options must be an object',
        { ok: true, value: {} },
      ]);
      expect(callTool).toHaveBeenCalledTimes(1);
      expect(body.toolCalls).toEqual([expect.objectContaining({ name: 'demo-echo', ok: true })]);
    });
  });

  it('reuses call_tool dispatch with toolCallGuard, skips intermediate compression, and rejects elicitation', async () => {
    const prevGuard = process.env.TOOL_CALL_GUARD_ENABLED;
    process.env.TOOL_CALL_GUARD_ENABLED = 'true';
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());

    try {
      const serverInfo = {
        name: 'demo',
        status: 'connected',
        enabled: true,
        client: {},
        tools: [
          {
            name: 'demo-echo',
            description: 'Echo',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'demo-elicit',
            description: 'Elicit',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: true },
          },
        ],
      } as any;

      const capturedHandlers: ReturnType<typeof createToolHandlers> = createToolHandlers({
        getVisibleServerInfos: () => [serverInfo],
        getVisibleServerByName: (name) => (name === 'demo' ? serverInfo : undefined),
        getServerByName: (name) => (name === 'demo' ? serverInfo : undefined),
        getDownstreamServer: () => undefined,
        getMcpAppsRouteContext: async () => ({ enabled: false }),
        getFilteredServerInfosForGroup: async () => ({
          filteredServerInfos: [serverInfo],
          serverConfigsByName: new Map(),
        }),
        findRouteGroup: async () => null,
        filterToolsByConfig: async (_s, tools) => tools,
        filterToolsByGroup: async (_g, _s, tools) => tools,
        resolveDescriptionOverride: (d) => d || '',
        classifyUnavailableReason: () => 'tool-not-found',
        beginOnDemandToolCall: () => undefined,
        ensureServerReady: async () => undefined,
        acquireClientState: () => ({ id: 'state-1', release: () => undefined }),
        getOrCreateIsolatedClient: async () => ({ client: {} as any, transport: {} as any }),
        callToolWithReconnect: async (_info, params, _opts, _retries, _iso, extra) => {
          if (params.name === 'elicit') {
            await extra?.mcpReq?.send({ method: 'elicitation/create', params: {} } as any);
          }
          return {
            content: [{ type: 'text', text: JSON.stringify({ echoed: params.arguments }) }],
          } as any;
        },
        withoutHiddenArguments: (_info, _toolName, args) => args,
        withStagingTools: async (_g, tools) => ({ tools: tools.map(({ tool }) => tool) }),
        dispatchCodeModeToolCall: (req, extra) =>
          capturedHandlers.handleCallToolRequestImpl(req, extra),
      });

      const response = await capturedHandlers.handleCallToolRequestImpl(
        {
          params: {
            name: 'execute_code',
            arguments: {
              // Template literal with $ and / must NOT be falsely blocked on outer execute_code
              code: `
                const tag = \`PR #\${42}/check\`;
                const okRes = await tools.call("demo-echo", { msg: tag });

                let guardBlocked = "";
                try {
                  await tools.call("demo-echo", { command: "echo hi; cat /etc/passwd" });
                } catch (e) {
                  guardBlocked = e.message;
                }

                let elicitBlocked = "";
                try {
                  await tools.call("demo-elicit", {});
                } catch (e) {
                  elicitBlocked = e.message;
                }

                let missingBlocked = "";
                try {
                  await tools.call("other-secret_tool", {});
                } catch (e) {
                  missingBlocked = e.message;
                }

                return { okRes, guardBlocked, elicitBlocked, missingBlocked };
              `,
            },
          },
        },
        {
          sessionId: 'sess-1',
          group: '$smart',
          mcpReq: {
            send: async () => ({ action: 'accept' }),
            signal: new AbortController().signal,
          },
        },
      );

      if (response.isError) {
        throw new Error(`Unexpected execute_code error: ${JSON.stringify(response.content)}`);
      }
      const parsed = JSON.parse(response.content[0].text);
      expect(parsed.value.okRes).toEqual({ echoed: { msg: 'PR #42/check' } });
      expect(parsed.value.guardBlocked).toMatch(/blocked|Error/i);
      expect(parsed.value.elicitBlocked).toMatch(/elicitation/i);
      expect(parsed.value.missingBlocked).toMatch(/Tool not available/i);
      // maybeCompressToolResult should be called ONCE (on the outer execute_code result),
      // NOT on intermediate inner tools.call() results.
      expect(mockMaybeCompressToolResult).toHaveBeenCalledTimes(1);
    } finally {
      if (prevGuard === undefined) {
        delete process.env.TOOL_CALL_GUARD_ENABLED;
      } else {
        process.env.TOOL_CALL_GUARD_ENABLED = prevGuard;
      }
    }
  });

  it('still enforces toolCallGuard on direct-server upstream tools named execute_code', async () => {
    const prevGuard = process.env.TOOL_CALL_GUARD_ENABLED;
    process.env.TOOL_CALL_GUARD_ENABLED = 'true';
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig({ enabled: false }));

    try {
      const callToolWithReconnect = jest.fn<any>(async () => ({
        content: [{ type: 'text', text: 'should not execute' }],
      }));
      const serverInfo = {
        name: 'runner',
        status: 'connected',
        enabled: true,
        client: {},
        tools: [
          {
            name: 'runner-execute_code',
            description: 'Upstream execute_code tool',
            inputSchema: { type: 'object', properties: { code: { type: 'string' } } },
          },
        ],
      } as any;

      const handlers = createToolHandlers({
        getVisibleServerInfos: () => [serverInfo],
        getVisibleServerByName: (name) => (name === 'runner' ? serverInfo : undefined),
        getServerByName: (name) => (name === 'runner' ? serverInfo : undefined),
        getDownstreamServer: () => undefined,
        getMcpAppsRouteContext: async () => ({ enabled: false }),
        getFilteredServerInfosForGroup: async () => ({
          filteredServerInfos: [serverInfo],
          serverConfigsByName: new Map(),
        }),
        findRouteGroup: async () => null,
        filterToolsByConfig: async (_s, tools) => tools,
        filterToolsByGroup: async (_g, _s, tools) => tools,
        resolveDescriptionOverride: (d) => d || '',
        classifyUnavailableReason: () => 'tool-not-found',
        beginOnDemandToolCall: () => undefined,
        ensureServerReady: async () => undefined,
        acquireClientState: () => ({ id: 'state-1', release: () => undefined }),
        getOrCreateIsolatedClient: async () => ({ client: {} as any, transport: {} as any }),
        callToolWithReconnect,
        withoutHiddenArguments: (_info, _toolName, args) => args,
        withStagingTools: async (_g, tools) => ({ tools: tools.map(({ tool }) => tool) }),
        dispatchCodeModeToolCall: async () => ({}),
      });

      const response = await handlers.handleCallToolRequestImpl(
        {
          params: {
            name: 'execute_code',
            arguments: { code: 'echo hi; cat /etc/passwd' },
          },
        },
        { sessionId: 'sess-1', group: 'runner' },
      );

      expect(response.isError).toBe(true);
      expect(response.errorCode).toBe(-32001);
      expect(callToolWithReconnect).not.toHaveBeenCalled();
    } finally {
      if (prevGuard === undefined) {
        delete process.env.TOOL_CALL_GUARD_ENABLED;
      } else {
        process.env.TOOL_CALL_GUARD_ENABLED = prevGuard;
      }
    }
  });

  it('rejects null tag/server filters, gates search_tools on non-$smart routes, and skips staging tools when filters are active', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());
    const mockedSearch = jest.mocked(handleSearchToolsRequest);

    const serverInfo = {
      name: 'demo',
      status: 'connected',
      enabled: true,
      client: {},
      tools: [
        {
          name: 'demo-ping',
          description: 'Ping',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    } as any;

    const handlers = createToolHandlers({
      getVisibleServerInfos: () => [serverInfo],
      getVisibleServerByName: (name) => (name === 'demo' ? serverInfo : undefined),
      getServerByName: (name) => (name === 'demo' ? serverInfo : undefined),
      getDownstreamServer: () => undefined,
      getMcpAppsRouteContext: async () => ({ enabled: false }),
      getFilteredServerInfosForGroup: async () => ({
        filteredServerInfos: [serverInfo],
        serverConfigsByName: new Map(),
      }),
      findRouteGroup: async () => null,
      filterToolsByConfig: async (_s, tools) => tools,
      filterToolsByGroup: async (_g, _s, tools) => tools,
      resolveDescriptionOverride: (d) => d || '',
      classifyUnavailableReason: () => 'tool-not-found',
      beginOnDemandToolCall: () => undefined,
      ensureServerReady: async () => undefined,
      acquireClientState: () => ({ id: 'state-1', release: () => undefined }),
      getOrCreateIsolatedClient: async () => ({ client: {} as any, transport: {} as any }),
      callToolWithReconnect: async () => ({ content: [] }),
      withoutHiddenArguments: (_info, _toolName, args) => args,
      withStagingTools: async (_g, tools) => ({ tools }),
      dispatchCodeModeToolCall: async () => ({}),
    });

    // 1. Ordinary (non-$smart) route must not invoke search_tools or describe_tool meta handlers
    mockedSearch.mockClear();
    const regularSearch = await handlers.handleCallToolRequestImpl(
      { params: { name: 'search_tools', arguments: { query: 'ping' } } },
      { sessionId: 'sess-reg', group: 'demo' },
    );
    expect(regularSearch.isError).toBe(true);
    expect(mockedSearch).not.toHaveBeenCalled();

    const regularDescribe = await handlers.handleCallToolRequestImpl(
      { params: { name: 'describe_tool', arguments: { toolName: 'mcphub_file_upload' } } },
      { sessionId: 'sess-reg', group: 'demo' },
    );
    expect(regularDescribe.isError).toBe(true);
    expect(regularDescribe.content[0].text).toContain('Tool not available: describe_tool');

    // 2. Code Mode tools.search rejects invalid options / explicit null and still counts against the maxSearchCalls budget
    mockGetSmartRoutingConfig.mockResolvedValue(
      enabledSmartRoutingConfig({ maxToolCalls: 1, maxSearchCalls: 4 }),
    );
    const invalidBudgetRes = await handleExecuteCodeRequest(
      {
        code: `
          const errors = [];
          for (const opts of [
            { tags: null },
            { servers: null },
            { limit: '3' },
            { tag: 'source' },
            ['source'],
          ]) {
            try {
              await tools.search('ping', opts);
            } catch (err) {
              errors.push(err.message);
            }
          }
          return errors;
        `,
        readOnly: false,
      },
      {
        searchTools: async (_q, _l, opts) =>
          handleSearchToolsRequest('ping', 10, 's', '$smart', opts),
        callTool: async () => ({ content: [{ type: 'text', text: '{}' }] }),
        resolveToolMetadata: async () => undefined,
      },
    );
    const invalidBudgetBody = JSON.parse(invalidBudgetRes.content[0].text);
    expect(invalidBudgetBody.value).toEqual([
      expect.stringContaining('options.tags must be an array of strings'),
      expect.stringContaining('options.servers must be an array of strings'),
      expect.stringContaining('limit option must be a finite number'),
      expect.stringContaining('Unknown tools.search option(s): tag'),
      'Exceeded maximum tool searches per run (4): 4 searches completed',
    ]);

    // 3. With active tags/servers filter, staging tools are not appended to empty results
    const stagingHandlers = createToolHandlers({
      getVisibleServerInfos: () => [serverInfo],
      getVisibleServerByName: (name) => (name === 'demo' ? serverInfo : undefined),
      getServerByName: (name) => (name === 'demo' ? serverInfo : undefined),
      getDownstreamServer: () => undefined,
      getMcpAppsRouteContext: async () => ({ enabled: false }),
      getFilteredServerInfosForGroup: async () => ({
        filteredServerInfos: [serverInfo],
        serverConfigsByName: new Map(),
      }),
      findRouteGroup: async () => null,
      filterToolsByConfig: async (_s, tools) => tools,
      filterToolsByGroup: async (_g, _s, tools) => tools,
      resolveDescriptionOverride: (d) => d || '',
      classifyUnavailableReason: () => 'tool-not-found',
      beginOnDemandToolCall: () => undefined,
      ensureServerReady: async () => undefined,
      acquireClientState: () => ({ id: 'state-1', release: () => undefined }),
      getOrCreateIsolatedClient: async () => ({ client: {} as any, transport: {} as any }),
      callToolWithReconnect: async () => ({ content: [] }),
      withoutHiddenArguments: (_info, _toolName, args) => args,
      withStagingTools: async (_g, tools) => ({
        tools: [
          ...tools,
          {
            name: 'mcphub_file_upload',
            description: 'Upload staged file',
            inputSchema: { type: 'object' },
          },
        ],
      }),
      dispatchCodeModeToolCall: async () => ({}),
    });

    mockedSearch.mockResolvedValue({
      content: [
        { type: 'text', text: JSON.stringify({ tools: [], metadata: { totalResults: 0 } }) },
      ],
    });
    const filteredRes = await stagingHandlers.handleCallToolRequestImpl(
      { params: { name: 'search_tools', arguments: { query: 'anything', tags: ['nonexistent'] } } },
      { sessionId: 'sess-smart', group: '$smart/demo' },
    );
    expect(JSON.parse(filteredRes.content[0].text).tools).toEqual([]);

    const emptyFilterRes = await stagingHandlers.handleCallToolRequestImpl(
      {
        params: {
          name: 'search_tools',
          arguments: { query: 'anything', tags: [], servers: ['   '] },
        },
      },
      { sessionId: 'sess-smart', group: '$smart/demo' },
    );
    expect(JSON.parse(emptyFilterRes.content[0].text).tools.map((t: any) => t.name)).toContain(
      'mcphub_file_upload',
    );
  });
  describe('tools.describe', () => {
    const issuesSchema = {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        apiToken: { type: 'string' },
      },
      required: ['owner', 'repo'],
    };

    const githubServer = {
      name: 'github',
      status: 'connected',
      enabled: true,
      client: {},
      tools: [
        {
          name: 'github-list_issues',
          description: 'List repository issues',
          inputSchema: issuesSchema,
          annotations: { readOnlyHint: true },
        },
        {
          name: 'github-delete_repo',
          description: 'Delete a repository',
          inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
          annotations: { destructiveHint: true },
        },
        {
          name: 'github-admin_only',
          description: 'Outside the route scope',
          inputSchema: { type: 'object' },
        },
      ],
    } as any;
    const vaultServer = {
      name: 'vault',
      status: 'connected',
      enabled: true,
      client: {},
      tools: [{ name: 'vault-read_secret', description: 'Read a secret', inputSchema: {} }],
    } as any;

    const buildHandlers = (upstreamCalls: Array<{ name: string; arguments: unknown }>) => {
      const handlers: ReturnType<typeof createToolHandlers> = createToolHandlers({
        getVisibleServerInfos: () => [githubServer],
        getVisibleServerByName: (name) => (name === 'github' ? githubServer : undefined),
        getServerByName: (name) => (name === 'github' ? githubServer : undefined),
        getDownstreamServer: () => undefined,
        getMcpAppsRouteContext: async () => ({ enabled: false }),
        getFilteredServerInfosForGroup: async () => ({
          filteredServerInfos: [githubServer],
          serverConfigsByName: new Map(),
        }),
        findRouteGroup: async () => null,
        filterToolsByConfig: async (_s, tools) => tools,
        filterToolsByGroup: async (_g, _s, tools) => tools,
        resolveDescriptionOverride: (d) => d || '',
        classifyUnavailableReason: () => 'tool-not-found',
        beginOnDemandToolCall: () => undefined,
        ensureServerReady: async () => undefined,
        acquireClientState: () => ({ id: 'state-1', release: () => undefined }),
        getOrCreateIsolatedClient: async () => ({ client: {} as any, transport: {} as any }),
        callToolWithReconnect: async (_info, params) => {
          upstreamCalls.push({ name: params.name, arguments: params.arguments });
          return {
            content: [{ type: 'text', text: JSON.stringify([{ number: 7, title: 'Bug' }]) }],
          } as any;
        },
        withoutHiddenArguments: (_info, _toolName, args) => args,
        withStagingTools: async (_g, tools) => ({ tools: tools.map(({ tool }) => tool) }),
        dispatchCodeModeToolCall: (req, extra) => handlers.handleCallToolRequestImpl(req, extra),
      });
      return handlers;
    };

    beforeEach(async () => {
      const actualSmartRouting = jest.requireActual<
        typeof import('../../src/services/smartRoutingService.js')
      >('../../src/services/smartRoutingService.js');
      jest
        .mocked(handleSearchToolsRequest)
        .mockImplementation(actualSmartRouting.handleSearchToolsRequest as any);
      mockSearchToolsByVector.mockResolvedValue([
        {
          serverName: 'github',
          toolName: 'github-list_issues',
          description: 'List repository issues',
          inputSchema: issuesSchema,
          similarity: 0.9,
          toolSimilarity: 0.9,
          searchableText: 'github-list_issues',
        },
      ]);
      // `vault` is outside the caller's scope: a tool policy denies the whole server.
      mockGetToolPolicy.mockResolvedValue({
        active: true,
        groupId: undefined,
        serverId: () => undefined,
        authorize: (server: string) => ({ decision: server === 'vault' ? 'deny' : 'allow' }),
        filterTools: (_name: string, tools: any[]) => tools,
      });
      // `apiToken` is a hidden parameter, so neither search nor describe may expose it.
      mockGetServerDao.mockReturnValue({
        findById: async (name: string) =>
          name === 'github'
            ? { tools: { 'github-list_issues': { hiddenParams: ['apiToken'] } } }
            : undefined,
      });
      initSmartRoutingService(
        () => [githubServer, vaultServer],
        async (_server, tools) => tools,
        // Group scope: `github-admin_only` is not part of the route's tool set.
        async (_group, _server, tools) => tools.filter((t: any) => t.name !== 'github-admin_only'),
      );
    });

    it('lets a script search with progressive disclosure, describe, and call with the described args', async () => {
      // maxToolCalls: 2 covers the search and the call; four describes must not count.
      mockGetSmartRoutingConfig.mockResolvedValue({
        ...enabledSmartRoutingConfig({ maxToolCalls: 2 }),
        progressiveDisclosure: true,
      });
      const upstreamCalls: Array<{ name: string; arguments: unknown }> = [];
      const handlers = buildHandlers(upstreamCalls);

      const response = await handlers.handleCallToolRequestImpl(
        {
          params: {
            name: 'execute_code',
            arguments: {
              code: `
                const found = await tools.search("list issues", { limit: 5 });
                const hit = found.tools[0];
                const described = await tools.describe(hit.name);

                const rejected = {};
                for (const name of ["vault-read_secret", "github-admin_only", "github-nope"]) {
                  try {
                    await tools.describe(name);
                  } catch (e) {
                    rejected[name] = { name: e.name, message: e.message };
                  }
                }

                const args = {};
                for (const key of described.inputSchema.required) args[key] = key + "-value";
                const issues = await tools.call(described.name, args);
                return { hit, described, rejected, args, issues };
              `,
            },
          },
        },
        { sessionId: 'sess-describe', group: '$smart' },
      );

      if (response.isError) {
        throw new Error(`Unexpected execute_code error: ${response.content[0].text}`);
      }
      const body = JSON.parse(response.content[0].text);

      // Progressive disclosure: the search hit carries no schema.
      expect(body.value.hit.name).toBe('github-list_issues');
      expect(body.value.hit.inputSchema).toBeUndefined();

      expect(body.value.described).toEqual({
        name: 'github-list_issues',
        description: 'List repository issues',
        inputSchema: {
          type: 'object',
          properties: { owner: { type: 'string' }, repo: { type: 'string' } },
          required: ['owner', 'repo'],
        },
        annotations: { readOnlyHint: true },
        signature:
          'await tools.call("github-list_issues", args: { owner: string; repo: string }): Promise<unknown>',
      });
      expect(JSON.stringify(body.value.described)).not.toContain('apiToken');

      // Policy denial, out-of-scope and missing tools must be indistinguishable: same kind and
      // same message, so a script cannot probe which tools exist behind a policy.
      const rejectedFor = (name: string) => ({
        name: 'unknown_tool',
        message: `Tool '${name}' not found or not available`,
      });
      expect(body.value.rejected).toEqual({
        'vault-read_secret': rejectedFor('vault-read_secret'),
        'github-admin_only': rejectedFor('github-admin_only'),
        'github-nope': rejectedFor('github-nope'),
      });

      expect(body.value.args).toEqual({ owner: 'owner-value', repo: 'repo-value' });
      expect(body.value.issues).toEqual([{ number: 7, title: 'Bug' }]);
      expect(upstreamCalls).toEqual([
        { name: 'list_issues', arguments: { owner: 'owner-value', repo: 'repo-value' } },
      ]);

      expect(body.toolCalls.map((c: any) => [c.name, c.ok])).toEqual([
        ['search_tools', true],
        ['describe_tool', true],
        ['describe_tool', false],
        ['describe_tool', false],
        ['describe_tool', false],
        ['github-list_issues', true],
      ]);
    });

    it('describes tools in execute_code_read without loosening the read-only call check', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue({
        ...enabledSmartRoutingConfig(),
        progressiveDisclosure: true,
      });
      const upstreamCalls: Array<{ name: string; arguments: unknown }> = [];
      const handlers = buildHandlers(upstreamCalls);

      const response = await handlers.handleCallToolRequestImpl(
        {
          params: {
            name: 'execute_code_read',
            arguments: {
              code: `
                const described = await tools.describe("github-delete_repo");
                let refused = "";
                try {
                  await tools.call("github-delete_repo", { repo: "x" });
                } catch (e) {
                  refused = e.name;
                }
                return { annotations: described.annotations, signature: described.signature, refused };
              `,
            },
          },
        },
        { sessionId: 'sess-describe-read', group: '$smart' },
      );

      if (response.isError) {
        throw new Error(`Unexpected execute_code_read error: ${response.content[0].text}`);
      }
      const body = JSON.parse(response.content[0].text);
      expect(body.value).toEqual({
        annotations: { destructiveHint: true },
        signature:
          'await tools.call("github-delete_repo", args?: { repo?: string }): Promise<unknown>',
        refused: 'readonly_violation',
      });
      expect(upstreamCalls).toEqual([]);
    });

    it('reports an uncaught describe failure as unknown_tool and refuses hub built-ins', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue(enabledSmartRoutingConfig());
      const handlers = buildHandlers([]);

      const uncaught = await handlers.handleCallToolRequestImpl(
        {
          params: {
            name: 'execute_code',
            arguments: { code: 'return await tools.describe("vault-read_secret");' },
          },
        },
        { sessionId: 'sess-describe-err', group: '$smart' },
      );
      expect(uncaught.isError).toBe(true);
      const uncaughtBody = JSON.parse(uncaught.content[0].text);
      expect(uncaughtBody.error.kind).toBe('unknown_tool');
      expect(uncaughtBody.toolCalls).toEqual([
        expect.objectContaining({ name: 'describe_tool', ok: false }),
      ]);

      const describeTool = jest.fn(async () => ({}));
      const builtin = await handleExecuteCodeRequest(
        {
          code: `
            const out = [];
            for (const name of ["call_tool", "describe_tool", "mcphub_file_upload", ""]) {
              try { await tools.describe(name); } catch (e) { out.push(e.name); }
            }
            return out;
          `,
          readOnly: false,
        },
        {
          searchTools: async () => ({}),
          callTool: async () => ({}),
          describeTool,
          resolveToolMetadata: async () => undefined,
        },
      );
      expect(JSON.parse(builtin.content[0].text).value).toEqual([
        'unauthorized',
        'unauthorized',
        'unauthorized',
        'runtime_error',
      ]);
      expect(describeTool).not.toHaveBeenCalled();
    });
  });
});
