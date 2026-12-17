import {
  OMITTED_TTL_FALLBACK_MS,
  remainingListTtl,
  preserveListFreshness,
} from '../../src/utils/listFreshness.js';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import { LegacyMcpClient } from '../../src/clients/legacyMcpClient.js';
import { LEGACY_PROTOCOL_VERSIONS } from '../../src/utils/mcpProtocol.js';
import { ResilientJsonSchemaValidator } from '../../src/utils/jsonSchemaValidator.js';
import { revalidateUpstreamList } from '../../src/services/upstreamListRefresh.js';

describe('SDK v2 with legacy protocol behavior', () => {
  let server: Server;
  let client: LegacyMcpClient;
  const listTools = jest.fn();
  const callTool = jest.fn();
  const requests: string[] = [];

  beforeEach(async () => {
    requests.length = 0;
    listTools.mockReset().mockResolvedValue({
      tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
    });
    callTool.mockReset().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    server = new Server(
      { name: 'legacy-upstream', version: '1' },
      {
        supportedProtocolVersions: LEGACY_PROTOCOL_VERSIONS,
        capabilities: { tools: { listChanged: true }, prompts: {}, resources: {} },
      },
    );
    server.setRequestHandler('tools/list', listTools);
    server.setRequestHandler('tools/call', callTool);
    server.setRequestHandler('prompts/list', async () => ({ prompts: [] }));
    server.setRequestHandler('resources/list', async () => ({ resources: [] }));
    server.setRequestHandler('resources/templates/list', async () => ({
      resourceTemplates: [],
    }));
    client = new LegacyMcpClient(
      { name: 'mcphub', version: '1' },
      {
        jsonSchemaValidator: new ResilientJsonSchemaValidator(),
        listChanged: { tools: { debounceMs: 0, onChanged: jest.fn() } },
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const onmessage = serverTransport.onmessage!;
    serverTransport.onmessage = (message, extra) => {
      if ('method' in message) requests.push(message.method);
      onmessage(message, extra);
    };
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it('does not certify an obsolete discovery response that finishes after a newer refresh', async () => {
    let finish!: (result: { tools: []; ttlMs: number }) => void;
    listTools.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    listTools.mockResolvedValue({ tools: [], ttlMs: 60000 });
    const pending = client.listTools({});
    for (let i = 0; i < 100 && !finish; i++) await Promise.resolve();
    expect(finish).toBeDefined();
    const newest = await client.listTools({});
    finish({ tools: [], ttlMs: 60000 });
    const obsolete = await pending;
    const now = performance.now();
    expect(remainingListTtl([obsolete.tools], now, now)).toBe(0);
    expect(remainingListTtl([newest.tools], now, now)).toBe(5000);
  });

  it('tracks all four list envelopes and refuses cyclic pagination', async () => {
    listTools.mockResolvedValue({ tools: [], ttlMs: 60000 });
    server.setRequestHandler('prompts/list', async () => ({ prompts: [], ttlMs: 60000 }));
    server.setRequestHandler('resources/list', async () => ({ resources: [], ttlMs: 60000 }));
    server.setRequestHandler('resources/templates/list', async () => ({
      resourceTemplates: [],
      ttlMs: 60000,
    }));
    const snapshots = [
      (await client.listTools({})).tools,
      (await client.listPrompts({})).prompts,
      (await client.listResources({})).resources,
      (await client.listResourceTemplates({})).resourceTemplates,
    ];
    const now = performance.now();
    expect(remainingListTtl(snapshots, now, now)).toBe(5000);
    listTools.mockResolvedValue({ tools: [], ttlMs: 60000, nextCursor: 'more' });
    await expect(client.listTools({})).rejects.toThrow('Invalid tools pagination');
  });

  it('revokes discovery freshness while a list-change refresh is still running', async () => {
    listTools.mockResolvedValue({ tools: [], ttlMs: 60000 });
    const { tools } = await client.listTools({});
    const normalized = preserveListFreshness(tools, [...tools]);
    let finish!: (result: { tools: []; ttlMs: number }) => void;
    listTools.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await server.sendToolListChanged();
    for (let i = 0; i < 100 && !finish; i++) await Promise.resolve();
    expect(finish).toBeDefined();
    const now = performance.now();
    expect(remainingListTtl([normalized], now, now)).toBe(0);
    finish({ tools: [], ttlMs: 60000 });
  });

  it('captures real discovery envelopes and invalidates normalized snapshots on refresh and close', async () => {
    listTools.mockResolvedValue({
      tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
      ttlMs: 60000,
    });
    const result = await client.listTools({});
    const normalized = preserveListFreshness(result.tools, [...result.tools]);
    const now = performance.now();
    expect(remainingListTtl([normalized], now, now)).toBe(5000);
    listTools.mockRejectedValueOnce(new Error('refresh failed'));
    await expect(client.listTools({})).rejects.toThrow('refresh failed');
    expect(remainingListTtl([normalized], now, performance.now())).toBe(0);
    const fresh = await client.listTools({});
    await client.close();
    expect(remainingListTtl([fresh.tools], now, performance.now())).toBe(0);
  });

  it.each([
    ['tools/list', 'tools', (entry: LegacyMcpClient) => entry.listTools({})],
    ['prompts/list', 'prompts', (entry: LegacyMcpClient) => entry.listPrompts({})],
    ['resources/list', 'resources', (entry: LegacyMcpClient) => entry.listResources({})],
    [
      'resources/templates/list',
      'resourceTemplates',
      (entry: LegacyMcpClient) => entry.listResourceTemplates({}),
    ],
  ] as const)(
    'reads every page of %s, including empty intermediate pages',
    async (method, field, list) => {
      const cursors: unknown[] = [];
      const tool = {
        name: 'last-page',
        ...(field === 'tools' ? { inputSchema: { type: 'object' } } : {}),
        ...(field === 'resources' ? { uri: 'test://last-page' } : {}),
        ...(field === 'resourceTemplates' ? { uriTemplate: 'test://{name}' } : {}),
      };
      server.setRequestHandler(method, async (request) => {
        const cursor = request.params?.cursor;
        cursors.push(cursor);
        if (!cursor) return { [field]: [tool], nextCursor: 'page-2', ttlMs: 60000 };
        if (cursor === 'page-2') return { [field]: [], nextCursor: 'page-3' };
        return { [field]: [tool] };
      });
      const result = await list(client);
      expect(result).toMatchObject({ [field]: [tool, tool] });
      expect(result.nextCursor).toBeUndefined();
      expect(cursors).toEqual([undefined, 'page-2', 'page-3']);
      const now = performance.now();
      expect(
        remainingListTtl([(result as Record<string, unknown>)[field] as object], now, now),
      ).toBe(0);
    },
  );

  it('rejects excessive pagination instead of publishing a truncated list', async () => {
    let page = 0;
    listTools.mockImplementation(async () => ({ tools: [], nextCursor: String(++page) }));
    await expect(client.listTools()).rejects.toThrow('Invalid tools pagination');
    expect(listTools).toHaveBeenCalledTimes(101);
  });

  it('preserves request options and rejects a failed later page', async () => {
    const failure = new Error('page failed');
    const request = jest.spyOn(client, 'request');
    listTools.mockResolvedValueOnce({ tools: [], nextCursor: 'page-2' });
    listTools.mockRejectedValueOnce(failure);
    const options = { timeout: 1234, signal: new AbortController().signal };
    await expect(client.listTools({ cursor: 'start' }, options)).rejects.toThrow('page failed');
    expect(request).toHaveBeenNthCalledWith(
      1,
      { method: 'tools/list', params: { cursor: 'start' } },
      options,
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      { method: 'tools/list', params: { cursor: 'page-2' } },
      options,
    );
    request.mockRestore();
  });

  it('keeps initialize/initialized and unpaginated discovery for every list method', async () => {
    expect(requests).toEqual(['initialize', 'notifications/initialized']);
    expect(client.getProtocolEra()).toBe('legacy');
    expect((await client.listTools({})).nextCursor).toBeUndefined();
    expect((await client.listPrompts({})).nextCursor).toBeUndefined();
    expect((await client.listResources({})).nextCursor).toBeUndefined();
    expect((await client.listResourceTemplates({})).nextCursor).toBeUndefined();
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'prompts/list',
      'resources/list',
      'resources/templates/list',
    ]);
  });

  it('retains output validation for tools discovered on later pages', async () => {
    listTools.mockResolvedValue({
      tools: [
        {
          name: 'echo',
          inputSchema: { type: 'object' },
          outputSchema: {
            type: 'object',
            properties: { value: { type: 'number' } },
            required: ['value'],
          },
        },
      ],
    });
    listTools.mockResolvedValueOnce({ tools: [], nextCursor: 'page-2' });
    await client.listTools();
    callTool.mockResolvedValue({ content: [], structuredContent: { value: 'invalid' } });
    await expect(client.callTool({ name: 'echo' })).rejects.toMatchObject({ code: -32602 });
    callTool.mockResolvedValue({ content: [], structuredContent: { value: 42 } });
    await expect(client.callTool({ name: 'echo' })).resolves.toMatchObject({
      structuredContent: { value: 42 },
    });
    expect(listTools).toHaveBeenCalledTimes(2);
  });

  it('continues calling tools whose output schema cannot compile', async () => {
    listTools.mockResolvedValue({
      tools: [
        {
          name: 'echo',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object', properties: { value: { $ref: '#/$defs/Missing' } } },
        },
      ],
    });
    await client.listTools();
    callTool.mockResolvedValue({ content: [], structuredContent: { value: 42 } });
    await expect(client.callTool({ name: 'echo' })).resolves.toMatchObject({
      structuredContent: { value: 42 },
    });
  });
});

describe('opt-in modern upstream negotiation', () => {
  it('probes in auto mode and falls back to the legacy preference list', async () => {
    const server = new Server(
      { name: 'modern', version: '1' },
      {
        supportedProtocolVersions: ['2026-07-28', ...LEGACY_PROTOCOL_VERSIONS],
        capabilities: { tools: {} },
      },
    );
    server.setRequestHandler('tools/list', async () => ({ tools: [], ttlMs: 1000 }));
    const client = new LegacyMcpClient(
      { name: 'hub', version: '1' },
      {
        versionNegotiation: { mode: 'auto' },
      },
    );
    const [upstream, downstream] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(downstream);
      const methods: string[] = [];
      const receive = downstream.onmessage!;
      downstream.onmessage = (message, extra) => {
        if ('method' in message) methods.push(message.method);
        receive(message, extra);
      };
      await client.connect(upstream);
      expect(methods).toContain('server/discover');
      expect(client.getProtocolEra()).toBe('legacy');
      expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
      await expect(client.listTools()).resolves.toMatchObject({ tools: [] });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('modern 2026-07-28 omitted cache hints', () => {
  const connectModernStub = async (
    responder: (method: string, params: Record<string, unknown> | undefined) => unknown,
  ) => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.onmessage = (message) => {
      if (!('method' in message) || !('id' in message) || message.id === undefined) return;
      if (message.method === 'server/discover') {
        void serverTransport.send({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            supportedVersions: ['2026-07-28'],
            capabilities: { tools: {}, prompts: {}, resources: {} },
          },
        });
        return;
      }
      const result = responder(
        message.method,
        message.params as Record<string, unknown> | undefined,
      );
      void serverTransport.send({ jsonrpc: '2.0', id: message.id, result: result as any });
    };
    await serverTransport.start();
    const client = new LegacyMcpClient(
      { name: 'hub', version: '1' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(clientTransport);
    expect(client.getProtocolEra()).toBe('modern');
    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    return { client, serverTransport };
  };

  it('defaults omitted ttlMs and cacheScope to 0 and private on all 2026-07-28 cacheable results', async () => {
    const { client, serverTransport } = await connectModernStub((method, params) => {
      switch (method) {
        case 'tools/list':
          return {
            resultType: 'complete',
            tools: [{ name: 'list_models', inputSchema: { type: 'object' } }],
          };
        case 'prompts/list':
          return {
            resultType: 'complete',
            prompts: [{ name: 'triage' }],
          };
        case 'resources/list':
          return {
            resultType: 'complete',
            resources: [
              { uri: 'ollaya://models', name: 'models', mimeType: 'application/json' },
            ],
          };
        case 'resources/templates/list':
          return {
            resultType: 'complete',
            resourceTemplates: [{ uriTemplate: 'ollaya://presets/{name}', name: 'preset' }],
          };
        case 'resources/read':
          return {
            resultType: 'complete',
            contents: [{ uri: String(params?.uri), text: '{"models":[]}' }],
          };
        default:
          throw new Error(`Unexpected method: ${method}`);
      }
    });

    try {
      const tools = await client.listTools({});
      expect(tools).toMatchObject({
        ttlMs: 0,
        cacheScope: 'private',
        tools: [{ name: 'list_models' }],
      });
      const prompts = await client.listPrompts({});
      expect(prompts).toMatchObject({
        ttlMs: 0,
        cacheScope: 'private',
        prompts: [{ name: 'triage' }],
      });
      const resources = await client.listResources({});
      expect(resources).toMatchObject({
        ttlMs: 0,
        cacheScope: 'private',
        resources: [{ uri: 'ollaya://models', name: 'models' }],
      });
      const templates = await client.listResourceTemplates({});
      expect(templates).toMatchObject({
        ttlMs: 0,
        cacheScope: 'private',
        resourceTemplates: [{ uriTemplate: 'ollaya://presets/{name}' }],
      });
      const read = await client.readResource({ uri: 'ollaya://models' });
      expect(read).toMatchObject({
        ttlMs: 0,
        cacheScope: 'private',
        contents: [{ uri: 'ollaya://models', text: '{"models":[]}' }],
      });

      const now = performance.now();
      const remaining = remainingListTtl(
        [tools.tools, prompts.prompts, resources.resources, templates.resourceTemplates],
        now,
        now,
      );
      expect(remaining).toBeGreaterThan(0);
      expect(remaining).toBeLessThanOrEqual(OMITTED_TTL_FALLBACK_MS);
    } finally {
      await client.close();
      await serverTransport.close();
    }
  });

  it('reuses omitted-ttl lists within the fallback window while explicit zero stays stale', async () => {
    let listCalls = 0;
    let ttl: number | undefined;
    const { client, serverTransport } = await connectModernStub((method) => {
      if (method !== 'tools/list') throw new Error(`Unexpected method: ${method}`);
      listCalls += 1;
      return {
        resultType: 'complete',
        tools: [{ name: `tool-${listCalls}`, inputSchema: { type: 'object' } }],
        ...(ttl === undefined ? {} : { ttlMs: ttl }),
      };
    });

    let latest: Awaited<ReturnType<LegacyMcpClient['listTools']>> | undefined;
    const refreshTools = async () => {
      await revalidateUpstreamList(client, 'tools', async () => {
        latest = await client.listTools({});
      });
      return latest!;
    };
    let now = performance.now();
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);

    try {
      const first = await refreshTools();
      const second = await refreshTools();
      expect(listCalls).toBe(1);
      expect(second).toMatchObject({
        ttlMs: 0,
        cacheScope: 'private',
        tools: [{ name: 'tool-1' }],
      });
      expect(second.tools).toEqual(first.tools);
      expect(remainingListTtl([first.tools], now, now)).toBeGreaterThan(0);

      now += OMITTED_TTL_FALLBACK_MS + 1;
      const third = await refreshTools();
      expect(listCalls).toBe(2);
      expect(third.tools).toEqual([expect.objectContaining({ name: 'tool-2' })]);

      ttl = 0;
      now += OMITTED_TTL_FALLBACK_MS + 1;
      const beforeExplicitZero = listCalls;
      await refreshTools();
      const stale = await refreshTools();
      expect(listCalls - beforeExplicitZero).toBe(2);
      expect(remainingListTtl([stale.tools], now, now)).toBe(0);
    } finally {
      clock.mockRestore();
      await client.close();
      await serverTransport.close();
    }
  });

  it('keeps multi-page omitted-ttl lists immediately stale', async () => {
    let listCalls = 0;
    const { client, serverTransport } = await connectModernStub((method, params) => {
      if (method !== 'tools/list') throw new Error(`Unexpected method: ${method}`);
      listCalls += 1;
      if (!params?.cursor) {
        return {
          resultType: 'complete',
          tools: [{ name: 'page-1', inputSchema: { type: 'object' } }],
          nextCursor: 'page-2',
        };
      }
      return {
        resultType: 'complete',
        tools: [{ name: 'page-2', inputSchema: { type: 'object' } }],
      };
    });

    try {
      let latest: Awaited<ReturnType<LegacyMcpClient['listTools']>> | undefined;
      const refreshTools = async () => {
        await revalidateUpstreamList(client, 'tools', async () => {
          latest = await client.listTools({});
        });
        return latest!;
      };
      const first = await refreshTools();
      const now = performance.now();
      expect(remainingListTtl([first.tools], now, now)).toBe(0);
      await refreshTools();
      expect(listCalls).toBe(4);
      expect(latest!.tools).toEqual([
        expect.objectContaining({ name: 'page-1' }),
        expect.objectContaining({ name: 'page-2' }),
      ]);
    } finally {
      await client.close();
      await serverTransport.close();
    }
  });

  it('keeps omitted-ttl freshness per client and retries after a failed refresh', async () => {
    let listCalls = 0;
    let failNext = false;
    const responder = (method: string) => {
      if (method !== 'tools/list') throw new Error(`Unexpected method: ${method}`);
      listCalls += 1;
      if (failNext) {
        failNext = false;
        return {
          resultType: 'complete',
          ttlMs: -1,
          cacheScope: 'private',
          tools: [],
        };
      }
      return {
        resultType: 'complete',
        tools: [{ name: `tool-${listCalls}`, inputSchema: { type: 'object' } }],
      };
    };
    const first = await connectModernStub(responder);
    const second = await connectModernStub(responder);

    try {
      let firstLatest: Awaited<ReturnType<LegacyMcpClient['listTools']>> | undefined;
      let secondLatest: Awaited<ReturnType<LegacyMcpClient['listTools']>> | undefined;
      const refreshFirst = async () => {
        await revalidateUpstreamList(first.client, 'tools', async () => {
          firstLatest = await first.client.listTools({});
        });
        return firstLatest!;
      };
      const refreshSecond = async () => {
        await revalidateUpstreamList(second.client, 'tools', async () => {
          secondLatest = await second.client.listTools({});
        });
        return secondLatest!;
      };
      const a1 = await refreshFirst();
      const a2 = await refreshFirst();
      expect(listCalls).toBe(1);
      expect(a2.tools).toEqual(a1.tools);

      const b1 = await refreshSecond();
      expect(listCalls).toBe(2);
      expect(b1.tools).toEqual([expect.objectContaining({ name: 'tool-2' })]);

      const clock = jest
        .spyOn(performance, 'now')
        .mockReturnValue(performance.now() + OMITTED_TTL_FALLBACK_MS + 1);
      failNext = true;
      await expect(refreshFirst()).rejects.toMatchObject({
        name: 'SdkError',
        code: 'INVALID_RESULT',
      });
      const retried = await refreshFirst();
      clock.mockRestore();
      expect(listCalls).toBe(4);
      expect(retried.tools).toEqual([expect.objectContaining({ name: 'tool-4' })]);
    } finally {
      await first.client.close();
      await second.client.close();
      await first.serverTransport.close();
      await second.serverTransport.close();
    }
  });

  it('preserves a supplied cache hint when only the other hint is omitted', async () => {
    const { client, serverTransport } = await connectModernStub((method) => {
      if (method === 'resources/list') {
        return {
          resultType: 'complete',
          ttlMs: 30000,
          resources: [{ uri: 'test://a', name: 'a' }],
        };
      }
      if (method === 'prompts/list') {
        return {
          resultType: 'complete',
          cacheScope: 'public',
          prompts: [{ name: 'p' }],
        };
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    try {
      const resources = await client.listResources({});
      expect(resources).toMatchObject({ ttlMs: 30000, cacheScope: 'private' });
      const prompts = await client.listPrompts({});
      expect(prompts).toMatchObject({ ttlMs: 0, cacheScope: 'public' });
    } finally {
      await client.close();
      await serverTransport.close();
    }
  });

  it('still rejects malformed ttlMs/cacheScope values and missing resultType on 2026-07-28', async () => {
    let nextPayload: Record<string, unknown> = {};
    const { client, serverTransport } = await connectModernStub(() => nextPayload);

    try {
      for (const badPayload of [
        { resultType: 'complete', ttlMs: -1, cacheScope: 'private', resources: [] },
        { resultType: 'complete', ttlMs: null, cacheScope: 'private', resources: [] },
        { resultType: 'complete', ttlMs: 0, cacheScope: 'bogus', resources: [] },
        { resultType: 'complete', ttlMs: 0, cacheScope: null, resources: [] },
        { ttlMs: 0, cacheScope: 'private', resources: [] },
      ]) {
        nextPayload = badPayload;
        await expect(client.listResources({})).rejects.toMatchObject({
          name: 'SdkError',
          code: 'INVALID_RESULT',
        });
      }
    } finally {
      await client.close();
      await serverTransport.close();
    }
  });
});
