import type { ServerInfo, Tool } from '../../src/types/index.js';
import type { DetailedVectorToolSearchHit } from '../../src/services/vectorSearchService.js';

const mockLegacy = jest.fn();
const mockDetailed = jest.fn();
const mockSettings = jest.fn();
const mockGroups = jest.fn();
const mockPolicy = jest.fn();
const mockEmbed = jest.fn();
const mockSql = jest.fn();
const mockFindAll = jest.fn(async () => []);

jest.mock('../../src/db/index.js', () => ({
  getRepositoryFactory: () => () => ({ searchSimilarWithStatus: mockSql }),
}));
jest.mock('../../src/db/connection.js', () => ({}));
jest.mock('../../src/services/googleCloudEmbeddingService.js', () => ({
  generateGoogleCloudEmbedding: mockEmbed,
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  searchToolsByVector: mockLegacy,
  searchToolsByVectorDetailed: mockDetailed,
}));
jest.mock('../../src/utils/smartRouting.js', () => ({
  getSmartRoutingConfig: mockSettings,
  persistedEmbeddingModel: () => 'model',
}));
jest.mock('../../src/services/groupService.js', () => ({
  getGroupServerExposedName: (config: { alias?: string; name: string }) => config.alias || config.name,
  getServerConfigsInGroup: mockGroups,
  getServersInGroup: async () => (await mockGroups()).map(({ name }: ServerInfo) => name),
}));
jest.mock('../../src/services/toolPolicyService.js', () => ({ getToolPolicy: mockPolicy }));
jest.mock('../../src/services/sseService.js', () => ({ getGroup: () => '$smart/team' }));
jest.mock('../../src/dao/index.js', () => ({
  getServerDao: () => ({ findAll: mockFindAll, findById: async () => null }),
  getGroupDao: () => ({ findByName: async () => ({ id: 'team' }) }),
}));
const mockSeparator = '::';
jest.mock('../../src/config/index.js', () => ({ getNameSeparator: () => mockSeparator }));

import * as hybrid from '../../src/services/hybridSearch.js';
import * as toolConfig from '../../src/utils/toolConfig.js';
import { logger } from '../../src/utils/logger.js';
import {
  handleDescribeToolRequest,
  handleSearchToolsRequest,
  initSmartRoutingService,
  type SearchToolsOptions,
} from '../../src/services/smartRoutingService.js';

const runtime = (name: string, names: string[]): ServerInfo => ({
  name,
  status: 'connected',
  enabled: true,
  config: {},
  error: null,
  tools: names.map((tool) => ({
    name: `${name}${mockSeparator}${tool}`,
    description: '',
    inputSchema: { type: 'object', properties: {} },
  })),
  prompts: [],
  resources: [],
  createTime: 0,
});

const hit = (toolName: string, sqlRank = 0, similarity = 0.7, serverName = 'stock'): DetailedVectorToolSearchHit => ({
  serverName,
  toolName: `${serverName}${mockSeparator}${toolName}`,
  sqlRank,
  similarity,
  toolSimilarity: similarity,
  description: 'stored description',
  inputSchema: {},
  searchableText: 'stored private text',
});

const ok = (...results: DetailedVectorToolSearchHit[]) => ({ status: 'ok', results });
const read = (result: { content: { text: string }[] }) => JSON.parse(result.content[0].text);
const search = async (query: string, limit = 10, options?: SearchToolsOptions) =>
  read(await handleSearchToolsRequest(query, limit, 'session', '$smart/team', options));

