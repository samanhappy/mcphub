import type { ServerInfo, Tool } from '../../src/types/index.js';
import type { StagedToolAnnotator } from '../../src/types/mcpRouting.js';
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
let mockSeparator = '::';
jest.mock('../../src/config/index.js', () => ({ getNameSeparator: () => mockSeparator }));

import * as hybrid from '../../src/services/hybridSearch.js';
import * as toolConfig from '../../src/utils/toolConfig.js';
import { logger } from '../../src/utils/logger.js';
import {
  handleDescribeToolRequest,
  handleSearchToolsRequest,
  handleSearchToolsRequestInternal,
  initSmartRoutingService,
  type HybridExperimentOptions,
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
const union = { mode: 'union' } as const;
const read = (result: { content: { text: string }[] }) => JSON.parse(result.content[0].text);
const search = async (query: string, limit = 10, options?: SearchToolsOptions) =>
  read(await handleSearchToolsRequest(query, limit, 'session', '$smart/team', options));
const experiment = async (
  query: string,
  settings: HybridExperimentOptions = union,
  limit = 10,
  options?: SearchToolsOptions,
  annotate?: StagedToolAnnotator,
) => read(await handleSearchToolsRequestInternal(
  query, limit, 'session', '$smart/team', options, annotate, settings,
));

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
    mockSeparator = '::';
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
    const options = { servers: ['stock'], hybridExperiment: union };
    const original = await search('stock::getBuildStatus', 10, options);
    mockSettings.mockResolvedValue({ hybridSearchEnabled: true });
    expect(await experiment('stock::getBuildStatus', { mode: 'v0' }, 10, options)).toEqual(original);
    expect(mockLegacy).toHaveBeenCalledWith('stock::getBuildStatus', 10, 0.2, ['stock']);
    expect(mockLegacy).toHaveBeenCalledTimes(2);
    expect(mockDetailed).not.toHaveBeenCalled();
    expect(score).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
    expect(Object.keys(original.tools[0]).sort()).toEqual(['description', 'inputSchema', 'name', 'score', 'serverName']);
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
    expect(fuse).toHaveBeenCalledWith(expect.objectContaining({ mode: 'rerank', allowLexicalOnly: false }));
    expect(score.mock.lastCall![2]).toEqual(expect.objectContaining({ evaluateLexicalOnly: false }));
    expect(metrics()).toMatchObject({
      event: 'smart_routing_hybrid_search', mode: 'rerank', vectorStatus: 'ok',
      vectorCount: 2, lexicalDocCount: 3, lexicalHitCount: 1, fusedCount: 2, elapsedMs: expect.any(Number),
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/getBuildStatus|stock|stored private text|inputSchema/);
  });

  it('does not add a lexical-only exact name in A or rank duplicates and out-of-scope hits', async () => {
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

  it('runs V1 without lexical work and clamps experimental windows', async () => {
    mockDetailed.mockResolvedValue(ok(hit('getBuildStatus', 1, 0.9), hit('list', 0)));
    const result = await experiment('build', { mode: 'v1', candidateWindow: 200 }, 1);
    expect(mockDetailed).toHaveBeenCalledWith('build', 100, 0.2, ['stock']);
    expect(result.tools.map((tool: Tool) => tool.name)).toEqual(['stock::getBuildStatus']);
    await experiment('build', { mode: 'v1', candidateWindow: 1 }, 10);
    expect(mockDetailed).toHaveBeenLastCalledWith('build', 10, 0.2, ['stock']);
    expect(score).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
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
      const result = await experiment('obsoleteword', { mode: 'l1' });
      expect(result.tools.map((tool: Tool) => tool.name)).toEqual(expected ? ['stock::list'] : []);
      expect(docs()[0].description).toBe(expected);
    });

    it.each([false, true])('applies to search with progressiveDisclosure=%s', async (progressiveDisclosure) => {
      mockSettings.mockResolvedValue({ progressiveDisclosure });
      mockDetailed.mockResolvedValue(ok(hit('list')));
      const result = await experiment('list', { mode: 'v1' });
      expect(result.tools[0].description).toBe(expected);
    });

    it('applies to describe_tool', async () => {
      const result = read(await handleDescribeToolRequest('stock::list', 'session', '$smart/team'));
      expect(result.tool.description).toBe(expected);
    });
  });

  it.each([
    { mode: 'e1_wk', window: 2 },
    { mode: 'e1_zf', window: 6 },
  ] as const)('$mode promotes admitted names without scoring or fusing', async ({ mode, window }) => {
    const query = 'stock::getBuildStatus';
    mockDetailed.mockResolvedValue(ok(hit('list'), hit('getBuildStatus', 1, 0.42)));
    const result = await experiment(query, { mode }, 2);
    expect(mockDetailed).toHaveBeenCalledWith(query, window, 0.2, ['stock']);
    expect(result.tools.map((tool: Tool) => tool.name)).toEqual([query, 'stock::list']);
    expect(result.tools[0].score).toBe(0.42);
    for (const tool of result.tools) expect(tool).not.toHaveProperty('matchSource');
    expect((await experiment('stock::search_documents', { mode }, 2)).tools).toEqual(result.tools.slice().reverse());
    expect(score).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
  });

  it('e1_wk cannot promote outside SQL top K unless the window is explicitly expanded', async () => {
    const rows = [hit('list'), hit('getBuildStatus', 1, 0.42)];
    mockDetailed.mockImplementation((_query, limit) => ok(...rows.slice(0, limit)));
    const query = 'stock::getBuildStatus';
    expect((await experiment(query, { mode: 'e1_wk' }, 1)).tools[0].name).toBe('stock::list');
    expect((await experiment(query, { mode: 'e1_wk', candidateWindow: 2 }, 1)).tools[0].name).toBe(query);
    mockDetailed.mockResolvedValue(ok());
    expect((await experiment(query, { mode: 'e1_wk' })).tools).toEqual([]);
    expect(score).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
  });

  it.each([ok(), ok(hit('secret', 0, 0.7, 'other'))])(
    'e1_zf with W=K recalls lexical hits only after zero in-scope hits (%#)', async (branch) => {
      mockDetailed.mockResolvedValue(branch);
      const query = 'stock::getBuildStatus';
      const result = await experiment(query, {
        mode: 'e1_zf', candidateWindow: 2, rrfK: 12, minLexicalOnlyScore: 0,
      }, 2);
      expect(mockDetailed).toHaveBeenCalledWith(query, 2, 0.2, ['stock']);
      expect(score).toHaveBeenCalledTimes(1);
      expect(fuse).toHaveBeenCalledWith({
        vectorIds: [], lexicalHits: lexicalHits(), mode: 'union', boostExactVisibleName: true,
        allowLexicalOnly: true, rrfK: 12, minLexicalOnlyScore: 0,
      });
      expect(result.tools).toHaveLength(1);
      expect(result.tools[0]).toMatchObject({ name: query, matchSource: 'lexical' });
      expect(result.tools[0]).not.toHaveProperty('score');
    },
  );

  it.each([0, 0.9])('e1_zf skips scoring at explicit threshold %s on zero hits', async (similarityThreshold) => {
    mockSettings.mockResolvedValue({ similarityThreshold });
    expect((await experiment('stock::getBuildStatus', { mode: 'e1_zf' })).tools).toEqual([]);
    expect(score).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
  });

  it('e1_zf skips fusion when lexical scoring is skipped', async () => {
    expect((await experiment('   ', { mode: 'e1_zf' })).tools).toEqual([]);
    expect(score).toHaveBeenCalledTimes(1);
    expect(fuse).not.toHaveBeenCalled();
  });

  it('e1_zf limits zero-hit recall to enabled, model-visible, group and filter matches', async () => {
    stock.tools[0].enabled = false;
    stock.tools[1]._meta = { ui: { visibility: ['app'] } };
    stock.tools.push(...runtime('stock', ['excluded', 'untagged']).tools);
    stock.config = { tools: Object.fromEntries(
      ['list', 'getBuildStatus', 'search_documents', 'excluded'].map((name) => [name, { enabled: true, tags: ['ci'] }]),
    ) };
    servers.push(runtime('billing', ['search_documents']));
    servers[1].config = { tags: ['ci'] };
    mockGroups.mockResolvedValue([
      { name: 'stock', tools: ['list', 'getBuildStatus', 'search_documents', 'untagged'] },
      { name: 'billing' },
    ]);
    const result = await experiment('stock::search_documents', { mode: 'e1_zf' }, 10, {
      servers: ['stock'], tags: ['ci'],
    });
    expect(docs().map((doc) => doc.id)).toEqual(['stock:stock::search_documents']);
    expect(result.tools.map((tool: Tool) => tool.name)).toEqual(['stock::search_documents']);
  });

  it('E1 skips the catalog when all vector hits are out of scope', async () => {
    mockDetailed.mockResolvedValue(ok(hit('secret', 0, 0.7, 'other')));
    expect((await experiment('getBuildStatus', { mode: 'e1' })).tools).toEqual([]);
    expect(metrics()).toMatchObject({ lexicalDocCount: 0, fallbackReason: null });
  });

  it.each(['e1', 'e2'] as const)('%s matches only unique bare names with the default separator', async (mode) => {
    mockSeparator = '-';
    servers = [
      runtime('inventory', ['getSkuBalance', 'search_documents']),
      runtime('stock', ['list', 'search_documents']),
    ];
    mockGroups.mockResolvedValue([{ name: 'inventory' }, { name: 'stock' }]);
    if (mode === 'e1') {
      mockDetailed.mockResolvedValue(
        ok(hit('list'), hit('getSkuBalance', 1, 0.6, 'inventory'), hit('search_documents', 2, 0.5)),
      );
    }
    expect((await experiment('getSkuBalance', { mode }, 1)).tools[0].name).toBe('inventory-getSkuBalance');
    const ambiguous = await experiment('search_documents', { mode }, 1);
    expect(ambiguous.tools.map((tool: Tool) => tool.name)).toEqual(mode === 'e1' ? ['stock-list'] : []);
  });

  it.each(['list', 'v2', '画像'])('E2 rejects generic, partial or short bare name %s', async (query) => {
    servers.push(runtime('billing', ['v2.export', '画像']));
    mockGroups.mockResolvedValue([{ name: 'stock' }, { name: 'billing' }]);
    expect((await experiment(query, { mode: 'e2' })).tools).toEqual([]);
  });

  it('E2 ignores a preserved generic name alone or in a sentence', async () => {
    servers = [runtime('stock', ['search'])];
    mockGroups.mockResolvedValue([{ name: 'stock', preserveToolNames: true }]);
    for (const query of ['Search for a jazz radio station', 'search']) {
      expect((await experiment(query, { mode: 'e2' })).tools).toEqual([]);
    }
  });

  it('E1 promotes only admitted visible names in the expanded window without BM25 or RRF', async () => {
    mockDetailed.mockResolvedValue(ok(hit('list'), hit('getBuildStatus', 2, 0.42)));
    const result = await experiment('  ＳＴＯＣＫ::getbuildstatus  ', { mode: 'e1' }, 1);
    expect(mockDetailed.mock.calls[0][1]).toBe(3);
    expect(result.tools[0]).toMatchObject({ name: 'stock::getBuildStatus', score: 0.42 });
    expect(result.tools[0]).not.toHaveProperty('matchSource');
    expect((await experiment('stock::search_documents', { mode: 'e1' }, 1)).tools[0].name).toBe('stock::list');
    expect(score).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
  });

  it('E2 recalls a unique visible name once and preserves vector provenance', async () => {
    mockDetailed.mockResolvedValue(ok(hit('list')));
    const result = await experiment('use stock::getBuildStatus please', { mode: 'e2' });
    expect(result.tools).toHaveLength(2);
    expect(result.tools[0]).toMatchObject({ name: 'stock::getBuildStatus', matchSource: 'lexical' });
    expect(result.tools[0]).not.toHaveProperty('score');
    expect(result.tools[1]).toMatchObject({ name: 'stock::list', matchSource: 'vector', score: 0.7 });
    mockDetailed.mockResolvedValue(ok(hit('list'), hit('getBuildStatus', 1, 0.45)));
    const admitted = await experiment('getBuildStatus', { mode: 'e2' });
    expect(admitted.tools).toHaveLength(2);
    expect(admitted.tools[0]).toMatchObject({ name: 'stock::getBuildStatus', matchSource: 'vector', score: 0.45 });
    expect(score).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
  });

  it('E2 rejects ambiguous, internal and partial identifiers and short Han substrings', async () => {
    servers.push(runtime('billing', ['search_documents']));
    mockGroups.mockResolvedValue([{ name: 'stock' }, { name: 'billing' }]);
    for (const query of [
      'search_documents', 'stock:stock::getBuildStatus', 'use stock:stock::getBuildStatus',
      'stock::getBuildStatus_v2', 'Build',
    ]) {
      expect((await experiment(query, { mode: 'e2' })).tools).toEqual([]);
    }
    servers = [runtime('stock', ['画像', '单店卡'])];
    mockGroups.mockResolvedValue([{ name: 'stock', preserveToolNames: true }]);
    expect((await experiment('客流画像', { mode: 'e2' })).tools).toEqual([]);
    expect((await experiment('画像', { mode: 'e2' })).tools[0].name).toBe('画像');
    expect((await experiment('查询单店卡余额', { mode: 'e2' })).tools[0].name).toBe('单店卡');
  });

  it.each(['e2', 'l1', 'e1_zf'] as const)('%s honors aliases, tag scope and the final policy check', async (mode) => {
    stock.config = { tools: { getBuildStatus: { enabled: true, tags: ['ci'] } } };
    mockGroups.mockResolvedValue([{ name: 'stock', alias: 'public' }]);
    const options = { tags: ['ci'] };
    const result = await experiment('public::getBuildStatus', { mode }, 10, options);
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0]).toMatchObject({ name: 'public::getBuildStatus', serverName: 'public', matchSource: 'lexical' });
    expect(result.tools[0]).not.toHaveProperty('score');
    if (mode === 'e2') {
      expect((await experiment('stock::getBuildStatus', { mode }, 10, options)).tools).toEqual([]);
      expect((await experiment('public::list', { mode }, 10, options)).tools).toEqual([]);
    }
    const filterTools = jest.fn().mockImplementationOnce((_server, tools) => tools).mockReturnValue([]);
    mockPolicy.mockResolvedValue({ active: true, authorize: () => ({ decision: 'allow' }), filterTools });
    expect((await experiment('public::getBuildStatus', { mode }, 10, options)).tools).toEqual([]);
    expect(filterTools).toHaveBeenCalledTimes(2);
  });

  it('L1 ranks by BM25 even with a threshold and never calls a vector path', async () => {
    stock.tools[0].description = 'reconciliation';
    mockSettings.mockResolvedValue({ similarityThreshold: 0.9 });
    const result = await experiment('reconciliation', { mode: 'l1' });
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0]).toMatchObject({ name: 'stock::list', matchSource: 'lexical' });
    expect(result.tools[0]).not.toHaveProperty('score');
    expect(mockDetailed).not.toHaveBeenCalled();
    expect(mockLegacy).not.toHaveBeenCalled();
    expect(score).toHaveBeenCalledTimes(1);
    expect(score.mock.lastCall![2]).toMatchObject({ evaluateLexicalOnly: false });
    expect(fuse).not.toHaveBeenCalled();
  });

  it('H1 disables the exact boost while H2 and H3 reproduce rerank and union', async () => {
    mockDetailed.mockResolvedValue(ok(hit('list'), hit('getBuildStatus', 1)));
    const query = 'stock::getBuildStatus';
    await experiment(query, { mode: 'h1' });
    expect(fuse.mock.lastCall![0]).toMatchObject({ mode: 'rerank', boostExactVisibleName: false });
    expect(await experiment(query, { mode: 'h2' })).toEqual(await search(query));
    mockDetailed.mockResolvedValue(ok(hit('list')));
    expect(await experiment(query, { mode: 'h3' })).toEqual(await experiment(query, union));
    expect((await experiment(query, { mode: 'h2' })).tools).toHaveLength(1);
  });

  it.each(['e2', 'h3'] as const)('blocks %s independent recall on explicit zero or non-ok vectors', async (mode) => {
    const query = 'stock::getBuildStatus';
    expect((await experiment(query, { mode })).tools).toHaveLength(1);
    mockSettings.mockResolvedValue({ similarityThreshold: 0 });
    expect((await experiment(query, { mode })).tools).toEqual([]);
    mockSettings.mockResolvedValue({});
    for (const status of ['degraded', 'error']) {
      mockDetailed.mockResolvedValue({ status, results: [] });
      expect((await experiment(query, { mode })).tools).toEqual([]);
    }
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

  it('E2 retains vector provenance on degraded fallback and never adds an exact name', async () => {
    mockDetailed.mockResolvedValue({ status: 'degraded', results: [hit('list', 0, 0.5)] });
    const result = await experiment('stock::getBuildStatus', { mode: 'e2' });
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0]).toMatchObject({ name: 'stock::list', score: 0.5, matchSource: 'vector' });
    expect(score).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
  });

  it.each([
    ['empty_query', '   '],
    ['budget_exceeded', 'x'.repeat(2001)],
    ['lexical_error', 'getBuildStatus'],
    ['no_overlap', 'search_documents'],
  ])('restores SQL top K without another search on %s', async (reason, query) => {
    mockDetailed.mockResolvedValue(ok(hit('getBuildStatus', 1, 0.9), hit('list', 0)));
    if (reason === 'lexical_error') score.mockImplementationOnce(() => { throw new Error('secret'); });
    const result = reason === 'budget_exceeded' ? await experiment(query, union, 1) : await search(query, 1);
    expect(result.tools[0].name).toBe('stock::list');
    expect(mockDetailed).toHaveBeenCalledTimes(1);
    expect(mockLegacy).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
    expect(metrics()).toMatchObject({ fallbackReason: reason });
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
  });

  it.each(['degraded', 'error'])('restores SQL top K without lexical work on %s', async (status) => {
    mockDetailed.mockResolvedValue({ status, results: status === 'error' ? [] : [hit('list', 1, 0.5), hit('search_documents', 0, 0.5)] });
    for (const result of [
      await search('getBuildStatus', 1), await experiment('getBuildStatus', union, 1),
      await experiment('getBuildStatus', { mode: 'e1_wk' }, 1),
      await experiment('getBuildStatus', { mode: 'e1_zf' }, 1),
    ]) {
      expect(result.tools.map((tool: Tool) => tool.name)).toEqual(status === 'error' ? [] : ['stock::search_documents']);
    }
    expect(mockDetailed).toHaveBeenCalledTimes(4);
    expect(mockLegacy).not.toHaveBeenCalled();
    expect(score).not.toHaveBeenCalled();
    expect(fuse).not.toHaveBeenCalled();
    expect(metrics()).toMatchObject({ fallbackReason: `vector_${status}` });
  });

  it('treats an explicit zero as a hard gate for B, even with a unique exact match', async () => {
    mockSettings.mockResolvedValue({ similarityThreshold: 0 });
    expect((await experiment('stock::getBuildStatus')).tools).toEqual([]);
    expect(mockDetailed).toHaveBeenCalledWith('stock::getBuildStatus', 30, 0, ['stock']);
    expect(fuse).toHaveBeenCalledWith(expect.objectContaining({ allowLexicalOnly: false }));
    expect(score.mock.lastCall![2]).toEqual(expect.objectContaining({ evaluateLexicalOnly: false }));
  });

  it.each([{ fullSchemaTopN: 0 }, { fullSchemaTopN: 1 }, { progressiveDisclosure: true }])(
    'preserves B sources and optional scores through %j', async (settings) => {
      mockSettings.mockResolvedValue(settings);
      mockDetailed.mockResolvedValue(ok(hit('list', 0, 0.5)));
      const annotate = jest.fn((tool) => tool);
      const result = await experiment('stock::getBuildStatus', union, 10, undefined, annotate);
      expect(result.tools).toHaveLength(2);
      const lexical = result.tools[0];
      expect(lexical.name).toBe('stock::getBuildStatus');
      expect(lexical.matchSource).toBe('lexical');
      expect(lexical).not.toHaveProperty('score');
      expect(Boolean(lexical.inputSchema)).toBe('fullSchemaTopN' in settings && settings.fullSchemaTopN === 1);
      expect(result.tools[1]).toMatchObject({ name: 'stock::list', score: 0.5 });
      expect(result.tools[1].matchSource).toBeDefined();
      expect(result.tools[1]).not.toHaveProperty('inputSchema');
      expect(annotate).toHaveBeenCalledTimes(2);
    },
  );

  it('allows distinctive lexical evidence on a normal empty search, but rejects generic verbs and inherited tags', async () => {
    stock.tools[0].description = '门店客流画像 upload 上传';
    stock.config = { tags: ['shared-tag'] };
    expect((await experiment('门店客流画像')).tools[0]).toMatchObject({ name: 'stock::list', matchSource: 'lexical' });
    expect(score.mock.lastCall![2]).toEqual(expect.objectContaining({ evaluateLexicalOnly: true }));
    for (const query of ['upload', '上传', 'shared-tag']) expect((await experiment(query)).tools).toEqual([]);
    await experiment('list', { mode: 'union', fieldWeighted: false, enableBigrams: false, enablePhrases: false, rrfK: 12, minLexicalOnlyScore: 2 });
    expect(score.mock.lastCall![2]).toEqual({
      mode: 'flat', enableBigrams: false, enablePhrases: false, evaluateLexicalOnly: true,
    });
    expect(fuse.mock.lastCall![0]).toMatchObject({ rrfK: 12, minLexicalOnlyScore: 2 });
  });

  it('S07/S08/S13 exposes only aliases and honors preserveToolNames', async () => {
    const group = { name: 'stock', alias: 'warehouse-public', tools: 'all' };
    mockGroups.mockResolvedValue([group]);
    expect((await experiment('list', union, 10, { servers: ['stock'] })).tools).toEqual([]);
    expect(mockDetailed).not.toHaveBeenCalled();
    expect(score).not.toHaveBeenCalled();
    const result = await experiment('warehouse-public::list', union, 10, { servers: ['warehouse-public'] });
    expect(result.tools[0]).toMatchObject({ serverName: group.alias, name: 'warehouse-public::list' });
    expect(docs()[0]).toMatchObject({ visibleToolName: 'warehouse-public::list', exposedServerName: group.alias });
    expect((await experiment('stock')).tools).toEqual([]);
    mockGroups.mockResolvedValue([{ ...group, preserveToolNames: true }]);
    expect((await experiment('getBuildStatus')).tools[0].name).toBe('getBuildStatus');
    expect(docs()[1].visibleToolName).toBe('getBuildStatus');
  });

  it('S20 keeps same-named upstream tools distinct', async () => {
    servers.push(runtime('billing', ['search_documents']));
    mockGroups.mockResolvedValue([{ name: 'stock' }, { name: 'billing' }]);
    mockDetailed.mockResolvedValue(ok(hit('search_documents'), hit('search_documents', 1, 0.6, 'billing')));
    const result = await experiment('search_documents');
    expect(result.tools.map((tool: Tool) => tool.name)).toEqual(['stock::search_documents','billing::search_documents']);
    expect(result.tools[0].matchSource).toBe('hybrid');
    expect(fuse.mock.calls[0][0].vectorIds).toEqual(['stock:stock::search_documents','billing:billing::search_documents']);
  });

  it('indexes only effective descriptions, visible parameters and tool-own tags', async () => {
    stock.tools[0].description = 'obsoleteword';
    stock.tools[0].inputSchema = { type: 'object', properties: { visible: { default: 'secretvalue' }, hiddenword: {} } };
    stock.config = {
      tags: ['shared'], description: ' privateword ',
      tools: { list: { enabled: true, description: 'replacement', hiddenParams: ['hiddenword'], tags: [' local ', 'LOCAL'] } },
    };
    mockSettings.mockResolvedValue({ serverDescriptionMode: 'names' });
    for (const query of ['obsoleteword', 'hiddenword', 'privateword', 'secretvalue']) {
      expect((await experiment(query)).tools).toEqual([]);
      expect(lexicalHits()).toEqual([]);
    }
    const result = await experiment('stock::list', union, 10, { tags: ['local'] });
    expect(docs()).toHaveLength(1);
    expect(docs()[0]).toMatchObject({ description: 'replacement', parameterNames: ['visible'], toolTags: ['local'], serverTags: ['shared'] });
    expect(docs()[0].serverDescription).toBeUndefined();
    expect(result.tools[0].description).toBe('replacement');
    expect(result.tools[0].inputSchema.properties).not.toHaveProperty('hiddenword');
    mockSettings.mockResolvedValue({ serverDescriptionMode: 'full' });
    await experiment('replacement');
    expect(docs()[0].serverDescription).toBe('privateword');
  });

  it('rebuilds document frequencies per authorized user and checks policy again after ranking', async () => {
    const policy = jest.fn((_server: string, tools: Tool[]) => tools.slice(0, 1));
    mockPolicy.mockResolvedValue({ active: true, authorize: () => ({ decision: 'allow' }), filterTools: policy });
    await experiment('stock::list');
    expect(docs()).toHaveLength(1);
    const restrictedScore = lexicalHits()[0].lexicalScore;
    expect(mockDetailed).toHaveBeenCalledWith('stock::list', 30, 0.2, ['stock'], ['stock:stock::list']);
    policy.mockImplementation((_server, tools) => tools);
    await experiment('stock::list');
    expect(docs()).toHaveLength(3);
    expect(lexicalHits()[0].lexicalScore).not.toBe(restrictedScore);
    policy.mockImplementationOnce((_server, tools) => tools).mockImplementation(() => []);
    expect((await experiment('stock::list')).tools).toEqual([]);
    expect((await experiment('stock::list')).tools).toEqual([]);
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
    expect((await experiment('stock::list')).tools).toEqual([]);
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
    expect(docs().map(doc => doc.id)).toEqual(['stock:stock::list']);
    mockDetailed.mockResolvedValueOnce({ status: 'degraded', results: [hit('list', 0, 0.5)] }).mockResolvedValueOnce(ok(emptyHit));
    const fallback = await experiment('stock::list', union, 2, options);
    expect(fallback.tools.map((tool: Tool) => tool.name)).toEqual(['idle::cached', 'stock::list']);
    expect(metrics()).toMatchObject({ fallbackReason: 'vector_degraded' });
    mockDetailed.mockResolvedValueOnce({ status: 'degraded', results: [] }).mockResolvedValueOnce({ status: 'error', results: [] });
    expect((await experiment('list', union, 1, options)).tools).toEqual([]);
    expect(metrics()).toMatchObject({ fallbackReason: 'vector_error' });
    expect(mockDetailed).toHaveBeenCalledTimes(6);
  });
});