describe('hybrid search in Smart Routing', () => {
  let stock: ServerInfo;
  let servers: ServerInfo[];
  const score = jest.spyOn(hybrid, 'scoreLexicalDocuments');
  const fuse = jest.spyOn(hybrid, 'fuseHybridCandidates');
  const lookup = jest.spyOn(toolConfig, 'findToolConfig');
  const hide = jest.spyOn(toolConfig, 'applyHiddenParams');
  const log = jest.spyOn(logger, 'log').mockImplementation(() => {});
  const docs = () => score.mock.lastCall![1];
  const metrics = () => log.mock.lastCall![1];
  const lexicalHits = () => score.mock.results[score.mock.results.length - 1].value.hits;

  beforeEach(() => {
    jest.clearAllMocks();
    stock = runtime('stock', ['list', 'getBuildStatus', 'search_documents']);
    servers = [stock];
    mockSettings.mockResolvedValue({ hybridSearchEnabled: true });
    mockGroups.mockResolvedValue([{ name: 'stock', tools: 'all' }]);
    mockPolicy.mockResolvedValue({ active: false, authorize: () => ({ decision: 'allow' }) });
    mockLegacy.mockResolvedValue([hit('list')]);
    mockDetailed.mockResolvedValue(ok());
    initSmartRoutingService(
      () => servers,
      async (_server, tools) => tools.filter((tool) => tool.enabled !== false),
      async (_group, server, tools, config) => {
        const allowed = config?.tools;
        return Array.isArray(allowed)
          ? tools.filter((tool) => allowed.includes(tool.name.slice(server.length + mockSeparator.length)))
          : tools;
      },
    );
  });
  afterAll(() => jest.restoreAllMocks());

  it('uses V0 by default and ignores experiment options smuggled into public input', async () => {
    mockSettings.mockResolvedValue({});
    const options = { servers: ['stock'], hybridExperiment: { mode: 'union' } };
    const original = await search('stock::getBuildStatus', 10, options);
    mockSettings.mockResolvedValue({ hybridSearchEnabled: false, similarityThreshold: 0.4 });
    const withThreshold = await search('stock::getBuildStatus', 10, options);
    expect(withThreshold.tools).toEqual(original.tools);
    expect(mockLegacy).toHaveBeenNthCalledWith(1, 'stock::getBuildStatus', 10, 0.2, ['stock']);
    expect(mockLegacy).toHaveBeenNthCalledWith(2, 'stock::getBuildStatus', 10, 0.4, ['stock']);
    expect(mockLegacy).toHaveBeenCalledTimes(2);
    expect(mockDetailed).not.toHaveBeenCalled();
    expect(score).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
    expect(Object.keys(original.tools[0]).sort()).toEqual(['description', 'inputSchema', 'name', 'score', 'serverName']);
    mockSettings.mockResolvedValue({ hybridSearchEnabled: true });
    expect((await search('stock::getBuildStatus', 10, options)).tools).toEqual([]);
  });

  it('uses one embedding and one pair of SQL queries to restore the pre-blend window', async () => {
    const service = jest.requireActual<typeof import('../../src/services/vectorSearchService.js')>(
      '../../src/services/vectorSearchService.js',
    );
    mockDetailed.mockImplementationOnce(service.searchToolsByVectorDetailed);
    mockSettings.mockResolvedValue({
      hybridSearchEnabled: true, embeddingProvider: 'google_gemini', embeddingModel: 'test',
    });
    servers.push(runtime('billing', ['pay']));
    mockGroups.mockResolvedValue([{ name: 'stock' }, { name: 'billing' }]);
    mockEmbed.mockResolvedValue([0.1, 0.2]);
    mockSql.mockResolvedValueOnce({ status: 'ok', results: [
      { embedding: { metadata: { serverName: 'stock', toolName: 'stock::list' } }, similarity: 0.5 },
      { embedding: { metadata: { serverName: 'billing', toolName: 'billing::pay' } }, similarity: 0.49 },
    ] }).mockResolvedValueOnce({ status: 'ok', results: [
      { embedding: { content_id: 'billing' }, similarity: 1 },
    ] });
    const result = await search('unrelated', 1);
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0]).toMatchObject({ name: 'stock::list', score: 0.5 });
    expect(mockEmbed).toHaveBeenCalledTimes(1);
    expect(mockSql).toHaveBeenCalledTimes(2);
    expect(mockDetailed).toHaveBeenCalledTimes(1);
    expect(mockLegacy).not.toHaveBeenCalled();
    expect(metrics()).toMatchObject({ vectorStatus: 'ok', fallbackReason: 'no_overlap' });
  });

  it('reranks a lexical hit inside W=30 while reporting the rounded raw cosine only', async () => {
    mockDetailed.mockResolvedValue(ok(hit('list', 0, 0.8), {
      ...hit('getBuildStatus', 14, 0.5), toolSimilarity: 0.4567,
    }));
    const result = await search('getBuildStatus');
    expect(mockDetailed).toHaveBeenCalledWith('getBuildStatus', 30, 0.2, ['stock']);
    expect(result.tools[0]).toMatchObject({ name: 'stock::getBuildStatus', score: 0.46 });
    expect(JSON.stringify(result)).not.toMatch(/matchSource|sqlRank|rrfScore|toolSimilarity/);
    expect(metrics()).toMatchObject({
      event: 'smart_routing_hybrid_search', mode: 'rerank', vectorStatus: 'ok',
      vectorCount: 2, lexicalDocCount: 3, lexicalHitCount: 1, fusedCount: 2, elapsedMs: expect.any(Number),
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/getBuildStatus|stock|stored private text|inputSchema/);
  });

  it('does not add a lexical-only exact name or rank duplicates and out-of-scope hits', async () => {
    mockDetailed.mockResolvedValue(ok(hit('list', 0, 0.9), hit('list', 1), hit('secret', 2, 0.65, 'other')));
    expect((await search('getBuildStatus')).tools).toHaveLength(1);
    const result = await search('list');
    expect(fuse).toHaveBeenCalledWith(expect.objectContaining({ vectorIds: ['stock:stock::list'] }));
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0]).toMatchObject({ name: 'stock::list', score: 0.9 });
  });

  it('skips lexical work when rerank has no in-scope vector hits', async () => {
    mockDetailed.mockResolvedValue(ok(hit('secret', 0, 0.7, 'other')));
    expect((await search('getBuildStatus')).tools).toEqual([]);
    expect(score).not.toHaveBeenCalled();
    expect(metrics()).toMatchObject({ lexicalDocCount: 0, fallbackReason: 'no_overlap' });
  });

  it('preserves explicit empty description override even when hybrid search is disabled', async () => {
    stock.tools[0].description = 'obsoleteword';
    stock.config = { tools: { list: { enabled: true, description: '' } } };
    mockSettings.mockResolvedValue({ hybridSearchEnabled: false });
    mockLegacy.mockResolvedValue([hit('list')]);
    const result = await search('list');
    expect(mockLegacy).toHaveBeenCalledTimes(1);
    expect(mockDetailed).not.toHaveBeenCalled();
    expect(result.tools[0].description).toBe('');
  });

  it('excludes connected personal-credential and personal-route servers with empty tool lists (#2016)', async () => {
    const personal: ServerInfo = {
      ...runtime('personal-srv', []),
      status: 'connected',
      config: { credentialTemplate: [{ target: 'headers', name: 'X-Key' }] },
    };
    const personalRoute: ServerInfo = {
      ...runtime('personal-route', []),
      status: 'connected',
      config: {
        type: 'route',
        route: { primary: 'personal-srv', members: { a: 'personal-srv' } },
      },
    };
    servers = [personal, personalRoute];
    mockGroups.mockResolvedValue([{ name: 'personal-srv' }, { name: 'personal-route' }]);
    mockDetailed.mockResolvedValue(ok(
      hit('other_user_tool', 0, 0.9, 'personal-srv'),
      hit('other_route_tool', 1, 0.9, 'personal-route'),
    ));
    expect((await search('other_user_tool')).tools).toEqual([]);
    expect(mockDetailed).not.toHaveBeenCalled();

    // Disconnected idle on-demand personal server keeps stored-hit fallback behavior.
    personal.status = 'disconnected';
    personal.config = { ...personal.config, startOnDemand: true };
    servers = [personal];
    mockGroups.mockResolvedValue([{ name: 'personal-srv' }]);
    mockDetailed.mockResolvedValue(ok(hit('cached_tool', 0, 0.8, 'personal-srv')));
    const idleResult = await search('cached_tool');
    expect(idleResult.tools.map((tool: Tool) => tool.name)).toEqual(['personal-srv::cached_tool']);

    // Connected non-personal server with empty tool list keeps existing fallback behavior.
    const regularEmpty: ServerInfo = { ...runtime('regular-empty', []), status: 'connected' };
    servers = [regularEmpty];
    mockGroups.mockResolvedValue([{ name: 'regular-empty' }]);
    mockDetailed.mockResolvedValue(ok(hit('stored_tool', 0, 0.8, 'regular-empty')));
    const regularResult = await search('stored_tool');
    expect(regularResult.tools.map((tool: Tool) => tool.name)).toEqual(['regular-empty::stored_tool']);
  });

  it('rejects degraded placeholder scores when an explicit similarityThreshold is configured in hybrid mode', async () => {
    for (const similarityThreshold of [0, 0.9]) {
      mockSettings.mockResolvedValue({ hybridSearchEnabled: true, similarityThreshold });
      mockDetailed.mockResolvedValue({ status: 'degraded', results: [hit('list', 0, 0.5)] });
      expect((await search('stock::list')).tools).toEqual([]);
    }

    mockSettings.mockResolvedValue({ hybridSearchEnabled: true, similarityThreshold: 0.4 });
    mockDetailed.mockResolvedValue(ok(
      { ...hit('getBuildStatus', 0, 0.99), toolSimilarity: 0.4 },
      { ...hit('search_documents', 1, 0.95), toolSimilarity: Number.NaN },
      hit('list', 2, 0.5),
    ));
    const filtered = await search('stock::getBuildStatus');
    expect(filtered.tools).toHaveLength(1);
    expect(filtered.tools[0]).toMatchObject({ name: 'stock::list', score: 0.5 });

    // Mixed degraded + ok branches must keep the healthy branch without returning degraded placeholder rows.
    const idle = runtime('idle', []);
    idle.config = { startOnDemand: true, tags: ['ops'] };
    idle.status = 'disconnected';
    stock.config = { tools: { list: { enabled: true, tags: ['ops'] } } };
    servers = [stock, idle];
    mockGroups.mockResolvedValue([{ name: 'stock' }, { name: 'idle' }]);
    mockSettings.mockResolvedValue({ hybridSearchEnabled: true, similarityThreshold: 0 });
    mockDetailed
      .mockResolvedValueOnce({ status: 'degraded', results: [hit('list', 0, 0.5)] })
      .mockResolvedValueOnce(ok(hit('cached', 0, 0.7, 'idle')));
    const mixed = await search('stock::list', 2, { tags: ['ops'] });
    expect(mixed.tools.map((tool: Tool) => tool.name)).toEqual(['idle::cached']);
    expect(metrics()).toMatchObject({ fallbackReason: 'vector_degraded' });
  });

  it('drops stale index rows on loaded servers in hybrid mode while keeping idle stored hits (#2016)', async () => {
    mockDetailed.mockResolvedValue(ok(
      hit('removed_tool', 0, 0.95),
      hit('list', 1, 0.6),
    ));
    const result = await search('list');
    expect(fuse).toHaveBeenCalledWith(expect.objectContaining({ vectorIds: ['stock:stock::list'] }));
    expect(result.tools.map((tool: Tool) => tool.name)).toEqual(['stock::list']);

    // Even when every loaded tool on a server is filtered out, stale rows must stay dropped.
    stock.config = { tools: { list: { enabled: false }, getBuildStatus: { enabled: false }, search_documents: { enabled: false } } };
    mockDetailed.mockResolvedValue(ok(hit('removed_tool', 0, 0.95)));
    expect((await search('removed_tool')).tools).toEqual([]);

    // Fallback path must also drop stale index rows for loaded servers.
    stock.config = {};
    mockDetailed.mockResolvedValue({ status: 'degraded', results: [hit('removed_tool', 0, 0.5), hit('list', 1, 0.5)] });
    const degraded = await search('list', 2);
    expect(degraded.tools.map((tool: Tool) => tool.name)).toEqual(['stock::list']);
    expect(metrics()).toMatchObject({ fallbackReason: 'vector_degraded' });
  });

  it('excludes route servers denied by resolveRoutes from vector scope and lexical catalog (#2030)', async () => {
    const allowedRoute: ServerInfo = {
      ...runtime('route-ok', ['fetch_order']),
      config: { type: 'route', route: { primary: 'stock', members: { a: 'stock' } } },
    };
    const deniedRoute: ServerInfo = {
      ...runtime('route-denied', ['secret_admin']),
      config: { type: 'route', route: { primary: 'private', members: { a: 'private' } } },
    };
    servers = [allowedRoute, deniedRoute];
    mockGroups.mockResolvedValue([{ name: 'route-ok' }, { name: 'route-denied' }]);
    const resolveRoutes = jest.fn(async (infos: ServerInfo[]) =>
      infos.filter((info) => info.name !== 'route-denied'),
    );
    initSmartRoutingService(
      () => servers,
      async (_server, tools) => tools,
      async (_group, _server, tools) => tools,
      resolveRoutes,
    );
    mockDetailed.mockResolvedValue(ok(
      hit('fetch_order', 0, 0.7, 'route-ok'),
      hit('secret_admin', 1, 0.99, 'route-denied'),
    ));
    const result = await search('secret_admin');
    expect(resolveRoutes).toHaveBeenCalled();
    expect(mockDetailed).toHaveBeenCalledWith('secret_admin', 30, 0.2, ['route-ok']);
    expect(docs().map((doc) => doc.id)).toEqual(['route-ok:route-ok::fetch_order']);
    expect(result.tools.map((tool: Tool) => tool.name)).toEqual(['route-ok::fetch_order']);
  });

  it('caps the expanded window and never admits an exact name without vector evidence', async () => {
    const result = await search('stock::getBuildStatus', 55);
    expect(result.tools).toEqual([]);
    expect(mockDetailed).toHaveBeenCalledWith('stock::getBuildStatus', 100, 0.2, ['stock']);
  });

  describe.each([
    { description: '', expected: '' },
    { description: undefined, expected: 'obsoleteword' },
  ])('description override $description', ({ description, expected }) => {
    beforeEach(() => {
      stock.tools[0].description = 'obsoleteword';
      stock.config = { tools: { list: { enabled: true, description } } };
    });

    it('indexes only the effective description', async () => {
      mockDetailed.mockResolvedValue(ok(hit('list')));
      await search('obsoleteword');
      expect(lexicalHits()).toHaveLength(expected ? 1 : 0);
      expect(docs()[0].description).toBe(expected);
    });

    it.each([false, true])('applies to search with progressiveDisclosure=%s', async (progressiveDisclosure) => {
      mockSettings.mockResolvedValue({ hybridSearchEnabled: true, progressiveDisclosure });
      mockDetailed.mockResolvedValue(ok(hit('list')));
      const result = await search('list');
      expect(result.tools[0].description).toBe(expected);
    });

    it('applies to describe_tool', async () => {
      const result = read(await handleDescribeToolRequest('stock::list', 'session', '$smart/team'));
      expect(result.tool.description).toBe(expected);
    });
  });

  it('reuses config lookups and hidden schemas only within the current request', async () => {
    stock.tools[0].inputSchema = { type: 'object', properties: { privateField: {} } };
    stock.config = { tools: { list: { enabled: true, hiddenParams: ['privateField'] } } };
    mockDetailed.mockResolvedValue(ok(hit('list')));
    expect((await search('stock::list')).tools[0].inputSchema.properties).toEqual({});
    expect(lookup).toHaveBeenCalledTimes(stock.tools.length);
    expect(hide).toHaveBeenCalledTimes(stock.tools.length);
    expect(mockFindAll).toHaveBeenCalledTimes(1);
    stock.config = {};
    expect((await search('stock::list')).tools[0].inputSchema.properties).toHaveProperty('privateField');
    expect(lookup).toHaveBeenCalledTimes(stock.tools.length * 2);
    expect(hide).toHaveBeenCalledTimes(stock.tools.length * 2);
    expect(mockFindAll).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['empty_query', '   '],
    ['budget_exceeded', 'x'.repeat(2001)],
    ['lexical_error', 'getBuildStatus'],
    ['no_overlap', 'search_documents'],
  ])('restores SQL top K without another search on %s', async (reason, query) => {
    mockDetailed.mockResolvedValue(ok(hit('getBuildStatus', 1, 0.9), hit('list', 0)));
    if (reason === 'lexical_error') score.mockImplementationOnce(() => { throw new Error('secret'); });
    const result = await search(query, 1);
    expect(result.tools[0].name).toBe('stock::list');
    expect(mockDetailed).toHaveBeenCalledTimes(1);
    expect(mockLegacy).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
    expect(metrics()).toMatchObject({ fallbackReason: reason });
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
  });

  it.each(['degraded', 'error'])('restores SQL top K without lexical work on %s', async (status) => {
    mockDetailed.mockResolvedValue({ status, results: status === 'error' ? [] : [hit('list', 1, 0.5), hit('search_documents', 0, 0.5)] });
    const result = await search('getBuildStatus', 1);
    expect(result.tools.map((tool: Tool) => tool.name)).toEqual(status === 'error' ? [] : ['stock::search_documents']);
    expect(mockDetailed).toHaveBeenCalledTimes(1);
    expect(mockLegacy).not.toHaveBeenCalled();
    expect(score).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
    expect(metrics()).toMatchObject({ fallbackReason: `vector_${status}` });
  });

  it.each([{ fullSchemaTopN: 0 }, { fullSchemaTopN: 1 }, { progressiveDisclosure: true }])(
    'preserves real scores and the public tool shape through %j', async (settings) => {
      mockSettings.mockResolvedValue({ ...settings, hybridSearchEnabled: true });
      mockDetailed.mockResolvedValue(ok(hit('list', 0, 0.8), hit('getBuildStatus', 1, 0.5)));
      const annotate = jest.fn((tool) => tool);
      const result = read(await handleSearchToolsRequest(
        'stock::getBuildStatus', 10, 'session', '$smart/team', annotate,
      ));
      expect(result.tools[0]).toMatchObject({ name: 'stock::getBuildStatus', score: 0.5 });
      expect(result.tools[0]).not.toHaveProperty('matchSource');
      expect(Boolean(result.tools[0].inputSchema)).toBe('fullSchemaTopN' in settings && settings.fullSchemaTopN === 1);
      expect(result.tools[1]).toMatchObject({ name: 'stock::list', score: 0.8 });
      expect(result.tools[1]).not.toHaveProperty('inputSchema');
      expect(annotate).toHaveBeenCalledTimes(2);
    },
  );

  it('S07/S08/S13 exposes only aliases and honors preserveToolNames', async () => {
    const group = { name: 'stock', alias: 'warehouse-public', tools: 'all' };
    mockGroups.mockResolvedValue([group]);
    expect((await search('list', 10, { servers: ['stock'] })).tools).toEqual([]);
    expect(mockDetailed).not.toHaveBeenCalled();
    expect(score).not.toHaveBeenCalled();
    mockDetailed.mockResolvedValue(ok(hit('list')));
    const result = await search('warehouse-public::list', 10, { servers: ['warehouse-public'] });
    expect(result.tools[0]).toMatchObject({ serverName: group.alias, name: 'warehouse-public::list' });
    expect(docs()[0]).toMatchObject({ visibleToolName: 'warehouse-public::list', exposedServerName: group.alias });
    mockDetailed.mockResolvedValue(ok(hit('getBuildStatus')));
    mockGroups.mockResolvedValue([{ ...group, preserveToolNames: true }]);
    expect((await search('getBuildStatus')).tools[0].name).toBe('getBuildStatus');
    expect(docs()[1].visibleToolName).toBe('getBuildStatus');
  });

  it('S20 keeps same-named upstream tools distinct', async () => {
    servers.push(runtime('billing', ['search_documents']));
    mockGroups.mockResolvedValue([{ name: 'stock' }, { name: 'billing' }]);
    mockDetailed.mockResolvedValue(ok(hit('search_documents'), hit('search_documents', 1, 0.6, 'billing')));
    const result = await search('search_documents');
    expect(result.tools.map((tool: Tool) => tool.name)).toEqual(['stock::search_documents', 'billing::search_documents']);
    expect(result.tools[0]).not.toHaveProperty('matchSource');
    expect(fuse.mock.calls[0][0].vectorIds).toEqual(['stock:stock::search_documents', 'billing:billing::search_documents']);
  });

  it('indexes only effective descriptions, visible parameters and tool-own tags', async () => {
    stock.tools[0].description = 'obsoleteword';
    stock.tools[0].inputSchema = { type: 'object', properties: { visible: { default: 'secretvalue' }, hiddenword: {} } };
    stock.config = {
      tags: ['shared'], description: ' privateword ',
      tools: { list: { enabled: true, description: 'replacement', hiddenParams: ['hiddenword'], tags: [' local ', 'LOCAL'] } },
    };
    mockDetailed.mockResolvedValue(ok(hit('list')));
    mockSettings.mockResolvedValue({ hybridSearchEnabled: true, serverDescriptionMode: 'names' });
    for (const query of ['obsoleteword', 'hiddenword', 'privateword', 'secretvalue']) {
      await search(query);
      expect(lexicalHits()).toEqual([]);
    }
    const result = await search('stock::list', 10, { tags: ['local'] });
    expect(docs()).toHaveLength(1);
    expect(docs()[0]).toMatchObject({ description: 'replacement', parameterNames: ['visible'], toolTags: ['local'], serverTags: ['shared'] });
    expect(docs()[0].serverDescription).toBeUndefined();
    expect(result.tools[0].description).toBe('replacement');
    expect(result.tools[0].inputSchema.properties).not.toHaveProperty('hiddenword');
    mockSettings.mockResolvedValue({ hybridSearchEnabled: true, serverDescriptionMode: 'full' });
    await search('replacement');
    expect(docs()[0].serverDescription).toBe('privateword');
  });

  it('rebuilds document frequencies per authorized user and checks policy again after ranking', async () => {
    mockDetailed.mockResolvedValue(ok(hit('list')));
    const policy = jest.fn((_server: string, tools: Tool[]) => tools.slice(0, 1));
    mockPolicy.mockResolvedValue({ active: true, authorize: () => ({ decision: 'allow' }), filterTools: policy });
    await search('stock::list');
    expect(docs()).toHaveLength(1);
    const restrictedScore = lexicalHits()[0].lexicalScore;
    expect(mockDetailed).toHaveBeenCalledWith('stock::list', 30, 0.2, ['stock'], ['stock:stock::list']);
    policy.mockImplementation((_server, tools) => tools);
    await search('stock::list');
    expect(docs()).toHaveLength(3);
    expect(lexicalHits()[0].lexicalScore).not.toBe(restrictedScore);
    policy.mockImplementationOnce((_server, tools) => tools).mockImplementation(() => []);
    expect((await search('stock::list')).tools).toEqual([]);
    expect((await search('stock::list')).tools).toEqual([]);
    expect(mockDetailed).toHaveBeenCalledTimes(3);
    expect(score).toHaveBeenCalledTimes(3);
  });

  it('does not wake an idle server or index synthetic group tools', async () => {
    stock.status = 'disconnected';
    stock.tools = [];
    stock.config = { startOnDemand: true };
    const connect = jest.fn();
    Object.defineProperty(stock, 'client', { get: connect });
    mockGroups.mockResolvedValue([{ name: 'stock', tools: ['list'] }]);
    mockDetailed.mockResolvedValue(ok(hit('list')));
    expect((await search('stock::list')).tools[0].description).toBe('stored description');
    expect(docs()).toEqual([]);
    mockGroups.mockResolvedValue([{ name: 'stock', tools: 'all' }]);
    mockDetailed.mockResolvedValue(ok(hit('list')));
    expect((await search('stock::list')).tools[0]).toMatchObject({ name: 'stock::list', description: 'stored description' });
    expect(docs()).toEqual([]);
    expect(connect).not.toHaveBeenCalled();
    expect(stock.spawningPromise).toBeUndefined();
  });

  it('preserves per-branch SQL budgets and stable ties, dropping failed branches on fallback', async () => {
    const idle = runtime('idle', []);
    idle.config = { startOnDemand: true, tags: ['ops'] };
    idle.status = 'disconnected';
    stock.config = { tools: { list: { enabled: true, tags: ['ops'] } } };
    servers.push(idle);
    mockGroups.mockResolvedValue([{ name: 'stock' }, { name: 'idle' }]);
    const options = { tags: ['ops'] };
    const emptyHit = hit('cached', 0, 0.7, 'idle');
    mockDetailed.mockResolvedValueOnce(ok(hit('list'))).mockResolvedValueOnce(ok(hit('extra', 1, 0.9, 'idle'), emptyHit));
    const result = await search('unmatched', 1, options);
    expect(result.tools[0].name).toBe('stock::list');
    expect(mockDetailed.mock.calls).toEqual([
      ['unmatched', 3, 0.2, ['stock'], ['stock:stock::list']],
      ['unmatched', 3, 0.2, ['idle']],
    ]);
    expect(docs().map((doc) => doc.id)).toEqual(['stock:stock::list']);
    mockDetailed.mockResolvedValueOnce({ status: 'degraded', results: [hit('list', 0, 0.5)] }).mockResolvedValueOnce(ok(emptyHit));
    const fallback = await search('stock::list', 2, options);
    expect(fallback.tools.map((tool: Tool) => tool.name)).toEqual(['idle::cached', 'stock::list']);
    expect(metrics()).toMatchObject({ fallbackReason: 'vector_degraded' });
    mockDetailed.mockResolvedValueOnce({ status: 'degraded', results: [] }).mockResolvedValueOnce({ status: 'error', results: [] });
    expect((await search('list', 1, options)).tools).toEqual([]);
    expect(metrics()).toMatchObject({ fallbackReason: 'vector_error' });
    expect(mockDetailed).toHaveBeenCalledTimes(6);
  });

  describe('stop-word unique exact visible tool name', () => {
    let account: ServerInfo;

    beforeEach(() => {
      account = runtime('account', ['profile', 'me']);
      servers = [account];
      mockGroups.mockResolvedValue([{ name: 'account', preserveToolNames: true, tools: 'all' }]);
      mockSettings.mockResolvedValue({ hybridSearchEnabled: true, similarityThreshold: 0.4 });
      mockDetailed.mockResolvedValue(ok(
        hit('profile', 0, 0.85, 'account'),
        { ...hit('me', 1, 0.62, 'account'), toolSimilarity: 0.5678 },
      ));
    });

    it.each([
      ['explicit threshold', { hybridSearchEnabled: true, similarityThreshold: 0.4 }, 0.4],
      ['default heuristic threshold', { hybridSearchEnabled: true }, 0.2],
    ])('promotes unique preserved "me" from rank 2 to rank 1 at limit=1 (%s)', async (_label, settings, threshold) => {
      mockSettings.mockResolvedValue(settings);
      const result = await search('me', 1);
      expect(mockDetailed).toHaveBeenCalledWith('me', 3, threshold, ['account']);
      expect(result.tools).toHaveLength(1);
      expect(result.tools[0]).toMatchObject({ name: 'me', serverName: 'account', score: 0.57 });
      expect(Object.keys(result.tools[0]).sort()).toEqual(['description', 'inputSchema', 'name', 'score', 'serverName']);
      expect(fuse).toHaveBeenCalledTimes(1);
      expect(metrics()).toMatchObject({ vectorStatus: 'ok', lexicalHitCount: 1, fusedCount: 2, fallbackReason: null });
    });

    it('promotes "me" when an out-of-window normalized duplicate is denied by policy', async () => {
      servers = [account, runtime('profile', ['ME'])];
      mockGroups.mockResolvedValue([
        { name: 'account', preserveToolNames: true, tools: 'all' },
        { name: 'profile', preserveToolNames: true, tools: 'all' },
      ]);
      mockPolicy.mockResolvedValue({
        active: true,
        authorize: () => ({ decision: 'allow' }),
        filterTools: (_server: string, tools: Tool[]) => tools.filter((tool) => tool.name !== 'profile::ME'),
      });
      expect((await search('me', 1)).tools.map((tool: Tool) => tool.name)).toEqual(['me']);
      expect(fuse).toHaveBeenCalledTimes(1);
      expect(metrics()).toMatchObject({ fallbackReason: null });
    });

    it.each<[string, { query?: string; expected?: string; reason: string; skipScore?: boolean; setup: () => void }]>([
      ['ordinary stop word', { query: 'the', reason: 'no_valid_terms', setup: () => {} }],
      [
        'non-preserved tool name',
        {
          expected: 'account::profile',
          reason: 'no_valid_terms',
          setup: () => mockGroups.mockResolvedValue([{ name: 'account', tools: 'all' }]),
        },
      ],
      [
        'normalized duplicate outside the vector window',
        {
          reason: 'no_valid_terms',
          setup: () => {
            servers = [account, runtime('profile', ['ME'])];
            mockGroups.mockResolvedValue([
              { name: 'account', preserveToolNames: true, tools: 'all' },
              { name: 'profile', preserveToolNames: true, tools: 'all' },
            ]);
          },
        },
      ],
      ['disabled target', { reason: 'no_valid_terms', setup: () => { account.tools[1].enabled = false; } }],
      [
        'group-excluded target',
        {
          reason: 'no_valid_terms',
          setup: () => mockGroups.mockResolvedValue([{ name: 'account', preserveToolNames: true, tools: ['profile'] }]),
        },
      ],
      [
        'policy-denied target',
        {
          reason: 'no_valid_terms',
          setup: () =>
            mockPolicy.mockResolvedValue({
              active: true,
              authorize: () => ({ decision: 'allow' }),
              filterTools: (_server: string, tools: Tool[]) => tools.filter((tool) => tool.name !== 'account::me'),
            }),
        },
      ],
      [
        'below threshold',
        {
          reason: 'no_overlap',
          setup: () =>
            mockDetailed.mockResolvedValue(ok(
              hit('profile', 0, 0.85, 'account'),
              { ...hit('me', 1, 0.9, 'account'), toolSimilarity: 0.39 },
            )),
        },
      ],
      [
        'equal to threshold',
        {
          reason: 'no_overlap',
          setup: () =>
            mockDetailed.mockResolvedValue(ok(
              hit('profile', 0, 0.85, 'account'),
              { ...hit('me', 1, 0.9, 'account'), toolSimilarity: 0.4 },
            )),
        },
      ],
      [
        'outside the vector window',
        {
          reason: 'no_overlap',
          setup: () => mockDetailed.mockResolvedValue(ok(hit('profile', 0, 0.85, 'account'))),
        },
      ],
      [
        'degraded vector branch',
        {
          reason: 'vector_degraded',
          skipScore: true,
          setup: () => {
            mockSettings.mockResolvedValue({ hybridSearchEnabled: true });
            mockDetailed.mockResolvedValue({
              status: 'degraded',
              results: [hit('profile', 0, 0.5, 'account'), hit('me', 1, 0.5, 'account')],
            });
          },
        },
      ],
    ])('does not promote on %s', async (_label, { query = 'me', expected = 'profile', reason, skipScore, setup }) => {
      setup();
      expect((await search(query, 1)).tools.map((tool: Tool) => tool.name)).toEqual([expected]);
      if (skipScore) expect(score).not.toHaveBeenCalled();
      expect(fuse).not.toHaveBeenCalled();
      expect(metrics()).toMatchObject({ fallbackReason: reason });
    });

    it.each([{}, { hybridSearchEnabled: false }])(
      'keeps default-off / vector-only behavior for "me" (%j)',
      async (settings) => {
        mockSettings.mockResolvedValue(settings);
        mockLegacy.mockResolvedValue([hit('profile', 0, 0.85, 'account')]);
        expect((await search('me', 1)).tools.map((tool: Tool) => tool.name)).toEqual(['profile']);
        expect(mockLegacy).toHaveBeenCalledTimes(1);
        expect(mockDetailed).not.toHaveBeenCalled();
        expect(score).not.toHaveBeenCalled();
        expect(fuse).not.toHaveBeenCalled();
      },
    );
  });
});
